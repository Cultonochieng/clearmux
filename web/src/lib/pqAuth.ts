import { p256 } from '@noble/curves/p256';
import { sha256 } from '@noble/hashes/sha256';
import { ml_dsa65 } from '@noble/post-quantum/ml-dsa.js';

export const PQ_CONTEXT_LABEL = 'CLEARMUX-PQ-V1';
export const PQ_CONTEXT_BYTES = new TextEncoder().encode(PQ_CONTEXT_LABEL);
export const ML_DSA_65_PK_BYTES = 1952;
export const ML_DSA_65_SIG_BYTES = 3309;

export interface DualSignerMaterial {
  p256SecretKey: Uint8Array;
  p256PublicKey: Uint8Array; // 65-byte uncompressed SEC1 (0x04 || X || Y)
  pqSecretKey: Uint8Array; // 4032 bytes
  pqPublicKey: Uint8Array; // 1952 bytes
}

export interface WebAuthnDualBundle {
  authenticatorData: Uint8Array;
  clientDataJson: Uint8Array;
  p256Sig: Uint8Array; // 64-byte low-S compact R||S
  mlDsa65Sig: Uint8Array | null; // 3309 bytes when co-signed
  challengeB64Url: string;
  p256VerifiedLocally: boolean;
  pqVerifiedLocally: boolean | null;
}

export function base64UrlEncode(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function hexToBytes(hex: string): Uint8Array {
  const clean = hex.replace(/^0x/, '').trim();
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

export function generateDualSigner(): DualSignerMaterial {
  let p256SecretKey: Uint8Array | undefined;
  let p256PublicKey: Uint8Array | undefined;
  for (let attempt = 0; attempt < 8; attempt++) {
    const candidate = globalThis.crypto.getRandomValues(new Uint8Array(32));
    try {
      p256PublicKey = p256.getPublicKey(candidate, false);
      p256SecretKey = candidate;
      break;
    } catch {
      // Retry the negligible chance that random bytes are not a valid scalar.
    }
  }
  if (!p256SecretKey || !p256PublicKey) {
    throw new Error('Unable to generate a P-256 signing key');
  }

  const pqSeed = globalThis.crypto.getRandomValues(new Uint8Array(32));
  const pqKeys = ml_dsa65.keygen(pqSeed);
  pqSeed.fill(0);

  return {
    p256SecretKey,
    p256PublicKey,
    pqSecretKey: pqKeys.secretKey,
    pqPublicKey: pqKeys.publicKey,
  };
}

export function signTreasuryPayload(
  payload32: Uint8Array,
  keys: DualSignerMaterial,
  includePostQuantum: boolean,
  origin = 'https://cultonochieng.github.io',
): WebAuthnDualBundle {
  if (payload32.length !== 32) {
    throw new Error('Soroban authorization signature_payload must be 32 bytes');
  }

  const rpIdHash = sha256(new TextEncoder().encode(new URL(origin).hostname));
  const authenticatorData = new Uint8Array(37);
  authenticatorData.set(rpIdHash, 0);
  authenticatorData[32] = 0x05; // UP | UV bits set

  const challengeB64Url = base64UrlEncode(payload32);
  const clientDataStr = JSON.stringify({
    type: 'webauthn.get',
    challenge: challengeB64Url,
    origin,
  });
  const clientDataJson = new TextEncoder().encode(clientDataStr);
  const clientDataHash = sha256(clientDataJson);

  const webAuthnPreimage = new Uint8Array(authenticatorData.length + clientDataHash.length);
  webAuthnPreimage.set(authenticatorData, 0);
  webAuthnPreimage.set(clientDataHash, authenticatorData.length);
  const webAuthnDigest = sha256(webAuthnPreimage);

  const sigObj = p256.sign(webAuthnDigest, keys.p256SecretKey, {
    lowS: true,
    prehash: false,
  });
  const p256Sig = sigObj.toCompactRawBytes();
  const p256VerifiedLocally = p256.verify(p256Sig, webAuthnDigest, keys.p256PublicKey, {
    lowS: true,
    prehash: false,
  });

  let mlDsa65Sig: Uint8Array | null = null;
  let pqVerifiedLocally: boolean | null = null;
  if (includePostQuantum) {
    mlDsa65Sig = ml_dsa65.sign(keys.pqSecretKey, payload32, PQ_CONTEXT_BYTES);
    const verifyWithCtx = ml_dsa65.verify as (
      pk: Uint8Array,
      msg: Uint8Array,
      sig: Uint8Array,
      ctx?: Uint8Array,
    ) => boolean;
    pqVerifiedLocally = verifyWithCtx(keys.pqPublicKey, payload32, mlDsa65Sig, PQ_CONTEXT_BYTES);
  }

  return {
    authenticatorData,
    clientDataJson,
    p256Sig,
    mlDsa65Sig,
    challengeB64Url,
    p256VerifiedLocally,
    pqVerifiedLocally,
  };
}
