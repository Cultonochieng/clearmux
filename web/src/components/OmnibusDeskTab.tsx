import { useState } from 'react';
import { ArrowUpRight, CheckCircle2, RefreshCw, ShieldAlert, Wallet } from 'lucide-react';
import type { LiveAccountingSnapshot, LiveQuarantineTicket, TestnetProofBundle } from '../types';

interface Props {
  proof: TestnetProofBundle;
  snapshot: LiveAccountingSnapshot | null;
  tickets: LiveQuarantineTicket[];
  loading: boolean;
  onRefresh: () => void;
  onRunSandboxFlow: (mode: 'valid' | 'quarantine_and_reclaim') => Promise<{
    txHashes: string[];
    summary: string;
  }>;
}

function fmtUnits(stroops: bigint): string {
  const whole = stroops / 10_000_000n;
  const frac = (stroops < 0n ? -stroops : stroops) % 10_000_000n;
  const cents = (frac / 100_000n).toString().padStart(2, '0');
  return `${whole.toLocaleString('en-US')}.${cents}`;
}

export function OmnibusDeskTab({
  proof,
  snapshot,
  tickets,
  loading,
  onRefresh,
  onRunSandboxFlow,
}: Props) {
  const [runningMode, setRunningMode] = useState<'valid' | 'quarantine_and_reclaim' | null>(null);
  const [runLog, setRunLog] = useState<{ summary: string; txHashes: string[] } | null>(null);
  const [runError, setRunError] = useState<string | null>(null);

  const executeLive = async (mode: 'valid' | 'quarantine_and_reclaim') => {
    setRunningMode(mode);
    setRunError(null);
    setRunLog(null);
    try {
      const res = await onRunSandboxFlow(mode);
      setRunLog(res);
    } catch (err) {
      setRunError(err instanceof Error ? err.message : String(err));
    } finally {
      setRunningMode(null);
    }
  };

  return (
    <div className="space-y-5">
      {/* Balance-Sheet Invariant Strip */}
      <div className="bg-[#0f131c] border border-[#1e2433] rounded-lg p-5">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#1e2433] pb-4">
          <div>
            <p className="text-[11px] font-mono uppercase tracking-[0.16em] text-[#eab308]">
              Live Soroban Testnet RPC State
            </p>
            <h2 className="text-lg font-semibold text-[#f4f1ea] mt-0.5">
              Omnibus vault balance-sheet invariant
            </h2>
          </div>
          <div className="flex items-center gap-3">
            {snapshot && (
              <span
                className={`inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-mono border ${
                  snapshot.invariantOk
                    ? 'bg-[#0b1613] text-[#6ee7b7] border-[#10b981]/40'
                    : 'bg-[#1a0f14] text-[#fda4af] border-[#f43f5e]/45'
                }`}
              >
                <CheckCircle2 className="w-3.5 h-3.5" />
                {snapshot.invariantOk ? 'INVARIANT HOLDS (DELTA = 0)' : 'UNATTRIBUTED SURPLUS DETECTED'}
              </span>
            )}
            <button
              type="button"
              onClick={onRefresh}
              disabled={loading}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded text-xs font-mono bg-[#151a26] border border-[#2a3245] hover:border-[#eab308]/60 text-[#f4f1ea] cursor-pointer disabled:opacity-50"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
              Refresh RPC
            </button>
          </div>
        </div>

        <div className="grid grid-cols-2 lg:grid-cols-4 gap-4 mt-4">
          <div className="bg-[#090b10] border border-[#1e2433] rounded-md p-3.5">
            <div className="text-[11px] font-mono text-[#94a3b8] uppercase">SAC Vault Balance</div>
            <div className="text-xl font-mono font-semibold text-[#f4f1ea] mt-1">
              {snapshot ? `${fmtUnits(snapshot.sacBalance)} ${proof.tokenSymbol}` : '...'}
            </div>
            <div className="text-[11px] text-[#94a3b8] mt-1">On-chain token contract truth</div>
          </div>
          <div className="bg-[#090b10] border border-[#1e2433] rounded-md p-3.5">
            <div className="text-[11px] font-mono text-[#94a3b8] uppercase">Cleared Sub-Ledgers</div>
            <div className="text-xl font-mono font-semibold text-[#6ee7b7] mt-1">
              {snapshot ? `${fmtUnits(snapshot.subLedgers)} ${proof.tokenSymbol}` : '...'}
            </div>
            <div className="text-[11px] text-[#94a3b8] mt-1">
              Sub #101: {snapshot ? fmtUnits(snapshot.sub101Balance) : '...'} | Sub #202:{' '}
              {snapshot ? fmtUnits(snapshot.sub202Balance) : '...'}
            </div>
          </div>
          <div className="bg-[#090b10] border border-[#1e2433] rounded-md p-3.5">
            <div className="text-[11px] font-mono text-[#94a3b8] uppercase">Quarantined Escrow</div>
            <div className="text-xl font-mono font-semibold text-[#fef08a] mt-1">
              {snapshot ? `${fmtUnits(snapshot.quarantined)} ${proof.tokenSymbol}` : '...'}
            </div>
            <div className="text-[11px] text-[#94a3b8] mt-1">
              Tickets issued: {snapshot ? Math.max(0, snapshot.nextTicketId - 1) : '...'}
            </div>
          </div>
          <div className="bg-[#090b10] border border-[#1e2433] rounded-md p-3.5">
            <div className="text-[11px] font-mono text-[#94a3b8] uppercase">Unattributed Delta</div>
            <div className="text-xl font-mono font-semibold text-[#f4f1ea] mt-1">
              {snapshot ? `${fmtUnits(snapshot.unattributedDelta)} ${proof.tokenSymbol}` : '...'}
            </div>
            <div className="text-[11px] text-[#94a3b8] mt-1">
              Ledger #{snapshot?.latestLedger ?? '...'} (Protocol {snapshot?.protocolVersion ?? 30})
            </div>
          </div>
        </div>
      </div>

      {/* Live Testnet Interactive Sandbox Runner + Quarantine Ledger */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
        <section className="lg:col-span-5 bg-[#0f131c] border border-[#1e2433] rounded-lg p-5 space-y-4">
          <div>
            <p className="text-[11px] font-mono uppercase tracking-[0.16em] text-[#eab308]">
              Live Testnet Execution
            </p>
            <h3 className="text-base font-semibold text-[#f4f1ea] mt-0.5">
              Submit a real W-address settlement
            </h3>
            <p className="text-xs text-[#94a3b8] mt-1 leading-relaxed">
              Funds a fresh Testnet account via Friendbot right in your browser, sends live native XLM SAC tokens to the deployed ClearMux vault, and confirms on Stellar Testnet.
            </p>
          </div>

          <div className="space-y-2.5">
            <button
              type="button"
              disabled={runningMode !== null}
              onClick={() => executeLive('valid')}
              className="w-full flex items-center justify-between px-4 py-3 rounded-md bg-[#eab308] hover:bg-[#facc15] text-[#090b10] font-semibold text-sm transition cursor-pointer disabled:opacity-50"
            >
              <span className="inline-flex items-center gap-2">
                <Wallet className="w-4 h-4" />
                {runningMode === 'valid'
                  ? 'Funding and settling on Testnet...'
                  : 'Run valid W-address deposit (25 XLM -> Sub #101)'}
              </span>
              <span className="font-mono text-xs">CRC8 OK</span>
            </button>

            <button
              type="button"
              disabled={runningMode !== null}
              onClick={() => executeLive('quarantine_and_reclaim')}
              className="w-full flex items-center justify-between px-4 py-3 rounded-md bg-[#151a26] hover:bg-[#1c2333] border border-[#f43f5e]/45 text-[#f4f1ea] font-medium text-sm transition cursor-pointer disabled:opacity-50"
            >
              <span className="inline-flex items-center gap-2">
                <ShieldAlert className="w-4 h-4 text-[#f43f5e]" />
                {runningMode === 'quarantine_and_reclaim'
                  ? 'Quarantining and self-refunding...'
                  : 'Run mistyped W-address -> Quarantine -> Self-Refund'}
              </span>
              <span className="font-mono text-xs text-[#fda4af]">ATOMIC</span>
            </button>
          </div>

          {runError && (
            <div className="p-3 rounded bg-[#1a0f14] border border-[#f43f5e]/45 text-xs font-mono text-[#fecdd3]">
              {runError}
            </div>
          )}

          {runLog && (
            <div className="p-3.5 rounded bg-[#0b1613] border border-[#10b981]/40 space-y-2">
              <p className="text-xs font-medium text-[#6ee7b7]">{runLog.summary}</p>
              <div className="space-y-1">
                {runLog.txHashes.map((hash) => (
                  <a
                    key={hash}
                    href={`${proof.explorerBase}/tx/${hash}`}
                    target="_blank"
                    rel="noreferrer"
                    className="flex items-center justify-between text-[11px] font-mono text-[#fef08a] hover:underline"
                  >
                    <span className="truncate mr-2">{hash}</span>
                    <ArrowUpRight className="w-3.5 h-3.5 shrink-0" />
                  </a>
                ))}
              </div>
            </div>
          )}
        </section>

        <section className="lg:col-span-7 bg-[#0f131c] border border-[#1e2433] rounded-lg p-5 space-y-4">
          <div className="flex items-center justify-between">
            <div>
              <p className="text-[11px] font-mono uppercase tracking-[0.16em] text-[#94a3b8]">
                On-Chain Quarantine Ledger
              </p>
              <h3 className="text-base font-semibold text-[#f4f1ea] mt-0.5">
                Caught misrouted deposits and self-service recoveries
              </h3>
            </div>
            <span className="text-xs font-mono text-[#94a3b8]">
              {tickets.length} live ticket{tickets.length === 1 ? '' : 's'}
            </span>
          </div>

          {tickets.length === 0 ? (
            <div className="p-6 text-center bg-[#090b10] border border-[#1e2433] rounded text-xs font-mono text-[#94a3b8]">
              Loading live QuarantineTicket records from Testnet contract storage...
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs font-mono">
                <thead>
                  <tr className="border-b border-[#1e2433] text-[#94a3b8]">
                    <th className="py-2 pr-3">Ticket</th>
                    <th className="py-2 pr-3">Reason</th>
                    <th className="py-2 pr-3">Amount</th>
                    <th className="py-2 pr-3">Depositor</th>
                    <th className="py-2">Status</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#1e2433]">
                  {tickets.map((t) => (
                    <tr key={t.id} className="text-[#cbd5e1]">
                      <td className="py-2.5 pr-3 text-[#f4f1ea]">#{t.id}</td>
                      <td className="py-2.5 pr-3 text-[#fda4af]">{t.reason}</td>
                      <td className="py-2.5 pr-3 text-[#f4f1ea]">
                        {fmtUnits(t.amount)} {proof.tokenSymbol}
                      </td>
                      <td className="py-2.5 pr-3 truncate max-w-[140px]" title={t.depositor}>
                        {t.depositor.slice(0, 6)}...{t.depositor.slice(-6)}
                      </td>
                      <td className="py-2.5">
                        <span
                          className={`px-2 py-0.5 rounded text-[11px] border ${
                            t.resolved
                              ? 'bg-[#0b1613] text-[#6ee7b7] border-[#10b981]/35'
                              : 'bg-[#1a1609] text-[#fde047] border-[#eab308]/35'
                          }`}
                        >
                          {t.resolved ? 'Resolved' : 'Escrowed'}
                        </span>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
