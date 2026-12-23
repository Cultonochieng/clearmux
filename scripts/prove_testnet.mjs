#!/usr/bin/env node
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

// Force IPv4 + persistent TLS keep-alive for Node 24 fetch/feaxios over VPNs where IPv6 blackholes.
const ipv4HttpsAgent = new https.Agent({
  family: 4,
  keepAlive: true,
  keepAliveMsecs: 30_000,
  maxSockets: 6,
  timeout: 90_000,
});
const ipv4HttpAgent = new http.Agent({
  family: 4,
  keepAlive: true,
  keepAliveMsecs: 30_000,
  maxSockets: 6,
  timeout: 90_000,
});

function normalizeHeaders(hdrs) {
  const out = {};
  if (!hdrs) return out;
  if (typeof hdrs.forEach === 'function') {
    hdrs.forEach((v, k) => {
      out[k] = v;
    });
  } else if (Array.isArray(hdrs)) {
    for (const [k, v] of hdrs) out[k] = v;
  } else {
    Object.assign(out, hdrs);
  }
  return out;
}

async function ipv4FetchOnce(urlStr, init = {}) {
  const url = new URL(typeof urlStr === 'string' ? urlStr : urlStr.url);
  const method = (init.method || 'GET').toUpperCase();
  const headers = normalizeHeaders(init.headers);
  let bodyBuf = null;
  if (init.body !== undefined && init.body !== null) {
    bodyBuf =
      typeof init.body === 'string'
        ? Buffer.from(init.body, 'utf8')
        : Buffer.isBuffer(init.body)
          ? init.body
          : Buffer.from(init.body);
    headers['content-length'] = String(bodyBuf.length);
  }
  const isHttps = url.protocol === 'https:';
  const mod = isHttps ? https : http;
  const agent = isHttps ? ipv4HttpsAgent : ipv4HttpAgent;

  return new Promise((resolve, reject) => {
    const req = mod.request(
      {
        hostname: url.hostname,
        port: url.port || (isHttps ? 443 : 80),
        path: url.pathname + url.search,
        method,
        headers,
        family: 4,
        agent,
        timeout: 90_000,
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const buf = Buffer.concat(chunks);
          const respHeaders = new Headers();
          for (const [k, v] of Object.entries(res.headers)) {
            if (Array.isArray(v)) {
              for (const item of v) respHeaders.append(k, item);
            } else if (v !== undefined) {
              respHeaders.set(k, String(v));
            }
          }
          resolve(new Response(buf, { status: res.statusCode || 200, headers: respHeaders }));
        });
      },
    );
    req.on('timeout', () => req.destroy(new Error(`IPv4 request timeout (${method} ${url.hostname})`)));
    req.on('error', reject);
    if (bodyBuf) req.write(bodyBuf);
    req.end();
  });
}

globalThis.fetch = async (urlStr, init = {}) => {
  let lastErr;
  for (let attempt = 1; attempt <= 4; attempt++) {
    try {
      return await ipv4FetchOnce(urlStr, init);
    } catch (err) {
      lastErr = err;
      if (attempt < 4) {
        await new Promise((r) => setTimeout(r, 1500 * attempt));
      }
    }
  }
  throw lastErr;
};

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');

const webRequire = createRequire(path.join(ROOT, 'web', 'package.json'));
const sdk = webRequire('@stellar/stellar-sdk');
const { p256 } = webRequire('@noble/curves/p256');
const { sha256 } = webRequire('@noble/hashes/sha256');
const { ml_dsa65 } = webRequire('@noble/post-quantum/ml-dsa.js');

const {
  Address,
  Asset,
  Keypair,
  Networks,
  Operation,
  StrKey,
  TransactionBuilder,
  authorizeEntry,
  nativeToScVal,
  rpc,
  scValToNative,
} = sdk;

const RPC_URL = 'https://soroban-testnet.stellar.org';
const FRIENDBOT_URL = 'https://friendbot.stellar.org';
const EXPLORER_BASE = 'https://stellar.expert/explorer/testnet';
const PQ_CONTEXT = new TextEncoder().encode('CLEARMUX-PQ-V1');
const ORIGIN = 'https://cultonochieng.github.io';

const KEYS_CACHE_DIR = path.join(os.homedir(), '.config', 'clearmux');

function hexToBytes(hex) {
  return Uint8Array.from(Buffer.from(hex, 'hex'));
}

function base64Url(bytes) {
  return Buffer.from(bytes)
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

function crc8Atm(bytes) {
  let crc = 0x5a;
  for (let i = 0; i < bytes.length; i++) {
    crc ^= bytes[i];
    for (let bit = 0; bit < 8; bit++) {
      crc = (crc & 0x80) !== 0 ? ((crc << 1) ^ 0x07) & 0xff : (crc << 1) & 0xff;
    }
  }
  return crc;
}

function packMuxRouteId(subAccountId, corridor, expiryEpochSec = 0) {
  const header =
    (BigInt(subAccountId) << 48n) |
    (BigInt(corridor) << 40n) |
    (BigInt(expiryEpochSec) << 8n);
  const top7 = new Uint8Array(7);
  for (let i = 0; i < 7; i++) {
    top7[i] = Number((header >> BigInt(56 - i * 8)) & 0xffn);
  }
  return header | BigInt(crc8Atm(top7));
}

function makeMuxedContractAddress(contractId, rawMuxedId) {
  const cBytes = StrKey.decodeContract(contractId);
  const idBuf = Buffer.alloc(8);
  idBuf.writeBigUInt64BE(BigInt(rawMuxedId));
  return Address.muxedContract(Buffer.concat([Buffer.from(cBytes), idBuf]));
}

function deriveDualKeys() {
  let p256SecretKey;
  let p256PublicKey;
  for (let attempt = 0; attempt < 8; attempt++) {
    const candidate = crypto.randomBytes(32);
    try {
      p256PublicKey = p256.getPublicKey(candidate, false);
      p256SecretKey = candidate;
      break;
    } catch {
      // Retry if random bytes are outside the P-256 scalar range.
    }
  }
  if (!p256SecretKey || !p256PublicKey) {
    throw new Error('Unable to generate a P-256 signing key');
  }
  const pqSeed = crypto.randomBytes(32);
  const pqKeys = ml_dsa65.keygen(pqSeed);
  return {
    p256SecretKey,
    p256PublicKey,
    pqSecretKey: pqKeys.secretKey,
    pqPublicKey: pqKeys.publicKey,
    p256SeedHex: p256SecretKey.toString('hex'),
    pqSeedHex: pqSeed.toString('hex'),
  };
}

function buildDualAuthScVal(payload32, keys, includePq) {
  const rpIdHash = sha256(new TextEncoder().encode(new URL(ORIGIN).hostname));
  const authenticatorData = new Uint8Array(37);
  authenticatorData.set(rpIdHash, 0);
  authenticatorData[32] = 0x05; // UP | UV

  const challenge = base64Url(payload32);
  const clientDataJson = new TextEncoder().encode(
    JSON.stringify({ type: 'webauthn.get', challenge, origin: ORIGIN }),
  );
  const clientDataHash = sha256(clientDataJson);
  const preimage = new Uint8Array(authenticatorData.length + clientDataHash.length);
  preimage.set(authenticatorData, 0);
  preimage.set(clientDataHash, authenticatorData.length);
  const digest = sha256(preimage);

  const p256Sig = p256
    .sign(digest, keys.p256SecretKey, { lowS: true, prehash: false })
    .toCompactRawBytes();

  const pqSig = includePq ? ml_dsa65.sign(keys.pqSecretKey, payload32, PQ_CONTEXT) : null;

  return nativeToScVal(
    {
      authenticator_data: Buffer.from(authenticatorData),
      client_data_json: Buffer.from(clientDataJson),
      ml_dsa_65_sig: pqSig ? Buffer.from(pqSig) : null,
      p256_sig: Buffer.from(p256Sig),
    },
    {
      type: {
        authenticator_data: ['symbol', 'bytes'],
        client_data_json: ['symbol', 'bytes'],
        ml_dsa_65_sig: ['symbol', includePq ? 'bytes' : 'void'],
        p256_sig: ['symbol', 'bytes'],
      },
    },
  );
}

async function fundViaFriendbot(pubKey) {
  for (let attempt = 1; attempt <= 4; attempt++) {
    try {
      const res = await globalThis.fetch(`${FRIENDBOT_URL}?addr=${encodeURIComponent(pubKey)}`);
      const text = await res.text();
      if (res.ok || text.includes('createAccountAlreadyExist') || text.includes('"successful":true')) {
        return;
      }
      console.warn(`Friendbot attempt ${attempt} for ${pubKey.slice(0, 8)} status ${res.status}: ${text.slice(0, 120)}`);
    } catch (err) {
      console.warn(`Friendbot attempt ${attempt} for ${pubKey.slice(0, 8)} error: ${err.message}`);
    }
    await new Promise((r) => setTimeout(r, 2000 * attempt));
  }
  throw new Error(`Failed to fund ${pubKey} via Friendbot`);
}

async function sendAndConfirm(server, tx) {
  const sendRes = await server.sendTransaction(tx);
  if (sendRes.status === 'ERROR') {
    throw new Error(`sendTransaction ERROR: ${JSON.stringify(sendRes.errorResult ?? sendRes)}`);
  }
  const poll = await server.pollTransaction(sendRes.hash, { attempts: 35 });
  if (poll.status !== rpc.Api.GetTransactionStatus.SUCCESS) {
    throw new Error(`Tx ${sendRes.hash} failed with status ${poll.status}`);
  }
  return { hash: sendRes.hash, ledger: poll.ledger, poll };
}

async function runSimpleOp(server, feePayer, op, extraSigners = []) {
  const acct = await server.getAccount(feePayer.publicKey());
  const rawTx = new TransactionBuilder(acct, {
    fee: '1000000',
    networkPassphrase: Networks.TESTNET,
  })
    .addOperation(op)
    .setTimeout(180)
    .build();

  const sim = await server.simulateTransaction(rawTx);
  if (rpc.Api.isSimulationError(sim)) {
    throw new Error(`Simulation error: ${sim.error}`);
  }

  let prepared = rpc.assembleTransaction(rawTx, sim).build();
  prepared.sign(feePayer, ...extraSigners);
  const confirmed = await sendAndConfirm(server, prepared);
  return { ...confirmed, sim };
}

async function runTreasuryAuthedCall(
  server,
  feePayer,
  contractId,
  fnName,
  args,
  treasuryId,
  dualKeys,
  includePq,
  { simulateOnly = false } = {},
) {
  // Pass 1: Recording mode to collect SorobanAuthorizationEntry trees with live nonces.
  const acct1 = await server.getAccount(feePayer.publicKey());
  const recTx = new TransactionBuilder(acct1, {
    fee: '1000000',
    networkPassphrase: Networks.TESTNET,
  })
    .addOperation(
      Operation.invokeContractFunction({
        contract: contractId,
        function: fnName,
        args,
      }),
    )
    .setTimeout(180)
    .build();

  const sim1 = await server.simulateTransaction(recTx);
  if (rpc.Api.isSimulationError(sim1)) {
    throw new Error(`Pass-1 recording failed for ${fnName}: ${sim1.error}`);
  }

  const latest = await server.getLatestLedger();
  const validUntil = latest.sequence + 120;
  const rawAuths = sim1.result?.auth ?? [];
  if (rawAuths.length === 0) {
    throw new Error(`Expected auth entries for ${fnName}, got 0`);
  }

  const signedAuths = [];
  for (const entry of rawAuths) {
    const signed = await authorizeEntry(
      entry,
      async (_preimage, payload32) => ({
        signatureScVal: buildDualAuthScVal(payload32, dualKeys, includePq),
      }),
      validUntil,
      Networks.TESTNET,
      treasuryId,
    );
    signedAuths.push(signed);
  }

  // Pass 2: Enforcing mode executes clearmux_treasury::__check_auth on Stellar Core.
  const acct2 = await server.getAccount(feePayer.publicKey());
  const enfTx = new TransactionBuilder(acct2, {
    fee: '1000000',
    networkPassphrase: Networks.TESTNET,
  })
    .addOperation(
      Operation.invokeContractFunction({
        contract: contractId,
        function: fnName,
        args,
        auth: signedAuths,
      }),
    )
    .setTimeout(180)
    .build();

  const sim2 = await server.simulateTransaction(enfTx);
  if (simulateOnly) {
    return { sim2, isError: rpc.Api.isSimulationError(sim2) };
  }
  if (rpc.Api.isSimulationError(sim2)) {
    throw new Error(`Pass-2 enforcing simulation failed for ${fnName}: ${sim2.error}`);
  }

  const assembled = rpc.assembleTransaction(enfTx, sim2).build();
  assembled.sign(feePayer);
  const confirmed = await sendAndConfirm(server, assembled);
  return { ...confirmed, sim2 };
}

async function main() {
  const server = new rpc.Server(RPC_URL);
  const latest = await server.getLatestLedger();
  console.log(`Connected to ${RPC_URL} | Ledger #${latest.sequence} | Protocol ${latest.protocolVersion}`);

  const omnibusWasmPath = path.join(ROOT, 'target/wasm32v1-none/release/clearmux_omnibus.wasm');
  const treasuryWasmPath = path.join(ROOT, 'target/wasm32v1-none/release/clearmux_treasury.wasm');
  const omnibusWasm = fs.readFileSync(omnibusWasmPath);
  const treasuryWasm = fs.readFileSync(treasuryWasmPath);
  const omnibusSha = crypto.createHash('sha256').update(omnibusWasm).digest('hex');
  const treasurySha = crypto.createHash('sha256').update(treasuryWasm).digest('hex');
  console.log(`clearmux_omnibus.wasm: ${omnibusWasm.length} bytes (${omnibusSha})`);
  console.log(`clearmux_treasury.wasm: ${treasuryWasm.length} bytes (${treasurySha})`);

  // Generate fresh ephemeral Testnet Ed25519 accounts and store secrets outside the repo.
  const deployer = Keypair.random();
  const operator = Keypair.random();
  const payer = Keypair.random();
  const payoutRecipient = Keypair.random();
  const dualKeys = deriveDualKeys();
  const keysCachePath = path.join(
    KEYS_CACHE_DIR,
    `testnet-keys-${Date.now()}.json`,
  );

  fs.mkdirSync(KEYS_CACHE_DIR, { recursive: true, mode: 0o700 });
  fs.writeFileSync(
    keysCachePath,
    JSON.stringify(
      {
        createdAt: new Date().toISOString(),
        deployer: { publicKey: deployer.publicKey(), secret: deployer.secret() },
        operator: { publicKey: operator.publicKey(), secret: operator.secret() },
        payer: { publicKey: payer.publicKey(), secret: payer.secret() },
        payoutRecipient: {
          publicKey: payoutRecipient.publicKey(),
          secret: payoutRecipient.secret(),
        },
        treasurySigner: {
          p256SeedHex: dualKeys.p256SeedHex,
          pqSeedHex: dualKeys.pqSeedHex,
        },
      },
      null,
      2,
    ),
    { flag: 'wx', mode: 0o600 },
  );
  fs.chmodSync(keysCachePath, 0o600);
  console.log(`Saved generated Testnet signing keys to ${keysCachePath} (mode 0600).`);

  console.log('Funding deployer via Friendbot (single call), then creating operator/payer/recipient in 1 tx...');
  await fundViaFriendbot(deployer.publicKey());
  const deployerAcct = await server.getAccount(deployer.publicKey());
  const createTx = new TransactionBuilder(deployerAcct, {
    fee: '100000',
    networkPassphrase: Networks.TESTNET,
  })
    .addOperation(
      Operation.createAccount({
        destination: operator.publicKey(),
        startingBalance: '100',
      }),
    )
    .addOperation(
      Operation.createAccount({
        destination: payer.publicKey(),
        startingBalance: '5500',
      }),
    )
    .addOperation(
      Operation.createAccount({
        destination: payoutRecipient.publicKey(),
        startingBalance: '20',
      }),
    )
    .setTimeout(120)
    .build();
  createTx.sign(deployer);
  const fundRes = await sendAndConfirm(server, createTx);
  console.log(`All 4 Testnet accounts funded in 1 tx (${fundRes.hash}, ledger #${fundRes.ledger}).`);

  const tokenContractId = Asset.native().contractId(Networks.TESTNET);
  const pqThresholdStroops = 1000_0000000n;
  const dailyCapStroops = 5000_0000000n;

  // 1. Upload Wasm binaries
  console.log('Uploading clearmux_treasury.wasm...');
  await runSimpleOp(server, deployer, Operation.uploadContractWasm({ wasm: treasuryWasm }));
  console.log('Uploading clearmux_omnibus.wasm...');
  await runSimpleOp(server, deployer, Operation.uploadContractWasm({ wasm: omnibusWasm }));

  // 2. Deploy clearmux_treasury
  console.log('Deploying clearmux_treasury...');
  const treasuryDeploy = await runSimpleOp(
    server,
    deployer,
    Operation.createCustomContract({
      address: Address.fromString(deployer.publicKey()),
      wasmHash: Buffer.from(treasurySha, 'hex'),
      salt: crypto.randomBytes(32),
      constructorArgs: [
        nativeToScVal(Buffer.from(dualKeys.p256PublicKey), { type: 'bytes' }),
        nativeToScVal(Buffer.from(dualKeys.pqPublicKey), { type: 'bytes' }),
        nativeToScVal(pqThresholdStroops, { type: 'i128' }),
        nativeToScVal(dailyCapStroops, { type: 'i128' }),
      ],
    }),
  );
  const treasuryContractId = Address.fromScVal(treasuryDeploy.poll.returnValue).toString();
  console.log(`clearmux_treasury deployed: ${treasuryContractId} (tx ${treasuryDeploy.hash})`);

  // 3. Deploy clearmux_omnibus pointing to clearmux_treasury
  console.log('Deploying clearmux_omnibus...');
  const omnibusDeploy = await runSimpleOp(
    server,
    deployer,
    Operation.createCustomContract({
      address: Address.fromString(deployer.publicKey()),
      wasmHash: Buffer.from(omnibusSha, 'hex'),
      salt: crypto.randomBytes(32),
      constructorArgs: [
        Address.fromString(treasuryContractId).toScVal(),
        Address.fromString(operator.publicKey()).toScVal(),
        Address.fromString(tokenContractId).toScVal(),
      ],
    }),
  );
  const omnibusContractId = Address.fromScVal(omnibusDeploy.poll.returnValue).toString();
  console.log(`clearmux_omnibus deployed: ${omnibusContractId} (tx ${omnibusDeploy.hash})`);

  console.log('Binding the treasury to the newly deployed omnibus vault...');
  const txBind = await runTreasuryAuthedCall(
    server,
    deployer,
    treasuryContractId,
    'bind_vault',
    [Address.fromString(omnibusContractId).toScVal()],
    treasuryContractId,
    dualKeys,
    true,
  );
  console.log(`  confirmed: ${txBind.hash} (ledger #${txBind.ledger})`);

  const proofTxs = [];

  // Tx 1a: Allowlist payout recipient via dual-curve (P-256 + ML-DSA-65)
  console.log('Tx 1a: allow_recipient via WebAuthn P-256 + ML-DSA-65...');
  const txAllow = await runTreasuryAuthedCall(
    server,
    deployer,
    treasuryContractId,
    'allow_recipient',
    [
      Address.fromString(payoutRecipient.publicKey()).toScVal(),
      nativeToScVal(true, { type: 'bool' }),
    ],
    treasuryContractId,
    dualKeys,
    true,
  );
  console.log(`  confirmed: ${txAllow.hash} (ledger #${txAllow.ledger})`);

  // Tx 1b: Register Sub-Account #101 (KES_MPESA) via dual-curve
  console.log('Tx 1b: register_sub_account #101 (KES_MPESA) via WebAuthn P-256 + ML-DSA-65...');
  const txReg101 = await runTreasuryAuthedCall(
    server,
    deployer,
    omnibusContractId,
    'register_sub_account',
    [
      nativeToScVal(101, { type: 'u32' }),
      Address.fromString(payoutRecipient.publicKey()).toScVal(),
      nativeToScVal(1, { type: 'u32' }),
      nativeToScVal('KE_MPESA', { type: 'symbol' }),
    ],
    treasuryContractId,
    dualKeys,
    true,
  );
  console.log(`  confirmed: ${txReg101.hash} (ledger #${txReg101.ledger})`);

  // Tx 1c: Register Sub-Account #202 (EUR_SEPA) via dual-curve
  console.log('Tx 1c: register_sub_account #202 (EUR_SEPA) via WebAuthn P-256 + ML-DSA-65...');
  const txReg202 = await runTreasuryAuthedCall(
    server,
    deployer,
    omnibusContractId,
    'register_sub_account',
    [
      nativeToScVal(202, { type: 'u32' }),
      Address.fromString(payoutRecipient.publicKey()).toScVal(),
      nativeToScVal(2, { type: 'u32' }),
      nativeToScVal('EUR_SEPA', { type: 'symbol' }),
    ],
    treasuryContractId,
    dualKeys,
    true,
  );
  console.log(`  confirmed: ${txReg202.hash} (ledger #${txReg202.ledger})`);

  proofTxs.push({
    id: 'tx1_register_corridors',
    label: 'Register Sub-Account #101 (KES_MPESA)',
    contract: 'omnibus-vault',
    txHash: txReg101.hash,
    ledger: txReg101.ledger,
    summary: 'Authorized on-chain via WebAuthn P-256 + 3,309-byte FIPS-204 ML-DSA-65.',
    curve: 'WebAuthn P-256 + ML-DSA-65',
  });

  // Generate sample CAP-0084 W-addresses
  const validKeId = packMuxRouteId(101, 1, 0);
  const validEurId = packMuxRouteId(202, 2, 0);
  const tamperedKeId = validKeId ^ 0x0001_0000n;

  const validKeW = makeMuxedContractAddress(omnibusContractId, validKeId);
  const validEurW = makeMuxedContractAddress(omnibusContractId, validEurId);
  const tamperedKeW = makeMuxedContractAddress(omnibusContractId, tamperedKeId);

  console.log(`Valid KES W-address:   ${validKeW.toString()}`);
  console.log(`Tampered W-address:    ${tamperedKeW.toString()}`);

  // Tx 2: Valid CAP-0084 W-address settlement (4,000.00 XLM -> Sub #101 so 2,550 XLM remains after sweeps)
  console.log('Tx 2: settle_muxed 4,000.00 XLM to valid CAP-0084 W-address (Sub #101)...');
  const txSettleValid = await runSimpleOp(
    server,
    payer,
    Operation.invokeContractFunction({
      contract: omnibusContractId,
      function: 'settle_muxed',
      args: [
        Address.fromString(payer.publicKey()).toScVal(),
        Address.fromString(tokenContractId).toScVal(),
        validKeW.toScVal(),
        nativeToScVal(4000_0000000n, { type: 'i128' }),
        nativeToScVal(1001n, { type: 'u64' }),
      ],
    }),
  );
  console.log(
    `  confirmed: ${txSettleValid.hash} (ledger #${txSettleValid.ledger}) ->`,
    scValToNative(txSettleValid.poll.returnValue),
  );
  proofTxs.push({
    id: 'tx2_valid_w_settlement',
    label: 'CAP-0084 W-Address Settlement (4,000 XLM)',
    contract: 'omnibus-vault',
    txHash: txSettleValid.hash,
    ledger: txSettleValid.ledger,
    summary: 'Cleared 4,000.00 XLM into Sub-Account #101 via CRC8-verified W-address.',
    curve: 'CAP-0084 W-Address',
  });

  // Also settle 350 XLM to Sub #202 (EUR_SEPA) so both corridors show live balances
  console.log('Tx 2b: settle_muxed 350.00 XLM to Sub #202 (EUR_SEPA)...');
  await runSimpleOp(
    server,
    payer,
    Operation.invokeContractFunction({
      contract: omnibusContractId,
      function: 'settle_muxed',
      args: [
        Address.fromString(payer.publicKey()).toScVal(),
        Address.fromString(tokenContractId).toScVal(),
        validEurW.toScVal(),
        nativeToScVal(350_0000000n, { type: 'i128' }),
        nativeToScVal(1002n, { type: 'u64' }),
      ],
    }),
  );

  // Tx 3: Mistyped W-address (CRC8 bit flip) -> automatic on-chain Quarantine Ticket #1
  console.log('Tx 3: settle_muxed 125.00 XLM to tampered CRC8 W-address -> Quarantine...');
  const txQuarantine1 = await runSimpleOp(
    server,
    payer,
    Operation.invokeContractFunction({
      contract: omnibusContractId,
      function: 'settle_muxed',
      args: [
        Address.fromString(payer.publicKey()).toScVal(),
        Address.fromString(tokenContractId).toScVal(),
        tamperedKeW.toScVal(),
        nativeToScVal(125_0000000n, { type: 'i128' }),
        nativeToScVal(1003n, { type: 'u64' }),
      ],
    }),
  );
  console.log(
    `  confirmed: ${txQuarantine1.hash} (ledger #${txQuarantine1.ledger}) ->`,
    scValToNative(txQuarantine1.poll.returnValue),
  );
  proofTxs.push({
    id: 'tx3_crc8_quarantine',
    label: 'Mistyped W-Address Quarantine (125 XLM)',
    contract: 'omnibus-vault',
    txHash: txQuarantine1.hash,
    ledger: txQuarantine1.ledger,
    summary: 'Caught 1-bit routing typo via CRC8 and isolated 125.00 XLM into Ticket #1.',
    curve: 'Self-Service Quarantine',
  });

  // Also quarantine 50 XLM on bare C-address (MissingMuxedId) as active Ticket #2
  console.log('Tx 3b: settle_muxed 50.00 XLM to bare C-address -> active Ticket #2...');
  await runSimpleOp(
    server,
    payer,
    Operation.invokeContractFunction({
      contract: omnibusContractId,
      function: 'settle_muxed',
      args: [
        Address.fromString(payer.publicKey()).toScVal(),
        Address.fromString(tokenContractId).toScVal(),
        Address.fromString(omnibusContractId).toScVal(),
        nativeToScVal(50_0000000n, { type: 'i128' }),
        nativeToScVal(1004n, { type: 'u64' }),
      ],
    }),
  );

  // Tx 4: Self-service atomic refund of Ticket #1
  console.log('Tx 4: reclaim_quarantined(1) -> atomic self-service refund...');
  const txReclaim = await runSimpleOp(
    server,
    payer,
    Operation.invokeContractFunction({
      contract: omnibusContractId,
      function: 'reclaim_quarantined',
      args: [nativeToScVal(1n, { type: 'u64' })],
    }),
  );
  console.log(`  confirmed: ${txReclaim.hash} (ledger #${txReclaim.ledger})`);
  proofTxs.push({
    id: 'tx4_atomic_reclaim',
    label: 'Self-Service Quarantine Refund (Ticket #1)',
    contract: 'omnibus-vault',
    txHash: txReclaim.hash,
    ledger: txReclaim.ledger,
    summary: 'Original depositor reclaimed 125.00 XLM atomically with zero operator action.',
    curve: 'Self-Service Quarantine',
  });

  // Tx 5: Routine sweep (200 XLM < 1,000 XLM threshold) authorized with WebAuthn P-256 ONLY
  console.log('Tx 5: sweep_sub_account 200.00 XLM (WebAuthn P-256 only)...');
  const txSweepLow = await runTreasuryAuthedCall(
    server,
    deployer,
    omnibusContractId,
    'sweep_sub_account',
    [
      nativeToScVal(101, { type: 'u32' }),
      Address.fromString(tokenContractId).toScVal(),
      Address.fromString(payoutRecipient.publicKey()).toScVal(),
      nativeToScVal(200_0000000n, { type: 'i128' }),
    ],
    treasuryContractId,
    dualKeys,
    false,
  );
  console.log(`  confirmed: ${txSweepLow.hash} (ledger #${txSweepLow.ledger})`);
  proofTxs.push({
    id: 'tx5_passkey_sweep',
    label: 'Routine Corridor Sweep (200 XLM)',
    contract: 'pq-treasury',
    txHash: txSweepLow.hash,
    ledger: txSweepLow.ledger,
    summary: 'Authorized below 1,000 XLM policy threshold via secp256r1_verify alone.',
    curve: 'WebAuthn P-256',
  });

  // Tx 6a: Probe above-threshold sweep (1,250 XLM) WITHOUT ML-DSA-65 -> verify host blocks it!
  console.log('Tx 6a: probing 1,250.00 XLM sweep WITHOUT ML-DSA-65 (expecting Error(Contract, #10))...');
  const probeReject = await runTreasuryAuthedCall(
    server,
    deployer,
    omnibusContractId,
    'sweep_sub_account',
    [
      nativeToScVal(101, { type: 'u32' }),
      Address.fromString(tokenContractId).toScVal(),
      Address.fromString(payoutRecipient.publicKey()).toScVal(),
      nativeToScVal(1250_0000000n, { type: 'i128' }),
    ],
    treasuryContractId,
    dualKeys,
    false,
    { simulateOnly: true },
  );
  if (!probeReject.isError) {
    throw new Error('Expected above-threshold sweep without ML-DSA-65 to be rejected!');
  }
  const pqRejectionObserved = probeReject.sim2.error;
  console.log(`  host rejected as expected: ${pqRejectionObserved}`);

  // Tx 6b: Execute 1,250 XLM sweep WITH BOTH WebAuthn P-256 AND 3,309-byte ML-DSA-65!
  console.log('Tx 6b: sweep_sub_account 1,250.00 XLM WITH WebAuthn P-256 + CAP-0087 ML-DSA-65...');
  const txSweepHigh = await runTreasuryAuthedCall(
    server,
    deployer,
    omnibusContractId,
    'sweep_sub_account',
    [
      nativeToScVal(101, { type: 'u32' }),
      Address.fromString(tokenContractId).toScVal(),
      Address.fromString(payoutRecipient.publicKey()).toScVal(),
      nativeToScVal(1250_0000000n, { type: 'i128' }),
    ],
    treasuryContractId,
    dualKeys,
    true,
  );
  console.log(`  confirmed: ${txSweepHigh.hash} (ledger #${txSweepHigh.ledger})`);
  proofTxs.push({
    id: 'tx6_dual_curve_pq_sweep',
    label: 'High-Value Institutional Sweep (1,250 XLM)',
    contract: 'pq-treasury',
    txHash: txSweepHigh.hash,
    ledger: txSweepHigh.ledger,
    summary: 'Enforced WebAuthn P-256 + 3,309-byte FIPS-204 ML-DSA-65 via ml_dsa_65_verify.',
    curve: 'WebAuthn P-256 + ML-DSA-65',
  });

  // Tx 7: Explicit State-Archival TTL bump
  console.log('Tx 7: bump_vault_ttl(101, XLM_SAC)...');
  const txBump = await runSimpleOp(
    server,
    operator,
    Operation.invokeContractFunction({
      contract: omnibusContractId,
      function: 'bump_vault_ttl',
      args: [
        nativeToScVal(101, { type: 'u32' }),
        Address.fromString(tokenContractId).toScVal(),
      ],
    }),
  );
  console.log(`  confirmed: ${txBump.hash} (ledger #${txBump.ledger})`);
  proofTxs.push({
    id: 'tx7_ttl_watermark_bump',
    label: 'State-Archival TTL Watermark Bump',
    contract: 'omnibus-vault',
    txHash: txBump.hash,
    ledger: txBump.ledger,
    summary: 'Extended Instance and Persistent Sub-Account #101 entries ahead of archival.',
    curve: 'CAP-0084 W-Address',
  });

  // Read final accounting snapshot from Testnet to verify invariant holds
  const snapAcct = await server.getAccount(deployer.publicKey());
  const snapTx = new TransactionBuilder(snapAcct, {
    fee: '100000',
    networkPassphrase: Networks.TESTNET,
  })
    .addOperation(
      Operation.invokeContractFunction({
        contract: omnibusContractId,
        function: 'get_accounting_snapshot',
        args: [Address.fromString(tokenContractId).toScVal()],
      }),
    )
    .setTimeout(60)
    .build();
  const snapSim = await server.simulateTransaction(snapTx);
  const snapNative = scValToNative(snapSim.result.retval);
  console.log('Final on-chain accounting snapshot:', snapNative);
  if (!snapNative.invariant_ok) {
    throw new Error('On-chain accounting invariant failed!');
  }

  const proofBundle = {
    network: 'testnet',
    rpcUrl: RPC_URL,
    explorerBase: EXPLORER_BASE,
    protocolVersion: latest.protocolVersion,
    deployedAt: new Date().toISOString(),
    tokenContractId,
    tokenSymbol: 'XLM',
    omnibusContractId,
    omnibusWasmSha256: omnibusSha,
    treasuryContractId,
    treasuryWasmSha256: treasurySha,
    payoutRecipient: payoutRecipient.publicKey(),
    operatorAddress: operator.publicKey(),
    sampleWAddresses: {
      validKeMpesa: validKeW.toString(),
      validEurSepa: validEurW.toString(),
      tamperedCrc8: tamperedKeW.toString(),
    },
    pqThresholdStroops: pqThresholdStroops.toString(),
    dailyCapStroops: dailyCapStroops.toString(),
    pqRejectionObserved,
    transactions: proofTxs,
  };

  fs.mkdirSync(path.join(ROOT, 'deployments'), { recursive: true });
  fs.mkdirSync(path.join(ROOT, 'web/src/data'), { recursive: true });
  const serialized = JSON.stringify(proofBundle, null, 2) + '\n';
  fs.writeFileSync(path.join(ROOT, 'deployments/testnet.proof.json'), serialized);
  fs.writeFileSync(path.join(ROOT, 'web/src/data/testnetProof.json'), serialized);
  const readmePath = path.join(ROOT, 'README.md');
  const readme = fs.readFileSync(readmePath, 'utf8');
  const startMarker = '<!-- GENERATED_TESTNET_DEPLOYMENT_START -->';
  const endMarker = '<!-- GENERATED_TESTNET_DEPLOYMENT_END -->';
  if (!readme.includes(startMarker) || !readme.includes(endMarker)) {
    throw new Error('README is missing the generated Testnet deployment markers');
  }
  const proofRows = proofTxs
    .map(
      (tx) =>
        `| ${tx.label} | ${tx.curve} | \`${tx.ledger}\` | [\`${tx.txHash.slice(0, 8)}...\`](${EXPLORER_BASE}/tx/${tx.txHash}) |`,
    )
    .join('\n');
  const deploymentSection = [
    '## Verified Protocol 30 Testnet deployment',
    '',
    'These IDs, hashes, and transactions were generated by the latest `scripts/prove_testnet.mjs` run.',
    '',
    '| Artifact | Value |',
    '| :--- | :--- |',
    `| \`clearmux_omnibus\` Contract ID | [\`${omnibusContractId}\`](${EXPLORER_BASE}/contract/${omnibusContractId}) |`,
    `| \`clearmux_omnibus.wasm\` SHA-256 | \`${omnibusSha}\` (${omnibusWasm.length} bytes) |`,
    `| \`clearmux_treasury\` Contract ID | [\`${treasuryContractId}\`](${EXPLORER_BASE}/contract/${treasuryContractId}) |`,
    `| \`clearmux_treasury.wasm\` SHA-256 | \`${treasurySha}\` (${treasuryWasm.length} bytes) |`,
    `| Native XLM SAC (Testnet) | \`${tokenContractId}\` |`,
    `| Sample valid \`KES_MPESA\` W-address | \`${validKeW.toString()}\` |`,
    `| Sample tampered CRC8 W-address | \`${tamperedKeW.toString()}\` |`,
    '',
    '### Confirmed Testnet proof transactions',
    '',
    '| Flow | Auth / Primitive | Ledger | Transaction |',
    '| :--- | :--- | ---: | :--- |',
    proofRows,
    '',
    'The proof bundle is stored in [deployments/testnet.proof.json](deployments/testnet.proof.json).',
  ].join('\n');
  const generatedBlock = `${startMarker}\n\n${deploymentSection}\n\n${endMarker}`;
  const updatedReadme = readme.replace(
    new RegExp(`${startMarker}[\\s\\S]*?${endMarker}`),
    generatedBlock,
  );
  fs.writeFileSync(readmePath, updatedReadme);
  console.log('Updated both proof JSON files and the generated Testnet deployment section in README.md.');
}

main().catch((err) => {
  console.error('FAILED:', err);
  process.exit(1);
});
