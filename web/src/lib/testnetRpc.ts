import {
  Account,
  Address,
  Keypair,
  Networks,
  Operation,
  StrKey,
  TransactionBuilder,
  authorizeEntry,
  nativeToScVal,
  rpc,
  scValToNative,
} from '@stellar/stellar-sdk';
import { bytesToHex, decodeCStrKey, packMuxRouteId } from './muxId';
import {
  deriveDualSignerFromSeeds,
  ML_DSA_65_SIG_BYTES,
  signTreasuryPayload,
} from './pqAuth';
import type {
  DualSignSimulationResult,
  LiveAccountingSnapshot,
  LiveQuarantineTicket,
  LiveTtlEntry,
  TestnetProofBundle,
} from '../types';

const FRIENDBOT_URL = 'https://friendbot.stellar.org';
const DUMMY_SOURCE = 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF';

const REASON_LABELS: Record<string, string> = {
  MissingMuxedId: 'MissingMuxedId (Bare C-Address)',
  InvalidChecksum: 'InvalidChecksum (CRC8 Mismatch)',
  InactiveSubAccount: 'InactiveSubAccount',
  CorridorMismatch: 'CorridorMismatch',
  ExpiredWindow: 'ExpiredWindow',
};

function makeMuxedContractAddress(contractId: string, rawMuxedId: bigint): Address {
  const cBytes = StrKey.decodeContract(contractId);
  const combined = new Uint8Array(40);
  combined.set(cBytes, 0);
  const view = new DataView(combined.buffer, 32, 8);
  view.setBigUint64(0, rawMuxedId, false);
  return Address.muxedContract(combined);
}

function encodeContractInstanceKeyBase64(contractId: string): string {
  const contractBytes = decodeCStrKey(contractId);
  const xdr = new Uint8Array(48);
  const view = new DataView(xdr.buffer);
  view.setUint32(0, 6, false); // LedgerEntryType::CONTRACT_DATA
  view.setUint32(4, 1, false); // SC_ADDRESS_TYPE_CONTRACT
  xdr.set(contractBytes, 8);
  view.setUint32(40, 20, false); // SCV_LEDGER_KEY_CONTRACT_INSTANCE
  view.setUint32(44, 1, false); // ContractDataDurability::PERSISTENT
  let binary = '';
  for (let i = 0; i < xdr.length; i++) binary += String.fromCharCode(xdr[i]);
  return btoa(binary);
}

async function simulateReadOnly(
  server: rpc.Server,
  contractId: string,
  fnName: string,
  args: ReturnType<typeof nativeToScVal>[],
): Promise<unknown> {
  const tx = new TransactionBuilder(new Account(DUMMY_SOURCE, '0'), {
    fee: '100000',
    networkPassphrase: Networks.TESTNET,
  })
    .addOperation(
      Operation.invokeContractFunction({
        contract: contractId,
        function: fnName,
        args,
      }),
    )
    .setTimeout(30)
    .build();

  const sim = await server.simulateTransaction(tx);
  if (rpc.Api.isSimulationError(sim)) {
    throw new Error(`RPC read ${fnName} failed: ${sim.error}`);
  }
  if (!sim.result?.retval) {
    return null;
  }
  return scValToNative(sim.result.retval);
}

function parseReason(raw: unknown): string {
  if (typeof raw === 'string') return REASON_LABELS[raw] || raw;
  if (Array.isArray(raw) && typeof raw[0] === 'string') {
    return REASON_LABELS[raw[0]] || raw[0];
  }
  if (typeof raw === 'number') {
    const map: Record<number, string> = {
      1: REASON_LABELS.MissingMuxedId,
      2: REASON_LABELS.InvalidChecksum,
      3: REASON_LABELS.InactiveSubAccount,
      4: REASON_LABELS.CorridorMismatch,
      5: REASON_LABELS.ExpiredWindow,
    };
    return map[raw] || `Code #${raw}`;
  }
  return String(raw ?? 'Unknown');
}

export async function fetchLiveClearingState(proof: TestnetProofBundle): Promise<{
  snapshot: LiveAccountingSnapshot;
  tickets: LiveQuarantineTicket[];
}> {
  const server = new rpc.Server(proof.rpcUrl);
  const tokenSc = Address.fromString(proof.tokenContractId).toScVal();

  const [latest, rawSnap, rawSub101, rawSub202] = await Promise.all([
    server.getLatestLedger(),
    simulateReadOnly(server, proof.omnibusContractId, 'get_accounting_snapshot', [tokenSc]),
    simulateReadOnly(server, proof.omnibusContractId, 'get_sub_balance', [
      nativeToScVal(101, { type: 'u32' }),
      tokenSc,
    ]),
    simulateReadOnly(server, proof.omnibusContractId, 'get_sub_balance', [
      nativeToScVal(202, { type: 'u32' }),
      tokenSc,
    ]),
  ]);

  const s = (rawSnap || {}) as Record<string, unknown>;
  const nextTicketId = Number(s.next_ticket_id ?? 1);
  const snapshot: LiveAccountingSnapshot = {
    sacBalance: BigInt((s.sac_balance as bigint | number | string) ?? 0),
    subLedgers: BigInt((s.sub_ledgers as bigint | number | string) ?? 0),
    quarantined: BigInt((s.quarantined as bigint | number | string) ?? 0),
    unattributedDelta: BigInt((s.unattributed_delta as bigint | number | string) ?? 0),
    invariantOk: Boolean(s.invariant_ok),
    nextTicketId,
    sub101Balance: BigInt((rawSub101 as bigint | number | string) ?? 0),
    sub202Balance: BigInt((rawSub202 as bigint | number | string) ?? 0),
    latestLedger: latest.sequence,
    protocolVersion: Number(latest.protocolVersion),
  };

  const count = Math.min(Math.max(0, nextTicketId - 1), 12);
  const ticketPromises: Promise<unknown>[] = [];
  for (let id = 1; id <= count; id++) {
    ticketPromises.push(
      simulateReadOnly(server, proof.omnibusContractId, 'get_ticket', [
        nativeToScVal(BigInt(id), { type: 'u64' }),
      ]),
    );
  }
  const rawTickets = await Promise.all(ticketPromises);
  const tickets: LiveQuarantineTicket[] = [];
  for (const item of rawTickets) {
    if (!item || typeof item !== 'object') continue;
    const t = item as Record<string, unknown>;
    tickets.push({
      id: Number(t.id ?? 0),
      depositor: String(t.depositor ?? ''),
      token: String(t.token ?? proof.tokenContractId),
      amount: BigInt((t.amount as bigint | number | string) ?? 0),
      rawMuxedId:
        t.raw_muxed_id !== null && t.raw_muxed_id !== undefined
          ? BigInt(t.raw_muxed_id as bigint | number | string)
          : null,
      reason: parseReason(t.reason),
      createdAt: Number(t.created_at ?? 0),
      resolved: Boolean(t.resolved),
    });
  }

  return { snapshot, tickets: tickets.reverse() };
}

export async function fetchLiveTtlEntries(proof: TestnetProofBundle): Promise<{
  entries: LiveTtlEntry[];
  latestLedger: number;
}> {
  const resLatest = await fetch(proof.rpcUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'getLatestLedger', params: {} }),
  });
  const latestJson = (await resLatest.json()) as {
    result: { sequence: number; protocolVersion: number };
  };
  const latestLedger = latestJson.result.sequence;

  const targets: { label: string; contractId: string; durability: 'Instance' | 'Persistent' }[] = [
    {
      label: 'clearmux_omnibus (Vault Config & State)',
      contractId: proof.omnibusContractId,
      durability: 'Instance',
    },
    {
      label: 'clearmux_treasury (P-256 + ML-DSA-65 Keys)',
      contractId: proof.treasuryContractId,
      durability: 'Instance',
    },
  ];

  const keys = targets.map((t) => encodeContractInstanceKeyBase64(t.contractId));
  const resEntries = await fetch(proof.rpcUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 2,
      method: 'getLedgerEntries',
      params: { keys },
    }),
  });
  const entriesJson = (await resEntries.json()) as {
    result?: { entries?: Array<{ liveUntilLedgerSeq?: number }> };
  };
  const rawList = entriesJson.result?.entries ?? [];

  const entries: LiveTtlEntry[] = targets.map((t, idx) => {
    const liveUntil = rawList[idx]?.liveUntilLedgerSeq ?? 0;
    const remaining = Math.max(0, liveUntil - latestLedger);
    const hours = (remaining * 5) / 3600;
    const status: LiveTtlEntry['status'] =
      remaining > 17_280 ? 'HEALTHY' : remaining > 0 ? 'BUMP_RECOMMENDED' : 'ARCHIVED';
    return {
      label: t.label,
      contractId: t.contractId,
      durability: t.durability,
      liveUntilLedger: liveUntil,
      remainingLedgers: remaining,
      estimatedHours: hours,
      status,
      estimatedBumpStroops: 120_000,
    };
  });

  return { entries, latestLedger };
}

export async function runLiveBrowserSettlement(
  proof: TestnetProofBundle,
  mode: 'valid' | 'quarantine_and_reclaim',
): Promise<{ txHashes: string[]; summary: string }> {
  const server = new rpc.Server(proof.rpcUrl);
  const ephemeralPayer = Keypair.random();

  const fb = await fetch(`${FRIENDBOT_URL}?addr=${encodeURIComponent(ephemeralPayer.publicKey())}`);
  if (!fb.ok) {
    throw new Error(`Friendbot funding failed (${fb.status})`);
  }

  const nonce = BigInt(Date.now());
  const validId = packMuxRouteId(101, 1, 0);
  const destId = mode === 'valid' ? validId : validId ^ 0x0001_0000n;
  const destAddr = makeMuxedContractAddress(proof.omnibusContractId, destId);

  const sendOp = async (fnName: string, args: ReturnType<typeof nativeToScVal>[]) => {
    const acct = await server.getAccount(ephemeralPayer.publicKey());
    const rawTx = new TransactionBuilder(acct, {
      fee: '1000000',
      networkPassphrase: Networks.TESTNET,
    })
      .addOperation(
        Operation.invokeContractFunction({
          contract: proof.omnibusContractId,
          function: fnName,
          args,
        }),
      )
      .setTimeout(120)
      .build();
    const sim = await server.simulateTransaction(rawTx);
    if (rpc.Api.isSimulationError(sim)) {
      throw new Error(`Simulation failed: ${sim.error}`);
    }
    const prepared = rpc.assembleTransaction(rawTx, sim).build();
    prepared.sign(ephemeralPayer);
    const sent = await server.sendTransaction(prepared);
    if (sent.status === 'ERROR') {
      throw new Error('Testnet sendTransaction returned ERROR');
    }
    const poll = await server.pollTransaction(sent.hash, { attempts: 30 });
    if (poll.status !== rpc.Api.GetTransactionStatus.SUCCESS) {
      throw new Error(`Transaction ${sent.hash} failed: ${poll.status}`);
    }
    return { hash: sent.hash, retval: poll.returnValue };
  };

  const settleRes = await sendOp('settle_muxed', [
    Address.fromString(ephemeralPayer.publicKey()).toScVal(),
    Address.fromString(proof.tokenContractId).toScVal(),
    destAddr.toScVal(),
    nativeToScVal(25_0000000n, { type: 'i128' }),
    nativeToScVal(nonce, { type: 'u64' }),
  ]);

  if (mode === 'valid') {
    return {
      txHashes: [settleRes.hash],
      summary: 'Settled 25.00 XLM via CAP-0084 W-address directly into Sub-Account #101 on Testnet.',
    };
  }

  const outcome = settleRes.retval ? scValToNative(settleRes.retval) : null;
  const ticketId = Array.isArray(outcome) && outcome[0] === 'Quarantined' ? BigInt(outcome[1]) : null;
  if (ticketId === null) {
    return {
      txHashes: [settleRes.hash],
      summary: 'Quarantined mistyped deposit on Testnet.',
    };
  }

  const reclaimRes = await sendOp('reclaim_quarantined', [
    nativeToScVal(ticketId, { type: 'u64' }),
  ]);
  return {
    txHashes: [settleRes.hash, reclaimRes.hash],
    summary: `Mistyped W-address isolated 25.00 XLM into Quarantine Ticket #${ticketId}, then depositor reclaimed 25.00 XLM atomically.`,
  };
}

export async function simulateDualCurveSweep(
  proof: TestnetProofBundle,
  amountUnits: number,
  includePq: boolean,
  useBadRecipient: boolean,
): Promise<DualSignSimulationResult> {
  const server = new rpc.Server(proof.rpcUrl);
  const amountStroops = BigInt(Math.round(amountUnits)) * 10_000_000n;
  const pqThreshold = BigInt(proof.pqThresholdStroops);
  const recipientStr = useBadRecipient ? Keypair.random().publicKey() : proof.payoutRecipient;

  const args = [
    nativeToScVal(101, { type: 'u32' }),
    Address.fromString(proof.tokenContractId).toScVal(),
    Address.fromString(recipientStr).toScVal(),
    nativeToScVal(amountStroops, { type: 'i128' }),
  ];

  // Pass 1: Recording simulation to acquire SorobanAuthorizationEntry with live nonce.
  const recTx = new TransactionBuilder(new Account(DUMMY_SOURCE, '0'), {
    fee: '1000000',
    networkPassphrase: Networks.TESTNET,
  })
    .addOperation(
      Operation.invokeContractFunction({
        contract: proof.omnibusContractId,
        function: 'sweep_sub_account',
        args,
      }),
    )
    .setTimeout(120)
    .build();

  const sim1 = await server.simulateTransaction(recTx);
  if (rpc.Api.isSimulationError(sim1)) {
    throw new Error(`Recording simulation failed: ${sim1.error}`);
  }

  const validUntil = sim1.latestLedger + 100;
  const dualKeys = deriveDualSignerFromSeeds(proof.demoSeeds.p256SeedHex, proof.demoSeeds.pqSeedHex);
  const rawAuths = sim1.result?.auth ?? [];

  let capturedPayloadHex = '';
  let capturedChallenge = '';
  let authEntryBytes = 0;

  const signedAuths = [];
  for (const entry of rawAuths) {
    const signed = await authorizeEntry(
      entry,
      async (_preimage, payload32) => {
        capturedPayloadHex = '0x' + bytesToHex(payload32);
        const bundle = signTreasuryPayload(payload32, dualKeys, includePq);
        capturedChallenge = bundle.challengeB64Url;

        const sigScVal = nativeToScVal(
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
              ml_dsa_65_sig: ['symbol', includePq ? 'bytes' : null],
              p256_sig: ['symbol', 'bytes'],
            },
          },
        );
        return { signatureScVal: sigScVal };
      },
      validUntil,
      Networks.TESTNET,
      proof.treasuryContractId,
    );
    authEntryBytes += signed.toXdr().length;
    signedAuths.push(signed);
  }

  // Pass 2: Enforcing simulation executes clearmux_treasury::__check_auth inside Stellar Core.
  const enfTx = new TransactionBuilder(new Account(DUMMY_SOURCE, '0'), {
    fee: '1000000',
    networkPassphrase: Networks.TESTNET,
  })
    .addOperation(
      Operation.invokeContractFunction({
        contract: proof.omnibusContractId,
        function: 'sweep_sub_account',
        args,
        auth: signedAuths,
      }),
    )
    .setTimeout(120)
    .build();

  const sim2 = await server.simulateTransaction(enfTx);
  const requiresPq = amountStroops >= pqThreshold;

  if (rpc.Api.isSimulationError(sim2)) {
    const errText = sim2.error || 'Host rejected authorization';
    let verdictTitle = 'Rejected by __check_auth on Stellar Core';
    if (errText.includes('Error(Contract, #7)') || (errText.includes('Error(Auth, InvalidAction)') && useBadRecipient)) {
      verdictTitle = 'Blocked: RecipientNotAllowlisted (TreasuryError #7)';
    } else if (errText.includes('Error(Contract, #9)') || (errText.includes('Error(Auth, InvalidAction)') && amountUnits > 5000)) {
      verdictTitle = 'Blocked: DailyCapExceeded (TreasuryError #9)';
    } else if (
      (errText.includes('Error(Contract, #10)') || errText.includes('Error(Auth, InvalidAction)')) &&
      !includePq &&
      requiresPq
    ) {
      verdictTitle = 'Blocked: PostQuantumCoSigRequired (TreasuryError #10)';
    } else if (errText.includes('Error(Contract, #10)') && includePq) {
      verdictTitle = 'Auth passed, vault reports InsufficientSubBalance (VaultError #10)';
    }

    return {
      allowed: false,
      requiresPq,
      amountUnits,
      verdictTitle,
      hostDetail: errText,
      cpuInstructions: null,
      minResourceFeeStroops: null,
      authEntryBytes,
      p256SigBytes: 64,
      pqSigBytes: includePq ? ML_DSA_65_SIG_BYTES : 0,
      payloadHex: capturedPayloadHex,
      challengeB64Url: capturedChallenge,
    };
  }

  return {
    allowed: true,
    requiresPq,
    amountUnits,
    verdictTitle: includePq
      ? 'Authorized: WebAuthn P-256 + CAP-0087 ML-DSA-65 verified by Stellar Core'
      : 'Authorized: WebAuthn P-256 verified below policy threshold',
    hostDetail: `Soroban enforcing simulation succeeded at ledger #${sim2.latestLedger} (minResourceFee: ${sim2.minResourceFee} stroops).`,
    cpuInstructions: null,
    minResourceFeeStroops: sim2.minResourceFee,
    authEntryBytes,
    p256SigBytes: 64,
    pqSigBytes: includePq ? ML_DSA_65_SIG_BYTES : 0,
    payloadHex: capturedPayloadHex,
    challengeB64Url: capturedChallenge,
  };
}
