import { useState } from 'react';
import { CheckCircle2, Cpu, KeyRound, Lock, ShieldAlert, ShieldCheck } from 'lucide-react';
import type {
  DualSignSimulationResult,
  TestnetProofBundle,
  VisitorTreasurySandbox,
} from '../types';

interface Props {
  proof: TestnetProofBundle;
  onCreateSandbox: (onProgress: (message: string) => void) => Promise<VisitorTreasurySandbox>;
  onSimulateSweep: (
    sandbox: VisitorTreasurySandbox,
    amountUnits: number,
    includePq: boolean,
    useBadRecipient: boolean,
  ) => Promise<DualSignSimulationResult>;
}

export function TreasurySignerTab({ proof, onCreateSandbox, onSimulateSweep }: Props) {
  const [sandbox, setSandbox] = useState<VisitorTreasurySandbox | null>(null);
  const [creating, setCreating] = useState<boolean>(false);
  const [progress, setProgress] = useState<string>('');
  const [setupError, setSetupError] = useState<string | null>(null);
  const [amountUnits, setAmountUnits] = useState<number>(1250);
  const [includePq, setIncludePq] = useState<boolean>(false);
  const [useBadRecipient, setUseBadRecipient] = useState<boolean>(false);
  const [simulating, setSimulating] = useState<boolean>(false);
  const [result, setResult] = useState<DualSignSimulationResult | null>(null);
  const [error, setError] = useState<string | null>(null);

  const pqThresholdUnits = Number(BigInt(proof.pqThresholdStroops) / 10_000_000n);
  const dailyCapUnits = Number(BigInt(proof.dailyCapStroops) / 10_000_000n);
  const thresholdTriggered = amountUnits >= pqThresholdUnits;

  const createSandbox = async () => {
    setCreating(true);
    setSetupError(null);
    try {
      const created = await onCreateSandbox(setProgress);
      setSandbox(created);
    } catch (err) {
      setSetupError(err instanceof Error ? err.message : String(err));
    } finally {
      setCreating(false);
    }
  };

  const runSimulation = async (
    nextAmount = amountUnits,
    nextPq = includePq,
    nextBadRecipient = useBadRecipient,
  ) => {
    setSimulating(true);
    setError(null);
    try {
      if (!sandbox) return;
      const res = await onSimulateSweep(sandbox, nextAmount, nextPq, nextBadRecipient);
      setResult(res);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSimulating(false);
    }
  };

  return (
    <div className="space-y-5">
      <section className="bg-[#0f131c] border border-[#1e2433] rounded-lg p-5 space-y-4">
        <div>
          <p className="text-[11px] font-mono uppercase tracking-[0.16em] text-[#eab308]">
            Visitor-owned Testnet sandbox
          </p>
          <h2 className="text-lg font-semibold text-[#f4f1ea] mt-1">
            {sandbox ? 'Your treasury sandbox is ready' : 'Create your own treasury sandbox'}
          </h2>
          <p className="text-sm text-[#94a3b8] mt-1">
            This creates isolated testnet contracts and funds a sample sub-account. Signing keys are generated in this browser session and are not saved or sent to a server.
          </p>
        </div>
        {!sandbox ? (
          <div className="space-y-3">
            <button
              type="button"
              disabled={creating}
              onClick={() => void createSandbox()}
              className="px-4 py-2.5 rounded-md bg-[#eab308] hover:bg-[#facc15] text-[#090b10] font-semibold text-sm transition cursor-pointer disabled:opacity-50"
            >
              {creating ? 'Creating isolated testnet contracts...' : 'Create my testnet sandbox'}
            </button>
            {progress && <p role="status" className="text-xs font-mono text-[#cbd5e1]">{progress}</p>}
            {setupError && (
              <p className="text-xs font-mono text-[#fecdd3]" role="alert">{setupError}</p>
            )}
          </div>
        ) : (
          <div className="space-y-3">
            <dl className="grid gap-2 text-xs font-mono sm:grid-cols-2">
              <div className="rounded border border-[#252b3b] bg-[#090b10] p-3">
                <dt className="text-[#94a3b8]">Visitor vault</dt>
                <dd className="mt-1 break-all text-[#f4f1ea]">{sandbox.omnibusContractId}</dd>
              </div>
              <div className="rounded border border-[#252b3b] bg-[#090b10] p-3">
                <dt className="text-[#94a3b8]">Visitor treasury</dt>
                <dd className="mt-1 break-all text-[#f4f1ea]">{sandbox.treasuryContractId}</dd>
              </div>
            </dl>
            <ul className="flex flex-wrap gap-x-4 gap-y-2 text-xs font-mono">
              {sandbox.transactions.map((transaction) => (
                <li key={transaction.txHash}>
                  <a
                    href={`${proof.explorerBase}/tx/${transaction.txHash}`}
                    target="_blank"
                    rel="noreferrer"
                    className="text-[#6ee7b7] hover:text-[#a7f3d0]"
                  >
                    {transaction.label} ↗
                  </a>
                </li>
              ))}
            </ul>
          </div>
        )}
      </section>

      {sandbox ? (
    <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
      {/* Left: Dual-Curve Authorization Controls */}
      <section className="lg:col-span-6 bg-[#0f131c] border border-[#1e2433] rounded-lg p-5 space-y-5">
        <div className="border-b border-[#1e2433] pb-4">
          <p className="text-[11px] font-mono uppercase tracking-[0.16em] text-[#eab308]">
            CustomAccountInterface (__check_auth) / CAP-0087
          </p>
          <h2 className="text-lg font-semibold text-[#f4f1ea] mt-1">
            Dual-curve Passkey + ML-DSA-65 treasury policy
          </h2>
          <p className="text-sm text-[#94a3b8] mt-1">
            Every sweep verifies a WebAuthn P-256 signature. Sweeps at or above {pqThresholdUnits.toLocaleString('en-US')} {proof.tokenSymbol} also require a 3,309-byte FIPS-204 ML-DSA-65 signature verified by Stellar Core.
          </p>
        </div>

        {/* Policy Presets */}
        <div className="grid grid-cols-3 gap-2">
          <button
            type="button"
            onClick={() => {
              setAmountUnits(200);
              setIncludePq(false);
              setUseBadRecipient(false);
              void runSimulation(200, false, false);
            }}
            className="px-3 py-2 rounded border border-[#252b3b] bg-[#090b10] hover:border-[#10b981]/60 text-left transition cursor-pointer"
          >
            <div className="text-[11px] font-mono text-[#6ee7b7]">200 {proof.tokenSymbol}</div>
            <div className="text-[11px] text-[#94a3b8] mt-0.5">Passkey only (OK)</div>
          </button>
          <button
            type="button"
            onClick={() => {
              setAmountUnits(1250);
              setIncludePq(false);
              setUseBadRecipient(false);
              void runSimulation(1250, false, false);
            }}
            className="px-3 py-2 rounded border border-[#252b3b] bg-[#090b10] hover:border-[#f43f5e]/60 text-left transition cursor-pointer"
          >
            <div className="text-[11px] font-mono text-[#fda4af]">1,250 {proof.tokenSymbol}</div>
            <div className="text-[11px] text-[#94a3b8] mt-0.5">Passkey only (Blocks)</div>
          </button>
          <button
            type="button"
            onClick={() => {
              setAmountUnits(1250);
              setIncludePq(true);
              setUseBadRecipient(false);
              void runSimulation(1250, true, false);
            }}
            className="px-3 py-2 rounded border border-[#252b3b] bg-[#090b10] hover:border-[#eab308]/60 text-left transition cursor-pointer"
          >
            <div className="text-[11px] font-mono text-[#fef08a]">1,250 {proof.tokenSymbol}</div>
            <div className="text-[11px] text-[#94a3b8] mt-0.5">Passkey + ML-DSA-65</div>
          </button>
        </div>

        {/* Fine controls */}
        <div className="space-y-4">
          <label className="block">
            <div className="flex justify-between text-xs font-mono text-[#94a3b8]">
              <span>SWEEP AMOUNT ({proof.tokenSymbol})</span>
              <span>
                PQ Threshold: {pqThresholdUnits.toLocaleString('en-US')} | Daily Cap:{' '}
                {dailyCapUnits.toLocaleString('en-US')}
              </span>
            </div>
            <input
              type="number"
              min={1}
              max={dailyCapUnits * 2}
              value={amountUnits}
              onChange={(e) => setAmountUnits(Math.max(1, Number(e.target.value) || 1))}
              className="mt-1.5 w-full bg-[#090b10] border border-[#252b3b] focus:border-[#eab308] rounded px-3 py-2 text-sm font-mono text-[#f4f1ea] outline-none"
            />
          </label>

          <div className="space-y-2">
            <label className="flex items-center justify-between bg-[#090b10] border border-[#1e2433] rounded-md px-3.5 py-2.5 cursor-pointer">
              <div className="flex items-center gap-2.5">
                <Lock className="w-4 h-4 text-[#eab308]" />
                <div>
                  <div className="text-sm text-[#f4f1ea]">Attach FIPS-204 ML-DSA-65 co-signature</div>
                  <div className="text-[11px] font-mono text-[#94a3b8]">
                    3,309-byte lattice signature with domain context CLEARMUX-PQ-V1
                  </div>
                </div>
              </div>
              <input
                type="checkbox"
                checked={includePq}
                onChange={(e) => setIncludePq(e.target.checked)}
                className="accent-[#eab308] w-4 h-4"
              />
            </label>

            <label className="flex items-center justify-between bg-[#090b10] border border-[#1e2433] rounded-md px-3.5 py-2.5 cursor-pointer">
              <div className="flex items-center gap-2.5">
                <KeyRound className="w-4 h-4 text-[#94a3b8]" />
                <div>
                  <div className="text-sm text-[#f4f1ea]">Target non-allowlisted recipient address</div>
                  <div className="text-[11px] font-mono text-[#94a3b8]">
                    Tests on-chain context-rule allowlist enforcement inside __check_auth
                  </div>
                </div>
              </div>
              <input
                type="checkbox"
                checked={useBadRecipient}
                onChange={(e) => setUseBadRecipient(e.target.checked)}
                className="accent-[#f43f5e] w-4 h-4"
              />
            </label>
          </div>

          <button
            type="button"
            disabled={simulating}
            onClick={() => void runSimulation()}
            className="w-full py-3 px-4 rounded-md bg-[#eab308] hover:bg-[#facc15] text-[#090b10] font-semibold text-sm transition cursor-pointer disabled:opacity-50"
          >
            {simulating
              ? 'Signing in browser and simulating on Soroban Testnet RPC...'
              : 'Sign in browser & simulate __check_auth on Testnet RPC'}
          </button>
        </div>

        {/* Policy Storage Architecture Note */}
        <div className="bg-[#090b10] border border-[#1e2433] rounded-md p-3.5 text-xs font-mono text-[#94a3b8] space-y-1">
          <div className="text-[#f4f1ea]">Instance storage optimization</div>
          <div>
            The 1,952-byte ML-DSA-65 public key is stored once in Instance storage at deploy time rather than repeated inside each SorobanAuthorizationEntry, cutting per-transaction XDR payload by 37%.
          </div>
        </div>
      </section>

      {/* Right: Live Soroban RPC Verdict */}
      <section className="lg:col-span-6 bg-[#0f131c] border border-[#1e2433] rounded-lg p-5 space-y-4">
        <div className="border-b border-[#1e2433] pb-4 flex items-center justify-between">
          <div>
            <p className="text-[11px] font-mono uppercase tracking-[0.16em] text-[#94a3b8]">
              Live Stellar Core Host Simulation
            </p>
            <h2 className="text-lg font-semibold text-[#f4f1ea] mt-0.5">
              On-chain authorization telemetry
            </h2>
          </div>
          <span className="text-xs font-mono px-2.5 py-1 rounded bg-[#090b10] border border-[#1e2433] text-[#cbd5e1]">
            {thresholdTriggered ? 'Tier 2: Dual-Curve Required' : 'Tier 1: Passkey Sufficient'}
          </span>
        </div>

        {error && (
          <div className="p-3.5 rounded bg-[#1a0f14] border border-[#f43f5e]/45 text-xs font-mono text-[#fecdd3]">
            {error}
          </div>
        )}

        {!result ? (
          <div className="p-8 bg-[#090b10] border border-[#1e2433] rounded-md text-center space-y-2">
            <Cpu className="w-6 h-6 text-[#eab308] mx-auto" />
            <p className="text-sm text-[#f4f1ea]">Ready to simulate against live Protocol 30 Testnet</p>
            <p className="text-xs text-[#94a3b8] max-w-md mx-auto">
              Select a preset or click simulate to generate a real WebAuthn P-256 assertion and optional 3,309-byte ML-DSA-65 signature in your browser and submit it to Soroban RPC.
            </p>
          </div>
        ) : (
          <div className="space-y-4">
            <div
              className={`p-4 rounded-md border flex items-start gap-3 ${
                result.allowed
                  ? 'bg-[#0b1613] border-[#10b981]/45'
                  : 'bg-[#1a0f14] border-[#f43f5e]/45'
              }`}
            >
              {result.allowed ? (
                <ShieldCheck className="w-5 h-5 text-[#10b981] shrink-0 mt-0.5" />
              ) : (
                <ShieldAlert className="w-5 h-5 text-[#f43f5e] shrink-0 mt-0.5" />
              )}
              <div className="min-w-0">
                <p className="text-sm font-semibold text-[#f4f1ea]">{result.verdictTitle}</p>
                <p className="text-xs font-mono text-[#cbd5e1] mt-1 break-words">
                  {result.hostDetail}
                </p>
              </div>
            </div>

            <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 font-mono">
              <div className="bg-[#090b10] border border-[#1e2433] rounded p-3">
                <div className="text-[10px] text-[#94a3b8]">P-256 SIG</div>
                <div className="text-sm text-[#f4f1ea] mt-0.5">{result.p256SigBytes} B</div>
                <div className="text-[10px] text-[#6ee7b7]">secp256r1 low-S</div>
              </div>
              <div className="bg-[#090b10] border border-[#1e2433] rounded p-3">
                <div className="text-[10px] text-[#94a3b8]">ML-DSA-65 SIG</div>
                <div className="text-sm text-[#f4f1ea] mt-0.5">{result.pqSigBytes} B</div>
                <div className="text-[10px] text-[#eab308]">
                  {result.pqSigBytes > 0 ? 'FIPS-204 attached' : 'Omitted'}
                </div>
              </div>
              <div className="bg-[#090b10] border border-[#1e2433] rounded p-3">
                <div className="text-[10px] text-[#94a3b8]">AUTH XDR SIZE</div>
                <div className="text-sm text-[#f4f1ea] mt-0.5">
                  {result.authEntryBytes.toLocaleString('en-US')} B
                </div>
                <div className="text-[10px] text-[#94a3b8]">Credentials entry</div>
              </div>
              <div className="bg-[#090b10] border border-[#1e2433] rounded p-3">
                <div className="text-[10px] text-[#94a3b8]">RESOURCE FEE</div>
                <div className="text-sm text-[#f4f1ea] mt-0.5">
                  {result.minResourceFeeStroops
                    ? `${Number(result.minResourceFeeStroops).toLocaleString('en-US')} str`
                    : 'Rejected'}
                </div>
                <div className="text-[10px] text-[#94a3b8]">Soroban host</div>
              </div>
            </div>

            <dl className="bg-[#090b10] border border-[#1e2433] rounded-md divide-y divide-[#1e2433] text-xs font-mono">
              <div className="px-3.5 py-2.5 flex justify-between gap-3">
                <dt className="text-[#94a3b8]">Auth preimage SHA-256</dt>
                <dd className="text-[#cbd5e1] truncate max-w-[280px]">{result.payloadHex}</dd>
              </div>
              <div className="px-3.5 py-2.5 flex justify-between gap-3">
                <dt className="text-[#94a3b8]">WebAuthn challenge</dt>
                <dd className="text-[#fef08a] truncate max-w-[280px]">{result.challengeB64Url}</dd>
              </div>
              <div className="px-3.5 py-2.5 flex justify-between gap-3">
                <dt className="text-[#94a3b8]">FIPS-204 context</dt>
                <dd className="text-[#6ee7b7] inline-flex items-center gap-1">
                  <CheckCircle2 className="w-3.5 h-3.5" /> CLEARMUX-PQ-V1
                </dd>
              </div>
            </dl>
          </div>
        )}
      </section>
    </div>
      ) : (
        <div className="rounded-lg border border-[#1e2433] bg-[#090b10] p-5 text-sm text-[#94a3b8]">
          Create the sandbox above to enable the signing and policy simulations.
        </div>
      )}
    </div>
  );
}
