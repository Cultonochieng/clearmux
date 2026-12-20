/**
 * Byte-for-byte TypeScript mirror of `crates/mux-id/src/lib.rs`.
 * Implements CAP-0084 / SEP-23 W-address (0xb0) and C-address (0x10) StrKey codecs
 * plus the 64-bit CRC-8/ATM guarded ClearMux routing bitfield.
 */

export const CORRIDORS = [
  { code: 1, id: 'KES_MPESA', label: 'KES / M-Pesa B2C', region: 'East Africa' },
  { code: 2, id: 'EUR_SEPA', label: 'EUR / SEPA Instant', region: 'Eurozone' },
  { code: 3, id: 'USD_FEDWIRE', label: 'USD / Fedwire', region: 'United States' },
  { code: 4, id: 'NGN_NIP', label: 'NGN / NIBSS NIP', region: 'West Africa' },
  { code: 5, id: 'RWA_TBILL', label: 'RWA / T-Bill Custody', region: 'Institutional' },
] as const;

export const VERSION_CONTRACT = 2 << 3; // 0x10 -> 'C'
export const VERSION_MUXED_CONTRACT = 22 << 3; // 0xb0 -> 'W' (CAP-0084)

const CRC8_POLY = 0x07;
const CRC8_INIT = 0x5a;
const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export interface DecodedRouteId {
  raw: bigint;
  hex: string;
  subAccountId: number;
  corridor: number;
  corridorLabel: string;
  expiryEpochSec: number;
  providedCrc8: number;
  expectedCrc8: number;
  crc8Valid: boolean;
}

export interface DecodedWAddress {
  wAddress: string;
  baseContract: string;
  contractBytes: Uint8Array;
  rawMuxedId: bigint;
  crc16Hex: string;
  route: DecodedRouteId;
}

export function crc8Atm(bytes: Uint8Array): number {
  let crc = CRC8_INIT;
  for (let i = 0; i < bytes.length; i++) {
    crc ^= bytes[i];
    for (let bit = 0; bit < 8; bit++) {
      if ((crc & 0x80) !== 0) {
        crc = ((crc << 1) ^ CRC8_POLY) & 0xff;
      } else {
        crc = (crc << 1) & 0xff;
      }
    }
  }
  return crc;
}

export function crc16Xmodem(bytes: Uint8Array): number {
  let crc = 0x0000;
  for (let i = 0; i < bytes.length; i++) {
    crc ^= bytes[i] << 8;
    for (let bit = 0; bit < 8; bit++) {
      if ((crc & 0x8000) !== 0) {
        crc = ((crc << 1) ^ 0x1021) & 0xffff;
      } else {
        crc = (crc << 1) & 0xffff;
      }
    }
  }
  return crc;
}

export function packMuxRouteId(subAccountId: number, corridor: number, expiryEpochSec: number): bigint {
  if (!Number.isInteger(subAccountId) || subAccountId < 1 || subAccountId > 65535) {
    throw new Error('subAccountId must be between 1 and 65535');
  }
  if (!Number.isInteger(corridor) || corridor < 1 || corridor > 255) {
    throw new Error('corridor must be between 1 and 255');
  }
  if (!Number.isInteger(expiryEpochSec) || expiryEpochSec < 0 || expiryEpochSec > 0xffffffff) {
    throw new Error('expiryEpochSec must be a 32-bit unsigned integer');
  }

  const header =
    (BigInt(subAccountId) << 48n) |
    (BigInt(corridor) << 40n) |
    (BigInt(expiryEpochSec) << 8n);

  const top7 = new Uint8Array(7);
  for (let i = 0; i < 7; i++) {
    top7[i] = Number((header >> BigInt(56 - i * 8)) & 0xffn);
  }
  const crc = crc8Atm(top7);
  return header | BigInt(crc);
}

export function decodeMuxRouteId(raw: bigint): DecodedRouteId {
  const top7 = new Uint8Array(7);
  for (let i = 0; i < 7; i++) {
    top7[i] = Number((raw >> BigInt(56 - i * 8)) & 0xffn);
  }
  const expectedCrc8 = crc8Atm(top7);
  const providedCrc8 = Number(raw & 0xffn);
  const subAccountId = Number((raw >> 48n) & 0xffffn);
  const corridor = Number((raw >> 40n) & 0xffn);
  const expiryEpochSec = Number((raw >> 8n) & 0xffffffffn);
  const meta = CORRIDORS.find((c) => c.code === corridor);

  return {
    raw,
    hex: '0x' + raw.toString(16).padStart(16, '0'),
    subAccountId,
    corridor,
    corridorLabel: meta ? meta.id : `CUSTOM_${corridor}`,
    expiryEpochSec,
    providedCrc8,
    expectedCrc8,
    crc8Valid: expectedCrc8 === providedCrc8 && subAccountId > 0 && corridor > 0,
  };
}

function base32Encode(input: Uint8Array): string {
  let bitBuf = 0;
  let bitCount = 0;
  let out = '';
  for (let i = 0; i < input.length; i++) {
    bitBuf = (bitBuf << 8) | input[i];
    bitCount += 8;
    while (bitCount >= 5) {
      bitCount -= 5;
      out += BASE32_ALPHABET[(bitBuf >> bitCount) & 0x1f];
    }
  }
  if (bitCount > 0) {
    out += BASE32_ALPHABET[(bitBuf << (5 - bitCount)) & 0x1f];
  }
  return out;
}

function base32Decode(str: string, expectedBytes: number): Uint8Array {
  const out = new Uint8Array(expectedBytes);
  let bitBuf = 0;
  let bitCount = 0;
  let idx = 0;
  for (let i = 0; i < str.length; i++) {
    const val = BASE32_ALPHABET.indexOf(str[i]);
    if (val < 0) {
      throw new Error(`Invalid Base32 character '${str[i]}'`);
    }
    bitBuf = (bitBuf << 5) | val;
    bitCount += 5;
    if (bitCount >= 8) {
      bitCount -= 8;
      if (idx < expectedBytes) {
        out[idx++] = (bitBuf >> bitCount) & 0xff;
      }
    }
  }
  if (idx !== expectedBytes) {
    throw new Error('Unexpected decoded byte length');
  }
  if (bitCount > 0 && (bitBuf & ((1 << bitCount) - 1)) !== 0) {
    throw new Error('Non-zero trailing Base32 padding bits');
  }
  return out;
}

export function encodeCStrKey(contractBytes: Uint8Array): string {
  if (contractBytes.length !== 32) {
    throw new Error('contractBytes must be 32 bytes');
  }
  const raw = new Uint8Array(35);
  raw[0] = VERSION_CONTRACT;
  raw.set(contractBytes, 1);
  const crc = crc16Xmodem(raw.subarray(0, 33));
  raw[33] = crc & 0xff;
  raw[34] = (crc >> 8) & 0xff;
  return base32Encode(raw);
}

export function decodeCStrKey(cAddress: string): Uint8Array {
  const trimmed = cAddress.trim();
  if (trimmed.length !== 56 || !trimmed.startsWith('C')) {
    throw new Error('Expected a 56-character C... contract address');
  }
  const raw = base32Decode(trimmed, 35);
  if (raw[0] !== VERSION_CONTRACT) {
    throw new Error('Invalid StrKey version byte for contract address');
  }
  const expected = crc16Xmodem(raw.subarray(0, 33));
  const provided = raw[33] | (raw[34] << 8);
  if (expected !== provided) {
    throw new Error('Invalid StrKey CRC16 checksum');
  }
  return raw.slice(1, 33);
}

export function encodeWStrKey(cAddress: string, muxedId: bigint): string {
  const contractBytes = decodeCStrKey(cAddress);
  const raw = new Uint8Array(43);
  raw[0] = VERSION_MUXED_CONTRACT;
  raw.set(contractBytes, 1);
  for (let i = 0; i < 8; i++) {
    raw[33 + i] = Number((muxedId >> BigInt(56 - i * 8)) & 0xffn);
  }
  const crc = crc16Xmodem(raw.subarray(0, 41));
  raw[41] = crc & 0xff;
  raw[42] = (crc >> 8) & 0xff;
  return base32Encode(raw);
}

export function decodeWStrKey(wAddress: string): DecodedWAddress {
  const trimmed = wAddress.trim();
  if (trimmed.length !== 69 || !trimmed.startsWith('W')) {
    throw new Error('Expected a 69-character CAP-0084 W... muxed contract address');
  }
  const raw = base32Decode(trimmed, 43);
  if (raw[0] !== VERSION_MUXED_CONTRACT) {
    throw new Error('Invalid StrKey version byte (expected 0xb0)');
  }
  const expected = crc16Xmodem(raw.subarray(0, 41));
  const provided = raw[41] | (raw[42] << 8);
  if (expected !== provided) {
    throw new Error('Invalid StrKey CRC16-XMODEM checksum');
  }
  const contractBytes = raw.slice(1, 33);
  let rawMuxedId = 0n;
  for (let i = 0; i < 8; i++) {
    rawMuxedId = (rawMuxedId << 8n) | BigInt(raw[33 + i]);
  }
  return {
    wAddress: trimmed,
    baseContract: encodeCStrKey(contractBytes),
    contractBytes,
    rawMuxedId,
    crc16Hex: '0x' + provided.toString(16).padStart(4, '0'),
    route: decodeMuxRouteId(rawMuxedId),
  };
}

export function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}
