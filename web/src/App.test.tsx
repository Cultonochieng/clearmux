import { describe, expect, it, vi } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { App } from './App';

vi.mock('./lib/testnetRpc', () => ({
  fetchLiveClearingState: vi.fn().mockResolvedValue({
    snapshot: {
      sacBalance: 3000_0000000n,
      subLedgers: 2950_0000000n,
      quarantined: 50_0000000n,
      unattributedDelta: 0n,
      invariantOk: true,
      nextTicketId: 3,
      sub101Balance: 2600_0000000n,
      sub202Balance: 350_0000000n,
      latestLedger: 123456,
      protocolVersion: 30,
    },
    tickets: [],
  }),
  fetchLiveTtlEntries: vi.fn().mockResolvedValue({
    latestLedger: 123456,
    entries: [],
  }),
  runLiveBrowserSettlement: vi.fn(),
  simulateDualCurveSweep: vi.fn(),
}));

describe('ClearMux Operator Console UI', () => {
  it('renders W-address codec and catches injected 1-bit routing typo', async () => {
    render(<App />);
    await waitFor(() => expect(screen.getByText(/Ledger #123,456/i)).toBeInTheDocument());
    expect(screen.getByText(/Muxed contract address generator/i)).toBeInTheDocument();
    expect(screen.getByText(/Clears directly to sub-ledger/i)).toBeInTheDocument();

    const typoBtn = screen.getByRole('button', { name: /Inject 1-bit routing typo/i });
    fireEvent.click(typoBtn);
    expect(screen.getByText(/Auto-routed to Quarantine Ledger/i)).toBeInTheDocument();
  });

  it('switches cleanly across Omnibus, Dual-Curve Treasury, and TTL Shield tabs', async () => {
    render(<App />);
    await waitFor(() => expect(screen.getByText(/Ledger #123,456/i)).toBeInTheDocument());
    fireEvent.click(screen.getByRole('button', { name: /Dual-Curve Treasury/i }));
    expect(screen.getByText(/Dual-curve Passkey \+ ML-DSA-65 treasury policy/i)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /TTL Shield & Proofs/i }));
    expect(screen.getByText(/Live contract ledger TTL headroom/i)).toBeInTheDocument();
  });
});
