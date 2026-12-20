import { useMemo, useState } from 'react';
import { AlertTriangle, CheckCircle2, Copy, Check, ShieldAlert, ShieldCheck, Shuffle } from 'lucide-react';
import {
  bytesToHex,
  CORRIDORS,
  decodeMuxRouteId,
  decodeWStrKey,
  encodeWStrKey,
  packMuxRouteId,
} from '../lib/muxId';

interface Props {
  omnibusContractId: string;
}

export function WAddressCodecTab({ omnibusContractId }: Props) {
  const [subAccount, setSubAccount] = useState<number>(101);
  const [corridor, setCorridor] = useState<number>(1);
  const [expiryEpoch, setExpiryEpoch] = useState<number>(0);
  const [injectTypo, setInjectTypo] = useState<boolean>(false);
  const [customInput, setCustomInput] = useState<string>('');
  const [copied, setCopied] = useState<boolean>(false);

  const generated = useMemo(() => {
    try {
      const cleanId = packMuxRouteId(subAccount, corridor, expiryEpoch);
      const effectiveId = injectTypo ? cleanId ^ 0x0001_0000n : cleanId;
      const wAddress = encodeWStrKey(omnibusContractId, effectiveId);
      const decoded = decodeWStrKey(wAddress);
      return { cleanId, effectiveId, wAddress, decoded, error: null as string | null };
    } catch (err) {
      return {
        cleanId: 0n,
        effectiveId: 0n,
        wAddress: '',
        decoded: null,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }, [omnibusContractId, subAccount, corridor, expiryEpoch, injectTypo]);

  const inspectorResult = useMemo(() => {
    const target = customInput.trim() || generated.wAddress;
    if (!target) return { decoded: null, error: 'Enter a 69-character CAP-0084 W-address.' };
    try {
      return { decoded: decodeWStrKey(target), error: null as string | null };
    } catch (err) {
      return { decoded: null, error: err instanceof Error ? err.message : String(err) };
    }
  }, [customInput, generated.wAddress]);

  const handleCopy = () => {
    if (!generated.wAddress) return;
    navigator.clipboard?.writeText(generated.wAddress).catch(() => {});
    setCopied(true);
    setTimeout(() => setCopied(false), 1600);
  };

  const cleanRoute = useMemo(() => decodeMuxRouteId(generated.cleanId), [generated.cleanId]);

  return (
    <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
      {/* Left: Encoder & Bitfield Constructor */}
      <section className="lg:col-span-7 bg-[#0f131c] border border-[#1e2433] rounded-lg p-5 space-y-5">
        <div className="flex items-start justify-between gap-4 border-b border-[#1e2433] pb-4">
          <div>
            <p className="text-[11px] font-mono uppercase tracking-[0.16em] text-[#eab308]">
              Protocol 30 / CAP-0084 StrKey (0xb0)
            </p>
            <h2 className="text-lg font-semibold text-[#f4f1ea] mt-1">
              Muxed contract address generator
            </h2>
            <p className="text-sm text-[#94a3b8] mt-1">
              Packs a 16-bit sub-account, 8-bit corridor, 32-bit quote expiry, and 8-bit CRC-8/ATM checksum inside one 64-bit W-address ID.
            </p>
          </div>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-3 gap-4 items-end">
          <label className="flex flex-col justify-between">
            <span className="text-xs font-mono text-[#94a3b8] uppercase tracking-wider">
              Sub-account ID (1..65535)
            </span>
            <input
              type="number"
              min={1}
              max={65535}
              value={subAccount}
              onChange={(e) => setSubAccount(Math.max(1, Math.min(65535, Number(e.target.value) || 1)))}
              className="mt-1.5 w-full bg-[#090b10] border border-[#252b3b] focus:border-[#eab308] rounded px-3 py-2 text-sm font-mono text-[#f4f1ea] outline-none"
            />
          </label>

          <label className="flex flex-col justify-between">
            <span className="text-xs font-mono text-[#94a3b8] uppercase tracking-wider">
              Settlement corridor
            </span>
            <select
              value={corridor}
              onChange={(e) => setCorridor(Number(e.target.value))}
              className="mt-1.5 w-full bg-[#090b10] border border-[#252b3b] focus:border-[#eab308] rounded px-3 py-2 text-sm font-mono text-[#f4f1ea] outline-none"
            >
              {CORRIDORS.map((c) => (
                <option key={c.code} value={c.code}>
                  {c.code}: {c.label}
                </option>
              ))}
            </select>
          </label>

          <label className="flex flex-col justify-between">
            <span className="text-xs font-mono text-[#94a3b8] uppercase tracking-wider">
              Expiry epoch (0 = evergreen)
            </span>
            <input
              type="number"
              min={0}
              max={4294967295}
              value={expiryEpoch}
              onChange={(e) => setExpiryEpoch(Math.max(0, Number(e.target.value) || 0))}
              className="mt-1.5 w-full bg-[#090b10] border border-[#252b3b] focus:border-[#eab308] rounded px-3 py-2 text-sm font-mono text-[#f4f1ea] outline-none"
            />
          </label>
        </div>

        {/* Typo / Fault Injection Toggle */}
        <div className="flex flex-wrap items-center justify-between gap-3 bg-[#090b10] border border-[#1e2433] rounded-md px-4 py-3">
          <div className="flex items-center gap-2.5">
            <Shuffle className="w-4 h-4 text-[#eab308]" />
            <div>
              <p className="text-sm font-medium text-[#f4f1ea]">Routing bit-flip simulation</p>
              <p className="text-xs text-[#94a3b8]">
                Flip 1 bit in the 64-bit ID (valid StrKey CRC16, invalid routing CRC8) to trigger on-chain Quarantine.
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={() => {
              setInjectTypo((prev) => !prev);
              setCustomInput('');
            }}
            className={`px-3.5 py-1.5 rounded text-xs font-mono font-medium border transition cursor-pointer ${
              injectTypo
                ? 'bg-[#f43f5e]/15 text-[#fda4af] border-[#f43f5e]/50'
                : 'bg-[#151a26] text-[#cbd5e1] border-[#2a3245] hover:border-[#eab308]/60'
            }`}
          >
            {injectTypo ? 'Typo injected (CRC8 broken)' : 'Inject 1-bit routing typo'}
          </button>
        </div>

        {/* Generated W-address box */}
        <div className="space-y-2">
          <div className="flex items-center justify-between">
            <span className="text-xs font-mono uppercase tracking-wider text-[#94a3b8]">
              Encoded 69-char CAP-0084 W-address
            </span>
            <button
              type="button"
              onClick={handleCopy}
              className="inline-flex items-center gap-1.5 text-xs font-mono text-[#eab308] hover:text-[#fde047] cursor-pointer"
            >
              {copied ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
              {copied ? 'Copied' : 'Copy W-address'}
            </button>
          </div>
          <div
            className={`p-3.5 rounded-md border font-mono text-xs break-all leading-relaxed ${
              injectTypo
                ? 'bg-[#1a0f14] border-[#f43f5e]/45 text-[#fecdd3]'
                : 'bg-[#090b10] border-[#eab308]/35 text-[#fef08a]'
            }`}
          >
            {generated.wAddress || generated.error}
          </div>
        </div>

        {/* 64-bit Bitfield Breakdown */}
        <div className="space-y-2">
          <span className="text-xs font-mono uppercase tracking-wider text-[#94a3b8]">
            64-bit packed routing ID layout (big-endian)
          </span>
          <div className="grid grid-cols-4 gap-2 text-center font-mono">
            <div className="bg-[#090b10] border border-[#1e2433] rounded p-2.5">
              <div className="text-[10px] text-[#94a3b8]">BITS 63..48</div>
              <div className="text-sm text-[#f4f1ea] mt-0.5">
                0x{subAccount.toString(16).padStart(4, '0')}
              </div>
              <div className="text-[10px] text-[#eab308] mt-0.5">Sub #{subAccount}</div>
            </div>
            <div className="bg-[#090b10] border border-[#1e2433] rounded p-2.5">
              <div className="text-[10px] text-[#94a3b8]">BITS 47..40</div>
              <div className="text-sm text-[#f4f1ea] mt-0.5">
                0x{corridor.toString(16).padStart(2, '0')}
              </div>
              <div className="text-[10px] text-[#eab308] mt-0.5">{cleanRoute.corridorLabel}</div>
            </div>
            <div className="bg-[#090b10] border border-[#1e2433] rounded p-2.5">
              <div className="text-[10px] text-[#94a3b8]">BITS 39..8</div>
              <div className="text-sm text-[#f4f1ea] mt-0.5">
                0x{expiryEpoch.toString(16).padStart(8, '0')}
              </div>
              <div className="text-[10px] text-[#94a3b8] mt-0.5">
                {expiryEpoch === 0 ? 'Evergreen' : 'Timed Window'}
              </div>
            </div>
            <div
              className={`border rounded p-2.5 ${
                injectTypo
                  ? 'bg-[#1a0f14] border-[#f43f5e]/50'
                  : 'bg-[#0b1613] border-[#10b981]/40'
              }`}
            >
              <div className="text-[10px] text-[#94a3b8]">BITS 7..0</div>
              <div className="text-sm text-[#f4f1ea] mt-0.5">
                0x{(generated.decoded?.route.providedCrc8 ?? 0).toString(16).padStart(2, '0')}
              </div>
              <div
                className={`text-[10px] mt-0.5 ${
                  injectTypo ? 'text-[#fda4af]' : 'text-[#6ee7b7]'
                }`}
              >
                {injectTypo
                  ? `Exp 0x${(generated.decoded?.route.expectedCrc8 ?? 0).toString(16).padStart(2, '0')}`
                  : 'CRC-8/ATM OK'}
              </div>
            </div>
          </div>
        </div>
      </section>

      {/* Right: Decoder & On-Chain Verdict Preview */}
      <section className="lg:col-span-5 bg-[#0f131c] border border-[#1e2433] rounded-lg p-5 space-y-4">
        <div className="border-b border-[#1e2433] pb-4">
          <p className="text-[11px] font-mono uppercase tracking-[0.16em] text-[#94a3b8]">
            Deterministic XDR / StrKey Decoder
          </p>
          <h2 className="text-lg font-semibold text-[#f4f1ea] mt-1">
            Verify any W-address payload
          </h2>
        </div>

        <label className="block">
          <span className="text-xs font-mono text-[#94a3b8] uppercase tracking-wider">
            Paste custom W-address (or leave blank to inspect generated)
          </span>
          <textarea
            rows={2}
            value={customInput}
            onChange={(e) => setCustomInput(e.target.value)}
            placeholder={generated.wAddress}
            className="mt-1.5 w-full bg-[#090b10] border border-[#252b3b] focus:border-[#eab308] rounded px-3 py-2 text-xs font-mono text-[#f4f1ea] outline-none resize-none"
          />
        </label>

        {inspectorResult.error ? (
          <div className="p-3.5 rounded-md bg-[#1a0f14] border border-[#f43f5e]/45 flex items-start gap-2.5">
            <AlertTriangle className="w-4 h-4 text-[#f43f5e] shrink-0 mt-0.5" />
            <div className="text-xs font-mono text-[#fecdd3]">{inspectorResult.error}</div>
          </div>
        ) : inspectorResult.decoded ? (
          <div className="space-y-3">
            <div
              className={`p-3.5 rounded-md border flex items-start gap-3 ${
                inspectorResult.decoded.route.crc8Valid
                  ? 'bg-[#0b1613] border-[#10b981]/40'
                  : 'bg-[#1a0f14] border-[#f43f5e]/45'
              }`}
            >
              {inspectorResult.decoded.route.crc8Valid ? (
                <ShieldCheck className="w-5 h-5 text-[#10b981] shrink-0 mt-0.5" />
              ) : (
                <ShieldAlert className="w-5 h-5 text-[#f43f5e] shrink-0 mt-0.5" />
              )}
              <div>
                <p className="text-sm font-semibold text-[#f4f1ea]">
                  {inspectorResult.decoded.route.crc8Valid
                    ? 'On-chain verdict: Clears directly to sub-ledger'
                    : 'On-chain verdict: Auto-routed to Quarantine Ledger'}
                </p>
                <p className="text-xs text-[#cbd5e1] mt-0.5">
                  {inspectorResult.decoded.route.crc8Valid
                    ? `Credits Sub-Account #${inspectorResult.decoded.route.subAccountId} (${inspectorResult.decoded.route.corridorLabel}) and bumps Persistent TTL.`
                    : `StrKey CRC16 passed (${inspectorResult.decoded.crc16Hex}), but routing CRC8 failed. Depositor receives a self-refundable QuarantineTicket instead of stranded funds.`}
                </p>
              </div>
            </div>

            <dl className="bg-[#090b10] border border-[#1e2433] rounded-md divide-y divide-[#1e2433] text-xs font-mono">
              <div className="px-3.5 py-2.5 flex justify-between gap-3">
                <dt className="text-[#94a3b8]">Version byte</dt>
                <dd className="text-[#f4f1ea]">0xb0 (22 &lt;&lt; 3, CAP-0084)</dd>
              </div>
              <div className="px-3.5 py-2.5 flex justify-between gap-3">
                <dt className="text-[#94a3b8]">Base contract (C...)</dt>
                <dd className="text-[#f4f1ea] truncate max-w-[240px]" title={inspectorResult.decoded.baseContract}>
                  {inspectorResult.decoded.baseContract}
                </dd>
              </div>
              <div className="px-3.5 py-2.5 flex justify-between gap-3">
                <dt className="text-[#94a3b8]">Contract 32B hex</dt>
                <dd className="text-[#cbd5e1] truncate max-w-[240px]">
                  {bytesToHex(inspectorResult.decoded.contractBytes)}
                </dd>
              </div>
              <div className="px-3.5 py-2.5 flex justify-between gap-3">
                <dt className="text-[#94a3b8]">64-bit muxed ID</dt>
                <dd className="text-[#fef08a]">{inspectorResult.decoded.route.hex}</dd>
              </div>
              <div className="px-3.5 py-2.5 flex justify-between gap-3">
                <dt className="text-[#94a3b8]">StrKey CRC16-XMODEM</dt>
                <dd className="text-[#6ee7b7] inline-flex items-center gap-1">
                  <CheckCircle2 className="w-3.5 h-3.5" /> {inspectorResult.decoded.crc16Hex}
                </dd>
              </div>
            </dl>
          </div>
        ) : null}
      </section>
    </div>
  );
}
