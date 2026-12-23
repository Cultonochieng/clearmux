import { describe, expect, it } from 'vitest';
import { generateDualSigner, signTreasuryPayload } from './pqAuth';

describe('visitor treasury signing material', () => {
  it('generates fresh valid P-256 and ML-DSA-65 keys for browser signing', () => {
    const first = generateDualSigner();
    const second = generateDualSigner();

    expect(first.p256SecretKey).toHaveLength(32);
    expect(first.p256PublicKey).toHaveLength(65);
    expect(first.pqSecretKey).toHaveLength(4032);
    expect(first.pqPublicKey).toHaveLength(1952);
    expect(first.p256SecretKey).not.toEqual(second.p256SecretKey);
    expect(first.pqSecretKey).not.toEqual(second.pqSecretKey);

    const bundle = signTreasuryPayload(new Uint8Array(32).fill(7), first, true);
    expect(bundle.p256VerifiedLocally).toBe(true);
    expect(bundle.pqVerifiedLocally).toBe(true);
    expect(bundle.p256Sig).toHaveLength(64);
    expect(bundle.mlDsa65Sig).toHaveLength(3309);
  });
});