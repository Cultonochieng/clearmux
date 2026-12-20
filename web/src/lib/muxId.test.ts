import { describe, expect, it } from 'vitest';
import {
  decodeCStrKey,
  decodeMuxRouteId,
  decodeWStrKey,
  encodeCStrKey,
  encodeWStrKey,
  packMuxRouteId,
} from './muxId';
import {
  deriveDualSignerFromSeeds,
  ML_DSA_65_PK_BYTES,
  ML_DSA_65_SIG_BYTES,
  signTreasuryPayload,
} from './pqAuth';

describe('ClearMux CAP-0084 W-address and CRC8 codec', () => {
  it('round-trips C... and W... StrKeys with exact 69-char format and catches every bit flip', () => {
    const rawContract = new Uint8Array(32);
    for (let i = 0; i < 32; i++) {
      rawContract[i] = (i * 7 + 3) & 0xff;
    }
    const cAddr = encodeCStrKey(rawContract);
    expect(cAddr.startsWith('C')).toBe(true);
    expect(cAddr.length).toBe(56);
    expect(decodeCStrKey(cAddr)).toEqual(rawContract);

    const routeId = packMuxRouteId(101, 1, 1800000000);
    const decodedRoute = decodeMuxRouteId(routeId);
    expect(decodedRoute.crc8Valid).toBe(true);
    expect(decodedRoute.subAccountId).toBe(101);
    expect(decodedRoute.corridor).toBe(1);
    expect(decodedRoute.expiryEpochSec).toBe(1800000000);

    const wAddr = encodeWStrKey(cAddr, routeId);
    expect(wAddr.startsWith('W')).toBe(true);
    expect(wAddr.length).toBe(69);

    const parsed = decodeWStrKey(wAddr);
    expect(parsed.baseContract).toBe(cAddr);
    expect(parsed.rawMuxedId).toBe(routeId);
    expect(parsed.route.crc8Valid).toBe(true);

    // Every single bit flip in the 64-bit routing ID must fail CRC8 validation.
    for (let bit = 0; bit < 64; bit++) {
      const tampered = routeId ^ (1n << BigInt(bit));
      expect(decodeMuxRouteId(tampered).crc8Valid).toBe(false);
    }

    // Corrupting a character in W... must fail CRC16 StrKey validation.
    const badW = wAddr.slice(0, 12) + (wAddr[12] === 'A' ? 'B' : 'A') + wAddr.slice(13);
    expect(() => decodeWStrKey(badW)).toThrow(/CRC16/i);
  });

  it('signs WebAuthn P-256 and FIPS-204 ML-DSA-65 payloads with exact key and signature lengths', () => {
    const p256Seed = '11'.repeat(32);
    const pqSeed = '22'.repeat(32);
    const keys = deriveDualSignerFromSeeds(p256Seed, pqSeed);
    expect(keys.p256PublicKey.length).toBe(65);
    expect(keys.p256PublicKey[0]).toBe(0x04);
    expect(keys.pqPublicKey.length).toBe(ML_DSA_65_PK_BYTES);

    const payload = new Uint8Array(32).fill(0x42);
    const bundle = signTreasuryPayload(payload, keys, true);
    expect(bundle.p256Sig.length).toBe(64);
    expect(bundle.p256VerifiedLocally).toBe(true);
    expect(bundle.mlDsa65Sig?.length).toBe(ML_DSA_65_SIG_BYTES);
    expect(bundle.pqVerifiedLocally).toBe(true);
  });
});
