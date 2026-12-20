import { ArrowUpRight, Clock, Database, RefreshCw, ShieldCheck } from 'lucide-react';
import type { LiveTtlEntry, TestnetProofBundle } from '../types';

interface Props {
  proof: TestnetProofBundle;
  ttlEntries: LiveTtlEntry[];
  latestLedger: number | null;
  loading: boolean;
  onRefresh: () => void;
}

export function TtlShieldTab({ proof, ttlEntries, latestLedger, loading, onRefresh }: Props) {
  return (
    <div className="space-y-5">
      {/* Live State-Archival TTL Headroom */}
      <section className="bg-[#0f131c] border border-[#1e2433] rounded-lg p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#1e2433] pb-4">
          <div>
            <p className="text-[11px] font-mono uppercase tracking-[0.16em] text-[#eab308]">
              Soroban State-Archival Pre-Flight
            </p>
            <h2 className="text-lg font-semibold text-[#f4f1ea] mt-0.5">
              Live contract ledger TTL headroom
            </h2>
            <p className="text-sm text-[#94a3b8] mt-0.5">
              Separates ephemeral nonces and daily velocity windows into Temporary storage while auto-bumping Persistent sub-ledgers on every touch.
            </p>
          </div>
          <div className="flex items-center gap-3">
            {latestLedger !== null && (
              <span className="text-xs font-mono text-[#94a3b8]">
                Ledger #{latestLedger.toLocaleString('en-US')}
              </span>
            )}
            <button
              type="button"
              onClick={onRefresh}
              disabled={loading}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded text-xs font-mono bg-[#151a26] border border-[#2a3245] hover:border-[#eab308]/60 text-[#f4f1ea] cursor-pointer disabled:opacity-50"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
              Query getLedgerEntries
            </button>
          </div>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          {ttlEntries.length === 0 ? (
            <div className="md:col-span-2 p-6 text-center bg-[#090b10] border border-[#1e2433] rounded text-xs font-mono text-[#94a3b8]">
              Querying live Soroban Testnet ledger entries...
            </div>
          ) : (
            ttlEntries.map((entry) => {
              const pct = Math.min(100, Math.max(4, Math.round((entry.remainingLedgers / 518_400) * 100)));
              return (
                <div
                  key={`${entry.label}-${entry.contractId}`}
                  className="bg-[#090b10] border border-[#1e2433] rounded-md p-4 space-y-3"
                >
                  <div className="flex items-start justify-between gap-3">
                    <div>
                      <div className="flex items-center gap-2">
                        <Database className="w-3.5 h-3.5 text-[#eab308]" />
                        <span className="text-sm font-semibold text-[#f4f1ea]">{entry.label}</span>
                        <span className="text-[10px] font-mono px-2 py-0.5 rounded bg-[#151a26] text-[#cbd5e1] border border-[#252b3b]">
                          {entry.durability}
                        </span>
                      </div>
                      <p className="text-[11px] font-mono text-[#94a3b8] mt-1 truncate max-w-[340px]">
                        {entry.contractId}
                      </p>
                    </div>
                    <span
                      className={`text-[11px] font-mono px-2 py-0.5 rounded border ${
                        entry.status === 'HEALTHY'
                          ? 'bg-[#0b1613] text-[#6ee7b7] border-[#10b981]/35'
                          : entry.status === 'BUMP_RECOMMENDED'
                            ? 'bg-[#1a1609] text-[#fde047] border-[#eab308]/40'
                            : 'bg-[#1a0f14] text-[#fda4af] border-[#f43f5e]/45'
                      }`}
                    >
                      {entry.status}
                    </span>
                  </div>

                  <div className="w-full bg-[#151a26] h-1.5 rounded-full overflow-hidden">
                    <div
                      className={`h-full rounded-full ${
                        entry.status === 'HEALTHY' ? 'bg-[#10b981]' : 'bg-[#eab308]'
                      }`}
                      style={{ width: `${pct}%` }}
                    />
                  </div>

                  <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] font-mono text-[#94a3b8]">
                    <span className="inline-flex items-center gap-1 text-[#cbd5e1]">
                      <Clock className="w-3 h-3" />
                      {entry.remainingLedgers.toLocaleString('en-US')} ledgers (~
                      {entry.estimatedHours.toFixed(1)}h)
                    </span>
                    <span>liveUntil #{entry.liveUntilLedger.toLocaleString('en-US')}</span>
                  </div>
                </div>
              );
            })
          )}
        </div>
      </section>

      {/* Verifiable On-Chain Testnet Proof Ledger */}
      <section className="bg-[#0f131c] border border-[#1e2433] rounded-lg p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#1e2433] pb-4">
          <div>
            <p className="text-[11px] font-mono uppercase tracking-[0.16em] text-[#6ee7b7]">
              Verifiable Testnet Deployment
            </p>
            <h2 className="text-lg font-semibold text-[#f4f1ea] mt-0.5">
              Protocol {proof.protocolVersion} contracts and signed proof transactions
            </h2>
          </div>
          <span className="inline-flex items-center gap-1.5 text-xs font-mono text-[#6ee7b7]">
            <ShieldCheck className="w-4 h-4" />
            {proof.transactions.length} confirmed on Stellar Testnet
          </span>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 gap-3 text-xs font-mono">
          <a
            href={`${proof.explorerBase}/contract/${proof.omnibusContractId}`}
            target="_blank"
            rel="noreferrer"
            className="bg-[#090b10] border border-[#1e2433] hover:border-[#eab308]/50 rounded-md p-3.5 block transition"
          >
            <div className="flex items-center justify-between text-[#94a3b8]">
              <span>clearmux_omnibus (CAP-0084 Vault)</span>
              <ArrowUpRight className="w-3.5 h-3.5 text-[#eab308]" />
            </div>
            <div className="text-[#f4f1ea] mt-1 truncate">{proof.omnibusContractId}</div>
            <div className="text-[11px] text-[#94a3b8] mt-1 truncate">
              wasm sha256: {proof.omnibusWasmSha256}
            </div>
          </a>

          <a
            href={`${proof.explorerBase}/contract/${proof.treasuryContractId}`}
            target="_blank"
            rel="noreferrer"
            className="bg-[#090b10] border border-[#1e2433] hover:border-[#eab308]/50 rounded-md p-3.5 block transition"
          >
            <div className="flex items-center justify-between text-[#94a3b8]">
              <span>clearmux_treasury (WebAuthn + ML-DSA-65)</span>
              <ArrowUpRight className="w-3.5 h-3.5 text-[#eab308]" />
            </div>
            <div className="text-[#f4f1ea] mt-1 truncate">{proof.treasuryContractId}</div>
            <div className="text-[11px] text-[#94a3b8] mt-1 truncate">
              wasm sha256: {proof.treasuryWasmSha256}
            </div>
          </a>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs font-mono">
            <thead>
              <tr className="border-b border-[#1e2433] text-[#94a3b8]">
                <th className="py-2 pr-3">Flow</th>
                <th className="py-2 pr-3">Auth / Primitive</th>
                <th className="py-2 pr-3">Ledger</th>
                <th className="py-2 pr-3">Outcome</th>
                <th className="py-2">Explorer</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#1e2433]">
              {proof.transactions.map((tx) => (
                <tr key={tx.txHash} className="text-[#cbd5e1]">
                  <td className="py-2.5 pr-3 text-[#f4f1ea] font-medium">{tx.label}</td>
                  <td className="py-2.5 pr-3 text-[#fef08a]">{tx.curve}</td>
                  <td className="py-2.5 pr-3">#{tx.ledger.toLocaleString('en-US')}</td>
                  <td className="py-2.5 pr-3 font-sans text-[#cbd5e1]">{tx.summary}</td>
                  <td className="py-2.5">
                    <a
                      href={`${proof.explorerBase}/tx/${tx.txHash}`}
                      target="_blank"
                      rel="noreferrer"
                      className="inline-flex items-center gap-1 text-[#eab308] hover:underline"
                    >
                      {tx.txHash.slice(0, 8)}...
                      <ArrowUpRight className="w-3.5 h-3.5" />
                    </a>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}
