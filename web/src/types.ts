import type { DualSignerMaterial } from './lib/pqAuth';

export interface ProofTxRecord {
  id: string;
  label: string;
  contract: 'omnibus-vault' | 'pq-treasury';
  txHash: string;
  ledger: number;
  summary: string;
  curve: 'CAP-0084 W-Address' | 'Self-Service Quarantine' | 'WebAuthn P-256' | 'WebAuthn P-256 + ML-DSA-65';
}

export interface TestnetProofBundle {
  network: 'testnet';
  rpcUrl: string;
  explorerBase: string;
  protocolVersion: number;
  deployedAt: string;
  tokenContractId: string;
  tokenSymbol: string;
  omnibusContractId: string;
  omnibusWasmSha256: string;
  treasuryContractId: string;
  treasuryWasmSha256: string;
  payoutRecipient: string;
  operatorAddress: string;
  sampleWAddresses: {
    validKeMpesa: string;
    validEurSepa: string;
    tamperedCrc8: string;
  };
  pqThresholdStroops: string;
  dailyCapStroops: string;
  pqRejectionObserved: string;
  transactions: ProofTxRecord[];
}

export interface LiveAccountingSnapshot {
  sacBalance: bigint;
  subLedgers: bigint;
  quarantined: bigint;
  unattributedDelta: bigint;
  invariantOk: boolean;
  nextTicketId: number;
  sub101Balance: bigint;
  sub202Balance: bigint;
  latestLedger: number;
  protocolVersion: number;
}

export interface LiveQuarantineTicket {
  id: number;
  depositor: string;
  token: string;
  amount: bigint;
  rawMuxedId: bigint | null;
  reason: string;
  createdAt: number;
  resolved: boolean;
}

export interface LiveTtlEntry {
  label: string;
  contractId: string;
  durability: 'Instance' | 'Persistent' | 'Temporary';
  liveUntilLedger: number;
  remainingLedgers: number;
  estimatedHours: number;
  status: 'HEALTHY' | 'BUMP_RECOMMENDED' | 'ARCHIVED';
  estimatedBumpStroops: number;
}

export interface DualSignSimulationResult {
  allowed: boolean;
  requiresPq: boolean;
  amountUnits: number;
  verdictTitle: string;
  hostDetail: string;
  cpuInstructions: number | null;
  minResourceFeeStroops: string | null;
  authEntryBytes: number;
  p256SigBytes: number;
  pqSigBytes: number;
  payloadHex: string;
  challengeB64Url: string;
}

export interface TreasurySandboxTx {
  label: string;
  txHash: string;
}

export interface VisitorTreasurySandbox {
  omnibusContractId: string;
  treasuryContractId: string;
  payoutRecipient: string;
  dualKeys: DualSignerMaterial;
  transactions: TreasurySandboxTx[];
}
