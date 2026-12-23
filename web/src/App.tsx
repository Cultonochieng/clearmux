import { useCallback, useEffect, useState } from 'react';
import { ArrowUpRight, Binary, Database, KeyRound, Layers } from 'lucide-react';
import rawProof from './data/testnetProof.json';
import { WAddressCodecTab } from './components/WAddressCodecTab';
import { OmnibusDeskTab } from './components/OmnibusDeskTab';
import { TreasurySignerTab } from './components/TreasurySignerTab';
import { TtlShieldTab } from './components/TtlShieldTab';
import { createVisitorTreasurySandbox } from './lib/sandbox';
import {
  fetchLiveClearingState,
  fetchLiveTtlEntries,
  runLiveBrowserSettlement,
  simulateDualCurveSweep,
} from './lib/testnetRpc';
import type {
  LiveAccountingSnapshot,
  LiveQuarantineTicket,
  LiveTtlEntry,
  TestnetProofBundle,
  VisitorTreasurySandbox,
} from './types';

type TabKey = 'codec' | 'omnibus' | 'treasury' | 'ttl';

const proof = rawProof as unknown as TestnetProofBundle;

const TABS: { id: TabKey; label: string; badge: string; icon: typeof Binary }[] = [
  { id: 'codec', label: 'W-Address Codec', badge: 'CAP-0084', icon: Binary },
  { id: 'omnibus', label: 'Omnibus & Quarantine', badge: 'Live RPC', icon: Layers },
  { id: 'treasury', label: 'Dual-Curve Treasury', badge: 'CAP-0087', icon: KeyRound },
  { id: 'ttl', label: 'TTL Shield & Proofs', badge: 'Archival', icon: Database },
];

export function App() {
  const [activeTab, setActiveTab] = useState<TabKey>('codec');
  const [snapshot, setSnapshot] = useState<LiveAccountingSnapshot | null>(null);
  const [tickets, setTickets] = useState<LiveQuarantineTicket[]>([]);
  const [ttlEntries, setTtlEntries] = useState<LiveTtlEntry[]>([]);
  const [latestLedger, setLatestLedger] = useState<number | null>(null);
  const [loadingRpc, setLoadingRpc] = useState<boolean>(false);
  const [rpcError, setRpcError] = useState<string | null>(null);

  const refreshClearing = useCallback(async () => {
    setLoadingRpc(true);
    setRpcError(null);
    try {
      const state = await fetchLiveClearingState(proof);
      setSnapshot(state.snapshot);
      setTickets(state.tickets);
      setLatestLedger(state.snapshot.latestLedger);
    } catch (err) {
      setRpcError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoadingRpc(false);
    }
  }, []);

  const refreshTtl = useCallback(async () => {
    setLoadingRpc(true);
    setRpcError(null);
    try {
      const res = await fetchLiveTtlEntries(proof);
      setTtlEntries(res.entries);
      setLatestLedger(res.latestLedger);
    } catch (err) {
      setRpcError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoadingRpc(false);
    }
  }, []);

  useEffect(() => {
    void refreshClearing();
    void refreshTtl();
  }, [refreshClearing, refreshTtl]);

  return (
    <div className="min-h-screen flex flex-col">
      {/* Top Institutional Status Bar */}
      <header className="border-b border-[#1e2433] bg-[#090b10]/90 backdrop-blur sticky top-0 z-20">
        <div className="max-w-7xl mx-auto px-5 py-4 flex flex-wrap items-center justify-between gap-4">
          <div className="flex items-center gap-3.5">
            <div className="w-8 h-8 rounded bg-[#eab308]/15 border border-[#eab308]/45 flex items-center justify-center font-mono text-sm font-bold text-[#eab308]">
              W
            </div>
            <div>
              <div className="flex items-center gap-2.5">
                <h1 className="text-base font-bold tracking-tight text-[#f4f1ea]">ClearMux</h1>
                <span className="text-[11px] font-mono px-2 py-0.5 rounded bg-[#0f131c] border border-[#252b3b] text-[#eab308]">
                  Protocol {snapshot?.protocolVersion ?? proof.protocolVersion} Testnet
                </span>
              </div>
              <p className="text-xs text-[#94a3b8]">
                CAP-0084 W-Address omnibus settlement, quarantine recovery, and WebAuthn + ML-DSA-65 treasury
              </p>
            </div>
          </div>

          <div className="flex items-center gap-3 text-xs font-mono">
            <span className="hidden sm:inline-flex items-center gap-2 px-3 py-1.5 rounded bg-[#0f131c] border border-[#1e2433] text-[#cbd5e1]">
              <span className="w-2 h-2 rounded-full bg-[#10b981]" />
              Ledger #{(latestLedger ?? proof.transactions[0]?.ledger ?? 0).toLocaleString('en-US')}
            </span>
            <a
              href={`${proof.explorerBase}/contract/${proof.omnibusContractId}`}
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-1 px-3 py-1.5 rounded bg-[#0f131c] border border-[#252b3b] hover:border-[#eab308]/60 text-[#f4f1ea] transition"
            >
              Vault on Explorer
              <ArrowUpRight className="w-3.5 h-3.5 text-[#eab308]" />
            </a>
          </div>
        </div>

        {/* Navigation Tabs */}
        <div className="max-w-7xl mx-auto px-5">
          <nav className="flex items-center gap-1 overflow-x-auto" aria-label="ClearMux sections">
            {TABS.map((tab) => {
              const Icon = tab.icon;
              const active = activeTab === tab.id;
              return (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => setActiveTab(tab.id)}
                  className={`flex items-center gap-2 px-4 py-3 text-xs sm:text-sm font-medium border-b-2 whitespace-nowrap transition cursor-pointer ${
                    active
                      ? 'border-[#eab308] text-[#f4f1ea]'
                      : 'border-transparent text-[#94a3b8] hover:text-[#cbd5e1]'
                  }`}
                >
                  <Icon className={`w-4 h-4 ${active ? 'text-[#eab308]' : 'text-[#64748b]'}`} />
                  <span>{tab.label}</span>
                  <span
                    className={`text-[10px] font-mono px-1.5 py-0.5 rounded ${
                      active
                        ? 'bg-[#eab308]/15 text-[#fef08a]'
                        : 'bg-[#0f131c] text-[#64748b]'
                    }`}
                  >
                    {tab.badge}
                  </span>
                </button>
              );
            })}
          </nav>
        </div>
      </header>

      {/* Main Content Workspace */}
      <main className="max-w-7xl w-full mx-auto px-5 py-6 flex-1 space-y-4">
        {rpcError && (
          <div className="px-4 py-2.5 rounded bg-[#1a0f14] border border-[#f43f5e]/40 text-xs font-mono text-[#fecdd3]">
            RPC notice: {rpcError}
          </div>
        )}

        {activeTab === 'codec' && <WAddressCodecTab omnibusContractId={proof.omnibusContractId} />}
        {activeTab === 'omnibus' && (
          <OmnibusDeskTab
            proof={proof}
            snapshot={snapshot}
            tickets={tickets}
            loading={loadingRpc}
            onRefresh={() => void refreshClearing()}
            onRunSandboxFlow={async (mode) => {
              const out = await runLiveBrowserSettlement(proof, mode);
              await refreshClearing();
              return out;
            }}
          />
        )}
        {activeTab === 'treasury' && (
          <TreasurySignerTab
            proof={proof}
            onCreateSandbox={(onProgress) => createVisitorTreasurySandbox(proof, onProgress)}
            onSimulateSweep={(sandbox: VisitorTreasurySandbox, amountUnits, includePq, useBadRecipient) =>
              simulateDualCurveSweep(proof, sandbox, amountUnits, includePq, useBadRecipient)
            }
          />
        )}
        {activeTab === 'ttl' && (
          <TtlShieldTab
            proof={proof}
            ttlEntries={ttlEntries}
            latestLedger={latestLedger}
            loading={loadingRpc}
            onRefresh={() => void refreshTtl()}
          />
        )}
      </main>

      {/* Minimal Technical Footer */}
      <footer className="border-t border-[#1e2433] py-4 px-5 text-xs font-mono text-[#64748b]">
        <div className="max-w-7xl mx-auto flex flex-wrap items-center justify-between gap-2">
          <span>ClearMux | Pure Soroban Rust (soroban-sdk v30) + CAP-0084 + CAP-0087</span>
          <span>RPC: {proof.rpcUrl}</span>
        </div>
      </footer>
    </div>
  );
}
