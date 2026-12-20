#![no_std]

/// Corridor identifiers packed into bits 47..40 of a 64-bit ClearMux CAP-0084 routing ID.
pub const CORRIDOR_KES_MPESA: u8 = 1;
pub const CORRIDOR_EUR_SEPA: u8 = 2;
pub const CORRIDOR_USD_FEDWIRE: u8 = 3;
pub const CORRIDOR_NGN_NIP: u8 = 4;
pub const CORRIDOR_RWA_TBILL: u8 = 5;

/// SEP-23 version bytes (5-bit Base32 prefix shifted left by 3).
pub const VERSION_CONTRACT: u8 = 2 << 3; // 0x10 -> 'C'
pub const VERSION_MUXED_CONTRACT: u8 = 22 << 3; // 0xb0 -> 'W' (CAP-0084)

pub const CONTRACT_STRKEY_LEN: usize = 56;
pub const MUXED_CONTRACT_STRKEY_LEN: usize = 69;

const CRC8_POLY: u8 = 0x07;
const CRC8_INIT: u8 = 0x5A;

const BASE32_ALPHABET: &[u8; 32] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MuxIdError {
    ZeroSubAccount,
    ZeroCorridor,
    ChecksumMismatch,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StrKeyError {
    InvalidLength,
    InvalidCharacter,
    InvalidVersionByte,
    InvalidChecksum,
    NonZeroPaddingBits,
}

/// Deterministic 64-bit routing ID carried inside a Protocol 30 CAP-0084 W-address:
/// - bits 63..48: sub_account_id (u16, 1..=65535)
/// - bits 47..40: corridor_code (u8, 1..=255)
/// - bits 39..8 : expiry_epoch_sec (u32, 0 = standing evergreen rail)
/// - bits 7..0  : CRC-8/ATM checksum (poly 0x07, init 0x5A) over the top 7 bytes
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct MuxRouteId {
    pub sub_account_id: u16,
    pub corridor: u8,
    pub expiry_epoch_sec: u32,
    pub crc8: u8,
}

impl MuxRouteId {
    pub fn pack(sub_account_id: u16, corridor: u8, expiry_epoch_sec: u32) -> Result<u64, MuxIdError> {
        if sub_account_id == 0 {
            return Err(MuxIdError::ZeroSubAccount);
        }
        if corridor == 0 {
            return Err(MuxIdError::ZeroCorridor);
        }
        let header = ((sub_account_id as u64) << 48)
            | ((corridor as u64) << 40)
            | ((expiry_epoch_sec as u64) << 8);
        let bytes = header.to_be_bytes();
        let crc = crc8_atm(&bytes[..7]);
        Ok(header | (crc as u64))
    }

    pub fn unpack_and_verify(raw: u64) -> Result<Self, MuxIdError> {
        let bytes = raw.to_be_bytes();
        let expected_crc = crc8_atm(&bytes[..7]);
        let provided_crc = bytes[7];
        if expected_crc != provided_crc {
            return Err(MuxIdError::ChecksumMismatch);
        }
        let sub_account_id = ((raw >> 48) & 0xFFFF) as u16;
        let corridor = ((raw >> 40) & 0xFF) as u8;
        let expiry_epoch_sec = ((raw >> 8) & 0xFFFF_FFFF) as u32;
        if sub_account_id == 0 {
            return Err(MuxIdError::ZeroSubAccount);
        }
        if corridor == 0 {
            return Err(MuxIdError::ZeroCorridor);
        }
        Ok(Self {
            sub_account_id,
            corridor,
            expiry_epoch_sec,
            crc8: provided_crc,
        })
    }

    pub fn is_expired(&self, ledger_timestamp: u64) -> bool {
        self.expiry_epoch_sec != 0 && ledger_timestamp > (self.expiry_epoch_sec as u64)
    }
}

pub fn corridor_name(code: u8) -> &'static str {
    match code {
        CORRIDOR_KES_MPESA => "KES_MPESA",
        CORRIDOR_EUR_SEPA => "EUR_SEPA",
        CORRIDOR_USD_FEDWIRE => "USD_FEDWIRE",
        CORRIDOR_NGN_NIP => "NGN_NIP",
        CORRIDOR_RWA_TBILL => "RWA_TBILL",
        _ => "CUSTOM",
    }
}

/// CRC-8/ATM (poly 0x07) with non-zero init 0x5A so all-zero IDs fail validation.
pub fn crc8_atm(data: &[u8]) -> u8 {
    let mut crc = CRC8_INIT;
    for &b in data {
        crc ^= b;
        for _ in 0..8 {
            if (crc & 0x80) != 0 {
                crc = (crc << 1) ^ CRC8_POLY;
            } else {
                crc <<= 1;
            }
        }
    }
    crc
}

/// CRC16-XMODEM (poly 0x1021, init 0x0000) used by Stellar SEP-23 StrKey.
pub fn crc16_xmodem(data: &[u8]) -> u16 {
    let mut crc: u16 = 0x0000;
    for &b in data {
        crc ^= (b as u16) << 8;
        for _ in 0..8 {
            if (crc & 0x8000) != 0 {
                crc = (crc << 1) ^ 0x1021;
            } else {
                crc <<= 1;
            }
        }
    }
    crc
}

/// Encode a 32-byte contract ID as a 56-character SEP-23 `C...` StrKey.
pub fn encode_c_strkey(contract_id: &[u8; 32]) -> [u8; CONTRACT_STRKEY_LEN] {
    let mut raw = [0u8; 35];
    raw[0] = VERSION_CONTRACT;
    raw[1..33].copy_from_slice(contract_id);
    let crc = crc16_xmodem(&raw[..33]);
    raw[33] = (crc & 0xFF) as u8;
    raw[34] = (crc >> 8) as u8;

    let mut out = [0u8; CONTRACT_STRKEY_LEN];
    base32_encode(&raw, &mut out);
    out
}

/// Decode a 56-character SEP-23 `C...` StrKey into its 32-byte contract ID.
pub fn decode_c_strkey(strkey: &[u8]) -> Result<[u8; 32], StrKeyError> {
    if strkey.len() != CONTRACT_STRKEY_LEN {
        return Err(StrKeyError::InvalidLength);
    }
    let mut raw = [0u8; 35];
    base32_decode(strkey, &mut raw)?;
    if raw[0] != VERSION_CONTRACT {
        return Err(StrKeyError::InvalidVersionByte);
    }
    let expected = crc16_xmodem(&raw[..33]);
    let provided = u16::from_le_bytes([raw[33], raw[34]]);
    if expected != provided {
        return Err(StrKeyError::InvalidChecksum);
    }
    let mut out = [0u8; 32];
    out.copy_from_slice(&raw[1..33]);
    Ok(out)
}

/// Encode a 32-byte contract ID and 64-bit muxed ID as a 69-character CAP-0084 `W...` StrKey.
pub fn encode_w_strkey(contract_id: &[u8; 32], muxed_id: u64) -> [u8; MUXED_CONTRACT_STRKEY_LEN] {
    let mut raw = [0u8; 43];
    raw[0] = VERSION_MUXED_CONTRACT;
    raw[1..33].copy_from_slice(contract_id);
    raw[33..41].copy_from_slice(&muxed_id.to_be_bytes());
    let crc = crc16_xmodem(&raw[..41]);
    raw[41] = (crc & 0xFF) as u8;
    raw[42] = (crc >> 8) as u8;

    let mut out = [0u8; MUXED_CONTRACT_STRKEY_LEN];
    base32_encode(&raw, &mut out);
    out
}

/// Decode a 69-character CAP-0084 `W...` StrKey into `(contract_id, muxed_id)`.
pub fn decode_w_strkey(strkey: &[u8]) -> Result<([u8; 32], u64), StrKeyError> {
    if strkey.len() != MUXED_CONTRACT_STRKEY_LEN {
        return Err(StrKeyError::InvalidLength);
    }
    let mut raw = [0u8; 43];
    base32_decode(strkey, &mut raw)?;
    if raw[0] != VERSION_MUXED_CONTRACT {
        return Err(StrKeyError::InvalidVersionByte);
    }
    let expected = crc16_xmodem(&raw[..41]);
    let provided = u16::from_le_bytes([raw[41], raw[42]]);
    if expected != provided {
        return Err(StrKeyError::InvalidChecksum);
    }
    let mut contract_id = [0u8; 32];
    contract_id.copy_from_slice(&raw[1..33]);
    let mut id_bytes = [0u8; 8];
    id_bytes.copy_from_slice(&raw[33..41]);
    Ok((contract_id, u64::from_be_bytes(id_bytes)))
}

fn base32_encode(input: &[u8], out: &mut [u8]) {
    let mut bit_buf: u32 = 0;
    let mut bit_count: u32 = 0;
    let mut idx: usize = 0;

    for &byte in input {
        bit_buf = (bit_buf << 8) | (byte as u32);
        bit_count += 8;
        while bit_count >= 5 {
            bit_count -= 5;
            let sym = ((bit_buf >> bit_count) & 0x1F) as usize;
            out[idx] = BASE32_ALPHABET[sym];
            idx += 1;
        }
    }
    if bit_count > 0 {
        let sym = ((bit_buf << (5 - bit_count)) & 0x1F) as usize;
        out[idx] = BASE32_ALPHABET[sym];
    }
}

fn base32_decode(input: &[u8], out: &mut [u8]) -> Result<(), StrKeyError> {
    let mut bit_buf: u32 = 0;
    let mut bit_count: u32 = 0;
    let mut idx: usize = 0;

    for &ch in input {
        let val = match ch {
            b'A'..=b'Z' => (ch - b'A') as u32,
            b'2'..=b'7' => (ch - b'2' + 26) as u32,
            _ => return Err(StrKeyError::InvalidCharacter),
        };
        bit_buf = (bit_buf << 5) | val;
        bit_count += 5;
        if bit_count >= 8 {
            bit_count -= 8;
            if idx < out.len() {
                out[idx] = ((bit_buf >> bit_count) & 0xFF) as u8;
                idx += 1;
            }
        }
    }
    if idx != out.len() {
        return Err(StrKeyError::InvalidLength);
    }
    if bit_count > 0 {
        let trailing_mask = (1u32 << bit_count) - 1;
        if (bit_buf & trailing_mask) != 0 {
            return Err(StrKeyError::NonZeroPaddingBits);
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn route_id_round_trip_and_tamper_detection() {
        let packed = MuxRouteId::pack(101, CORRIDOR_KES_MPESA, 1_800_000_000).unwrap();
        let parsed = MuxRouteId::unpack_and_verify(packed).unwrap();
        assert_eq!(parsed.sub_account_id, 101);
        assert_eq!(parsed.corridor, CORRIDOR_KES_MPESA);
        assert_eq!(parsed.expiry_epoch_sec, 1_800_000_000);
        assert!(!parsed.is_expired(1_799_999_999));
        assert!(parsed.is_expired(1_800_000_001));

        // Flip any single bit in all 64 bits: CRC8 must reject every single one.
        for bit in 0..64 {
            let tampered = packed ^ (1u64 << bit);
            assert_eq!(
                MuxRouteId::unpack_and_verify(tampered),
                Err(MuxIdError::ChecksumMismatch),
                "bit flip {bit} was not caught"
            );
        }
    }

    #[test]
    fn zero_id_is_rejected() {
        assert_eq!(MuxRouteId::unpack_and_verify(0), Err(MuxIdError::ChecksumMismatch));
        assert_eq!(MuxRouteId::pack(0, CORRIDOR_KES_MPESA, 0), Err(MuxIdError::ZeroSubAccount));
        assert_eq!(MuxRouteId::pack(101, 0, 0), Err(MuxIdError::ZeroCorridor));
    }

    #[test]
    fn strkey_c_and_w_round_trip() {
        let mut contract = [0u8; 32];
        for (i, slot) in contract.iter_mut().enumerate() {
            *slot = (i as u8).wrapping_mul(7).wrapping_add(3);
        }
        let c_key = encode_c_strkey(&contract);
        assert_eq!(c_key[0], b'C');
        assert_eq!(decode_c_strkey(&c_key).unwrap(), contract);

        let mux_id = MuxRouteId::pack(202, CORRIDOR_EUR_SEPA, 0).unwrap();
        let w_key = encode_w_strkey(&contract, mux_id);
        assert_eq!(w_key[0], b'W');
        assert_eq!(w_key.len(), 69);

        let (decoded_contract, decoded_id) = decode_w_strkey(&w_key).unwrap();
        assert_eq!(decoded_contract, contract);
        assert_eq!(decoded_id, mux_id);

        // Corrupt a character in the W-address payload and verify CRC16 catches it.
        let mut bad_w = w_key;
        bad_w[10] = if bad_w[10] == b'A' { b'B' } else { b'A' };
        assert_eq!(decode_w_strkey(&bad_w), Err(StrKeyError::InvalidChecksum));
    }

    #[test]
    fn boundary_sub_accounts_and_all_corridors_round_trip() {
        let corridors = [
            (CORRIDOR_KES_MPESA, "KES_MPESA"),
            (CORRIDOR_EUR_SEPA, "EUR_SEPA"),
            (CORRIDOR_USD_FEDWIRE, "USD_FEDWIRE"),
            (CORRIDOR_NGN_NIP, "NGN_NIP"),
            (CORRIDOR_RWA_TBILL, "RWA_TBILL"),
            (255u8, "CUSTOM"),
        ];

        for &(code, expected_name) in &corridors {
            assert_eq!(corridor_name(code), expected_name);
            for &(sub_id, expiry) in &[(1u16, 0u32), (u16::MAX, u32::MAX)] {
                let packed = MuxRouteId::pack(sub_id, code, expiry).unwrap();
                let parsed = MuxRouteId::unpack_and_verify(packed).unwrap();
                assert_eq!(parsed.sub_account_id, sub_id);
                assert_eq!(parsed.corridor, code);
                assert_eq!(parsed.expiry_epoch_sec, expiry);
                if expiry == 0 {
                    assert!(!parsed.is_expired(u64::MAX));
                } else {
                    assert!(!parsed.is_expired(expiry as u64));
                    assert!(parsed.is_expired((expiry as u64) + 1));
                }
            }
        }
    }

    #[test]
    fn forged_zero_fields_with_recomputed_crc8_are_rejected() {
        let header_zero_sub: u64 = ((CORRIDOR_KES_MPESA as u64) << 40) | (1_800_000_000u64 << 8);
        let crc_sub = crc8_atm(&header_zero_sub.to_be_bytes()[..7]);
        let forged_zero_sub = header_zero_sub | (crc_sub as u64);
        assert_eq!(
            MuxRouteId::unpack_and_verify(forged_zero_sub),
            Err(MuxIdError::ZeroSubAccount)
        );

        let header_zero_corr: u64 = (101u64 << 48) | (1_800_000_000u64 << 8);
        let crc_corr = crc8_atm(&header_zero_corr.to_be_bytes()[..7]);
        let forged_zero_corr = header_zero_corr | (crc_corr as u64);
        assert_eq!(
            MuxRouteId::unpack_and_verify(forged_zero_corr),
            Err(MuxIdError::ZeroCorridor)
        );
    }

    #[test]
    fn strkey_version_confusion_between_c_and_w_is_rejected() {
        let contract = [0x3Au8; 32];
        let c_key = encode_c_strkey(&contract);
        let mux_id = MuxRouteId::pack(101, CORRIDOR_KES_MPESA, 0).unwrap();
        let w_key = encode_w_strkey(&contract, mux_id);

        assert_eq!(decode_w_strkey(&c_key), Err(StrKeyError::InvalidLength));
        assert_eq!(decode_c_strkey(&w_key), Err(StrKeyError::InvalidLength));

        // 69-char payload with valid CRC16 but C-contract version byte instead of W-muxed byte.
        let mut raw_w = [0u8; 43];
        raw_w[0] = VERSION_CONTRACT;
        raw_w[1..33].copy_from_slice(&contract);
        raw_w[33..41].copy_from_slice(&mux_id.to_be_bytes());
        let crc_w = crc16_xmodem(&raw_w[..41]);
        raw_w[41] = (crc_w & 0xFF) as u8;
        raw_w[42] = (crc_w >> 8) as u8;
        let mut wrong_ver_w = [0u8; MUXED_CONTRACT_STRKEY_LEN];
        base32_encode(&raw_w, &mut wrong_ver_w);
        assert_eq!(
            decode_w_strkey(&wrong_ver_w),
            Err(StrKeyError::InvalidVersionByte)
        );

        // 56-char payload with valid CRC16 but W-muxed version byte instead of C-contract byte.
        let mut raw_c = [0u8; 35];
        raw_c[0] = VERSION_MUXED_CONTRACT;
        raw_c[1..33].copy_from_slice(&contract);
        let crc_c = crc16_xmodem(&raw_c[..33]);
        raw_c[33] = (crc_c & 0xFF) as u8;
        raw_c[34] = (crc_c >> 8) as u8;
        let mut wrong_ver_c = [0u8; CONTRACT_STRKEY_LEN];
        base32_encode(&raw_c, &mut wrong_ver_c);
        assert_eq!(
            decode_c_strkey(&wrong_ver_c),
            Err(StrKeyError::InvalidVersionByte)
        );
    }

    #[test]
    fn strkey_invalid_characters_and_lengths_are_rejected() {
        let contract = [0x19u8; 32];
        let c_key = encode_c_strkey(&contract);
        let mux_id = MuxRouteId::pack(404, CORRIDOR_NGN_NIP, 0).unwrap();
        let w_key = encode_w_strkey(&contract, mux_id);

        assert_eq!(decode_c_strkey(b""), Err(StrKeyError::InvalidLength));
        assert_eq!(decode_c_strkey(&c_key[..55]), Err(StrKeyError::InvalidLength));
        assert_eq!(decode_w_strkey(b""), Err(StrKeyError::InvalidLength));
        assert_eq!(decode_w_strkey(&w_key[..68]), Err(StrKeyError::InvalidLength));

        for &bad_byte in &[b'0', b'1', b'8', b'9', b'a'] {
            let mut bad_c = c_key;
            bad_c[5] = bad_byte;
            assert_eq!(decode_c_strkey(&bad_c), Err(StrKeyError::InvalidCharacter));

            let mut bad_w = w_key;
            bad_w[12] = bad_byte;
            assert_eq!(decode_w_strkey(&bad_w), Err(StrKeyError::InvalidCharacter));
        }
    }

    #[test]
    fn strkey_nonzero_trailing_padding_bits_are_rejected() {
        let contract = [0x55u8; 32];
        let mux_id = MuxRouteId::pack(505, CORRIDOR_RWA_TBILL, 0).unwrap();
        let mut w_key = encode_w_strkey(&contract, mux_id);

        // 43 bytes = 344 bits encoded into 69 Base32 chars = 345 bits, leaving 1 trailing pad bit.
        let last_ch = w_key[MUXED_CONTRACT_STRKEY_LEN - 1];
        let pos = BASE32_ALPHABET.iter().position(|&b| b == last_ch).unwrap();
        w_key[MUXED_CONTRACT_STRKEY_LEN - 1] = BASE32_ALPHABET[pos ^ 1];

        assert_eq!(
            decode_w_strkey(&w_key),
            Err(StrKeyError::NonZeroPaddingBits)
        );
    }
}
