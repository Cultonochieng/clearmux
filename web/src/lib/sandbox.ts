import {
  Address,
  Keypair,
  Networks,
  Operation,
  StrKey,
  TransactionBuilder,
  authorizeEntry,
  nativeToScVal,
  rpc,
} from '@stellar/stellar-sdk';
import { packMuxRouteId } from './muxId';
import { generateDualSigner, hexToBytes, signTreasuryPayload } from './pqAuth';
import type { TestnetProofBundle, VisitorTreasurySandbox } from '../types';

const FRIENDBOT_URL = 'https://friendbot.stellar.org';

async function submitOperation(
  server: rpc.Server,
  payer: Keypair,
  operation: Parameters<TransactionBuilder['addOperation']>[0],
): Promise<{ txHash: string; returnValue: ReturnType<typeof nativeToScVal> | undefined }> {
  const account = await server.getAccount(payer.publicKey());
  const tx = new TransactionBuilder(account, {
    fee: '1000000',
    networkPassphrase: Networks.TESTNET,
  })
    .addOperation(operation)
    .setTimeout(120)
    .build();
  const simulation = await server.simulateTransaction(tx);
  if (rpc.Api.isSimulationError(simulation)) {
    throw new Error(`Testnet simulation failed: ${simulation.error}`);
  }
  const assembled = rpc.assembleTransaction(tx, simulation).build();
  assembled.sign(payer);
  const sent = await server.sendTransaction(assembled);
  if (sent.status === 'ERROR') {
    throw new Error('Testnet sendTransaction returned ERROR');
  }
  const result = await server.pollTransaction(sent.hash, { attempts: 30 });
  if (result.status !== rpc.Api.GetTransactionStatus.SUCCESS) {
    throw new Error(`Transaction ${sent.hash} failed: ${result.status}`);
  }
  return { txHash: sent.hash, returnValue: result.returnValue };
}

async function submitTreasuryAuthorized(
  server: rpc.Server,
  payer: Keypair,
  contractId: string,
  functionName: string,
  args: ReturnType<typeof nativeToScVal>[],
  treasuryContractId: string,
  dualKeys: VisitorTreasurySandbox['dualKeys'],
): Promise<string> {
  const account = await server.getAccount(payer.publicKey());
  const recordingTx = new TransactionBuilder(account, {
    fee: '1000000',
    networkPassphrase: Networks.TESTNET,
  })
    .addOperation(Operation.invokeContractFunction({ contract: contractId, function: functionName, args }))
    .setTimeout(120)
    .build();
  const recording = await server.simulateTransaction(recordingTx);
  if (rpc.Api.isSimulationError(recording)) {
    throw new Error(`Authorization recording for ${functionName} failed: ${recording.error}`);
  }
  const entries = recording.result?.auth ?? [];
  if (entries.length === 0) {
    throw new Error(`Expected treasury authorization for ${functionName}`);
  }
  const latest = await server.getLatestLedger();
  const signedEntries = [];
  for (const entry of entries) {
    signedEntries.push(
      await authorizeEntry(
        entry,
        async (_preimage, payload32) => {
          const bundle = signTreasuryPayload(payload32, dualKeys, true);
          const signatureScVal = nativeToScVal(
            {
              authenticator_data: bundle.authenticatorData,
              client_data_json: bundle.clientDataJson,
              ml_dsa_65_sig: bundle.mlDsa65Sig,
              p256_sig: bundle.p256Sig,
            },
            {
              type: {
                authenticator_data: ['symbol', 'bytes'],
                client_data_json: ['symbol', 'bytes'],
                ml_dsa_65_sig: ['symbol', 'bytes'],
                p256_sig: ['symbol', 'bytes'],
              },
            },
          );
          return { signatureScVal };
        },
        latest.sequence + 120,
        Networks.TESTNET,
        treasuryContractId,
      ),
    );
  }

  const enforcingTx = new TransactionBuilder(await server.getAccount(payer.publicKey()), {
    fee: '1000000',
    networkPassphrase: Networks.TESTNET,
  })
    .addOperation(
      Operation.invokeContractFunction({
        contract: contractId,
        function: functionName,
        args,
        auth: signedEntries,
      }),
    )
    .setTimeout(120)
    .build();
  const enforcing = await server.simulateTransaction(enforcingTx);
  if (rpc.Api.isSimulationError(enforcing)) {
    throw new Error(`Treasury authorization for ${functionName} failed: ${enforcing.error}`);
  }
  const assembled = rpc.assembleTransaction(enforcingTx, enforcing).build();
  assembled.sign(payer);
  const sent = await server.sendTransaction(assembled);
  if (sent.status === 'ERROR') {
    throw new Error(`Testnet sendTransaction failed for ${functionName}`);
  }
  const result = await server.pollTransaction(sent.hash, { attempts: 30 });
  if (result.status !== rpc.Api.GetTransactionStatus.SUCCESS) {
    throw new Error(`Transaction ${sent.hash} failed: ${result.status}`);
  }
  return sent.hash;
}

function makeMuxedContractAddress(contractId: string, rawMuxedId: bigint): Address {
  const decoded = StrKey.decodeContract(contractId);
  const combined = new Uint8Array(40);
  combined.set(decoded, 0);
  new DataView(combined.buffer, 32, 8).setBigUint64(0, rawMuxedId, false);
  return Address.muxedContract(combined);
}

export async function createVisitorTreasurySandbox(
  proof: TestnetProofBundle,
  onProgress: (message: string) => void,
): Promise<VisitorTreasurySandbox> {
  const server = new rpc.Server(proof.rpcUrl);
  const deployer = Keypair.random();
  const dualKeys = generateDualSigner();
  const payoutRecipient = deployer.publicKey();
  const transactions: VisitorTreasurySandbox['transactions'] = [];
  const treasuryWasmHash = hexToBytes(proof.treasuryWasmSha256);
  const omnibusWasmHash = hexToBytes(proof.omnibusWasmSha256);
  if (treasuryWasmHash.length !== 32 || omnibusWasmHash.length !== 32) {
    throw new Error('Proof bundle contains an invalid contract Wasm hash');
  }

  onProgress('Funding a fresh testnet account with Friendbot');
  const funding = await fetch(`${FRIENDBOT_URL}?addr=${encodeURIComponent(deployer.publicKey())}`);
  if (!funding.ok) {
    throw new Error(`Friendbot funding failed (${funding.status})`);
  }

  onProgress('Deploying a visitor-specific PQ treasury');
  const treasuryDeployment = await submitOperation(
    server,
    deployer,
    Operation.createCustomContract({
      address: Address.fromString(deployer.publicKey()),
      wasmHash: treasuryWasmHash,
      salt: globalThis.crypto.getRandomValues(new Uint8Array(32)),
      constructorArgs: [
        nativeToScVal(dualKeys.p256PublicKey, { type: 'bytes' }),
        nativeToScVal(dualKeys.pqPublicKey, { type: 'bytes' }),
        nativeToScVal(BigInt(proof.pqThresholdStroops), { type: 'i128' }),
        nativeToScVal(BigInt(proof.dailyCapStroops), { type: 'i128' }),
      ],
    }),
  );
  if (!treasuryDeployment.returnValue) {
    throw new Error('Treasury deployment did not return a contract address');
  }
  const treasuryContractId = Address.fromScVal(treasuryDeployment.returnValue).toString();
  transactions.push({ label: 'Deploy visitor treasury', txHash: treasuryDeployment.txHash });

  onProgress('Deploying an omnibus vault bound to the visitor treasury');
  const vaultDeployment = await submitOperation(
    server,
    deployer,
    Operation.createCustomContract({
      address: Address.fromString(deployer.publicKey()),
      wasmHash: omnibusWasmHash,
      salt: globalThis.crypto.getRandomValues(new Uint8Array(32)),
      constructorArgs: [
        Address.fromString(treasuryContractId).toScVal(),
        Address.fromString(deployer.publicKey()).toScVal(),
        Address.fromString(proof.tokenContractId).toScVal(),
      ],
    }),
  );
  if (!vaultDeployment.returnValue) {
    throw new Error('Vault deployment did not return a contract address');
  }
  const omnibusContractId = Address.fromScVal(vaultDeployment.returnValue).toString();
  transactions.push({ label: 'Deploy visitor vault', txHash: vaultDeployment.txHash });

  onProgress('Binding the vault and allowing the payout recipient');
  const bindHash = await submitTreasuryAuthorized(
    server,
    deployer,
    treasuryContractId,
    'bind_vault',
    [Address.fromString(omnibusContractId).toScVal()],
    treasuryContractId,
    dualKeys,
  );
  transactions.push({ label: 'Bind vault to treasury', txHash: bindHash });
  const allowHash = await submitTreasuryAuthorized(
    server,
    deployer,
    treasuryContractId,
    'allow_recipient',
    [Address.fromString(payoutRecipient).toScVal(), nativeToScVal(true, { type: 'bool' })],
    treasuryContractId,
    dualKeys,
  );
  transactions.push({ label: 'Allow payout recipient', txHash: allowHash });

  onProgress('Registering sub-account #101 and depositing test funds');
  const registerHash = await submitTreasuryAuthorized(
    server,
    deployer,
    omnibusContractId,
    'register_sub_account',
    [
      nativeToScVal(101, { type: 'u32' }),
      Address.fromString(payoutRecipient).toScVal(),
      nativeToScVal(1, { type: 'u32' }),
      nativeToScVal('KE_MPESA', { type: 'symbol' }),
    ],
    treasuryContractId,
    dualKeys,
  );
  transactions.push({ label: 'Register sub-account #101', txHash: registerHash });

  const routeId = packMuxRouteId(101, 1, 0);
  const destination = makeMuxedContractAddress(omnibusContractId, routeId);
  const depositOperation = Operation.invokeContractFunction({
    contract: omnibusContractId,
    function: 'settle_muxed',
    args: [
      Address.fromString(deployer.publicKey()).toScVal(),
      Address.fromString(proof.tokenContractId).toScVal(),
      destination.toScVal(),
      nativeToScVal(5000_0000000n, { type: 'i128' }),
      nativeToScVal(BigInt(Date.now()), { type: 'u64' }),
    ],
  });
  const deposit = await submitOperation(server, deployer, depositOperation);
  transactions.push({ label: 'Fund sub-account with 5,000 XLM', txHash: deposit.txHash });

  onProgress('Visitor testnet sandbox is ready');
  return {
    omnibusContractId,
    treasuryContractId,
    payoutRecipient,
    dualKeys,
    transactions,
  };
}