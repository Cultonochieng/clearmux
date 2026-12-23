#![no_std]

use soroban_sdk::{
    auth::{Context, CustomAccountInterface},
    contract, contracterror, contractimpl, contracttype,
    crypto::Hash,
    Address, Bytes, BytesN, Env, Symbol, TryFromVal, Vec,
};

pub const ML_DSA_65_PK_LEN: u32 = 1952;
pub const ML_DSA_65_SIG_LEN: u32 = 3309;
pub const PQ_CONTEXT: &[u8] = b"CLEARMUX-PQ-V1";

const BUMP_PERSISTENT_TTL: u32 = 518_400;
const MIN_PERSISTENT_TTL: u32 = BUMP_PERSISTENT_TTL - 17_280;
const DAILY_SPEND_TTL: u32 = 17_280;

const B64URL_ALPHABET: &[u8; 64] =
    b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum TreasuryError {
    NotInitialized = 1,
    InvalidP256Key = 2,
    InvalidMlDsaKey = 3,
    InvalidPolicy = 4,
    InvalidAuthenticatorData = 5,
    WebAuthnChallengeMismatch = 6,
    RecipientNotAllowlisted = 7,
    InvalidSweepArgs = 8,
    DailyCapExceeded = 9,
    PostQuantumCoSigRequired = 10,
    InvalidPqSignatureLength = 11,
    ArithmeticOverflow = 12,
    VaultAlreadyBound = 13,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct TreasuryConfig {
    pub p256_pubkey: BytesN<65>,
    pub ml_dsa_65_pubkey: Bytes,
    pub pq_threshold: i128,
    pub daily_cap: i128,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct TreasuryPolicyView {
    pub p256_pubkey: BytesN<65>,
    pub ml_dsa_65_pubkey_len: u32,
    pub ml_dsa_65_pubkey_sha256: BytesN<32>,
    pub pq_threshold: i128,
    pub daily_cap: i128,
    pub daily_spent: i128,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct DualAuthSignature {
    pub authenticator_data: Bytes,
    pub client_data_json: Bytes,
    pub p256_sig: BytesN<64>,
    pub ml_dsa_65_sig: Option<Bytes>,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum TreasuryKey {
    Config,
    AllowedRecipient(Address),
    DailySpend(u64),
    Vault,
}

#[contract]
pub struct ClearMuxTreasury;

#[contractimpl]
impl ClearMuxTreasury {
    pub fn __constructor(
        env: Env,
        p256_pubkey: BytesN<65>,
        ml_dsa_65_pubkey: Bytes,
        pq_threshold: i128,
        daily_cap: i128,
    ) {
        if p256_pubkey.get(0) != Some(0x04) {
            panic!("p256 key must be uncompressed SEC1 (0x04 prefix)");
        }
        if ml_dsa_65_pubkey.len() != ML_DSA_65_PK_LEN {
            panic!("ml_dsa_65_pubkey must be 1952 bytes (FIPS 204)");
        }
        if pq_threshold <= 0 || daily_cap < pq_threshold {
            panic!("invalid treasury threshold or daily cap");
        }
        let cfg = TreasuryConfig {
            p256_pubkey,
            ml_dsa_65_pubkey,
            pq_threshold,
            daily_cap,
        };
        env.storage().instance().set(&TreasuryKey::Config, &cfg);
        env.storage()
            .instance()
            .extend_ttl(MIN_PERSISTENT_TTL, BUMP_PERSISTENT_TTL);
    }

    pub fn bind_vault(env: Env, vault: Address) -> Result<(), TreasuryError> {
        load_config(&env)?;
        let key = TreasuryKey::Vault;
        if env.storage().instance().has(&key) {
            return Err(TreasuryError::VaultAlreadyBound);
        }
        env.current_contract_address().require_auth();
        env.storage().instance().set(&key, &vault);
        env.storage()
            .instance()
            .extend_ttl(MIN_PERSISTENT_TTL, BUMP_PERSISTENT_TTL);
        Ok(())
    }

    pub fn get_vault(env: Env) -> Option<Address> {
        env.storage().instance().get(&TreasuryKey::Vault)
    }

    pub fn allow_recipient(env: Env, recipient: Address, allowed: bool) -> Result<(), TreasuryError> {
        env.current_contract_address().require_auth();
        let key = TreasuryKey::AllowedRecipient(recipient);
        env.storage().persistent().set(&key, &allowed);
        env.storage()
            .persistent()
            .extend_ttl(&key, MIN_PERSISTENT_TTL, BUMP_PERSISTENT_TTL);
        env.storage()
            .instance()
            .extend_ttl(MIN_PERSISTENT_TTL, BUMP_PERSISTENT_TTL);
        Ok(())
    }

    pub fn update_policy(env: Env, pq_threshold: i128, daily_cap: i128) -> Result<(), TreasuryError> {
        env.current_contract_address().require_auth();
        if pq_threshold <= 0 || daily_cap < pq_threshold {
            return Err(TreasuryError::InvalidPolicy);
        }
        let mut cfg = load_config(&env)?;
        cfg.pq_threshold = pq_threshold;
        cfg.daily_cap = daily_cap;
        env.storage().instance().set(&TreasuryKey::Config, &cfg);
        env.storage()
            .instance()
            .extend_ttl(MIN_PERSISTENT_TTL, BUMP_PERSISTENT_TTL);
        Ok(())
    }

    pub fn is_recipient_allowed(env: Env, recipient: Address) -> bool {
        env.storage()
            .persistent()
            .get(&TreasuryKey::AllowedRecipient(recipient))
            .unwrap_or(false)
    }

    pub fn get_policy(env: Env) -> Result<TreasuryPolicyView, TreasuryError> {
        let cfg = load_config(&env)?;
        let day_bucket = env.ledger().timestamp() / 86_400;
        let daily_spent: i128 = env
            .storage()
            .temporary()
            .get(&TreasuryKey::DailySpend(day_bucket))
            .unwrap_or(0);
        let pk_hash = env.crypto().sha256(&cfg.ml_dsa_65_pubkey).to_bytes();
        Ok(TreasuryPolicyView {
            p256_pubkey: cfg.p256_pubkey,
            ml_dsa_65_pubkey_len: cfg.ml_dsa_65_pubkey.len(),
            ml_dsa_65_pubkey_sha256: pk_hash,
            pq_threshold: cfg.pq_threshold,
            daily_cap: cfg.daily_cap,
            daily_spent,
        })
    }

    pub fn get_ml_dsa_65_pubkey(env: Env) -> Result<Bytes, TreasuryError> {
        Ok(load_config(&env)?.ml_dsa_65_pubkey)
    }
}

#[contractimpl]
impl CustomAccountInterface for ClearMuxTreasury {
    type Signature = DualAuthSignature;
    type Error = TreasuryError;

    #[allow(non_snake_case)]
    fn __check_auth(
        env: Env,
        signature_payload: Hash<32>,
        signatures: DualAuthSignature,
        auth_contexts: Vec<Context>,
    ) -> Result<(), TreasuryError> {
        let cfg = load_config(&env)?;
        let bound_vault: Option<Address> = env.storage().instance().get(&TreasuryKey::Vault);

        // 1. Validate WebAuthn authenticatorData structure (min 37 bytes, User Present bit set).
        if signatures.authenticator_data.len() < 37 {
            return Err(TreasuryError::InvalidAuthenticatorData);
        }
        let flags = signatures
            .authenticator_data
            .get(32)
            .ok_or(TreasuryError::InvalidAuthenticatorData)?;
        if (flags & 0x01) == 0 {
            return Err(TreasuryError::InvalidAuthenticatorData);
        }

        // 2. Verify clientDataJSON embeds the exact base64url(signature_payload) challenge.
        let payload_arr = signature_payload.to_array();
        if !client_data_contains_challenge(&signatures.client_data_json, &payload_arr) {
            return Err(TreasuryError::WebAuthnChallengeMismatch);
        }

        // 3. Verify WebAuthn P-256 Passkey signature via Stellar Core secp256r1_verify host function.
        let client_data_hash = env.crypto().sha256(&signatures.client_data_json);
        let mut webauthn_msg = signatures.authenticator_data.clone();
        webauthn_msg.extend_from_array(&client_data_hash.to_array());
        let webauthn_digest = env.crypto().sha256(&webauthn_msg);
        env.crypto()
            .secp256r1_verify(&cfg.p256_pubkey, &webauthn_digest, &signatures.p256_sig);

        // 4. Evaluate Soroban Context Rules across all authorized sub-invocations.
        let sweep_sym = Symbol::new(&env, "sweep_sub_account");
        let mut requires_pq = auth_contexts.is_empty();
        let mut batch_spend: i128 = 0;

        for ctx in auth_contexts.iter() {
            match ctx {
                Context::Contract(contract_ctx) => {
                    if contract_ctx.fn_name == sweep_sym
                        && bound_vault.as_ref() == Some(&contract_ctx.contract)
                    {
                        let recipient_val = contract_ctx
                            .args
                            .get(2)
                            .ok_or(TreasuryError::InvalidSweepArgs)?;
                        let amount_val = contract_ctx
                            .args
                            .get(3)
                            .ok_or(TreasuryError::InvalidSweepArgs)?;
                        let recipient = Address::try_from_val(&env, &recipient_val)
                            .map_err(|_| TreasuryError::InvalidSweepArgs)?;
                        let amount = i128::try_from_val(&env, &amount_val)
                            .map_err(|_| TreasuryError::InvalidSweepArgs)?;
                        if amount <= 0 {
                            return Err(TreasuryError::InvalidSweepArgs);
                        }

                        let allowed: bool = env
                            .storage()
                            .persistent()
                            .get(&TreasuryKey::AllowedRecipient(recipient))
                            .unwrap_or(false);
                        if !allowed {
                            return Err(TreasuryError::RecipientNotAllowlisted);
                        }

                        batch_spend = batch_spend
                            .checked_add(amount)
                            .ok_or(TreasuryError::ArithmeticOverflow)?;
                        if amount >= cfg.pq_threshold {
                            requires_pq = true;
                        }
                    } else {
                        // Any admin or non-sweep invocation requires Post-Quantum co-signing.
                        requires_pq = true;
                    }
                }
                _ => {
                    requires_pq = true;
                }
            }
        }

        // 5. Enforce daily velocity cap and cumulative-day smurfing defense.
        if batch_spend > 0 {
            let day_bucket = env.ledger().timestamp() / 86_400;
            let spend_key = TreasuryKey::DailySpend(day_bucket);
            let prev_spent: i128 = env.storage().temporary().get(&spend_key).unwrap_or(0);
            let next_spent = prev_spent
                .checked_add(batch_spend)
                .ok_or(TreasuryError::ArithmeticOverflow)?;
            if next_spent > cfg.daily_cap {
                return Err(TreasuryError::DailyCapExceeded);
            }
            if next_spent >= cfg.pq_threshold {
                requires_pq = true;
            }
            env.storage().temporary().set(&spend_key, &next_spent);
            env.storage()
                .temporary()
                .extend_ttl(&spend_key, DAILY_SPEND_TTL, DAILY_SPEND_TTL);
        }

        // 6. When policy mandates Post-Quantum co-signing, enforce Protocol 30 CAP-0087 ML-DSA-65.
        if requires_pq {
            let pq_sig = signatures
                .ml_dsa_65_sig
                .ok_or(TreasuryError::PostQuantumCoSigRequired)?;
            if pq_sig.len() != ML_DSA_65_SIG_LEN {
                return Err(TreasuryError::InvalidPqSignatureLength);
            }
            let pk_fixed: BytesN<1952> = cfg
                .ml_dsa_65_pubkey
                .try_into()
                .map_err(|_| TreasuryError::InvalidMlDsaKey)?;
            let sig_fixed: BytesN<3309> = pq_sig
                .try_into()
                .map_err(|_| TreasuryError::InvalidPqSignatureLength)?;
            let payload_bytes = Bytes::from_array(&env, &payload_arr);
            let context_bytes = Bytes::from_slice(&env, PQ_CONTEXT);
            env.crypto().ml_dsa_65_verify(
                &pk_fixed,
                &payload_bytes,
                &sig_fixed,
                &context_bytes,
            );
        }

        Ok(())
    }
}

fn load_config(env: &Env) -> Result<TreasuryConfig, TreasuryError> {
    env.storage()
        .instance()
        .get(&TreasuryKey::Config)
        .ok_or(TreasuryError::NotInitialized)
}

fn base64url_encode_32(input: &[u8; 32]) -> [u8; 43] {
    let mut out = [0u8; 43];
    let mut i = 0usize;
    let mut o = 0usize;
    while i < 30 {
        let b0 = input[i] as u32;
        let b1 = input[i + 1] as u32;
        let b2 = input[i + 2] as u32;
        let n = (b0 << 16) | (b1 << 8) | b2;
        out[o] = B64URL_ALPHABET[((n >> 18) & 0x3F) as usize];
        out[o + 1] = B64URL_ALPHABET[((n >> 12) & 0x3F) as usize];
        out[o + 2] = B64URL_ALPHABET[((n >> 6) & 0x3F) as usize];
        out[o + 3] = B64URL_ALPHABET[(n & 0x3F) as usize];
        i += 3;
        o += 4;
    }
    // Remaining 2 bytes (indices 30, 31) -> 3 base64url chars without '=' padding.
    let n = ((input[30] as u32) << 16) | ((input[31] as u32) << 8);
    out[40] = B64URL_ALPHABET[((n >> 18) & 0x3F) as usize];
    out[41] = B64URL_ALPHABET[((n >> 12) & 0x3F) as usize];
    out[42] = B64URL_ALPHABET[((n >> 6) & 0x3F) as usize];
    out
}

fn client_data_contains_challenge(client_data_json: &Bytes, payload: &[u8; 32]) -> bool {
    let b64 = base64url_encode_32(payload);
    // Match exact JSON key/value fragment: "challenge":"<43-char-b64url>"
    let prefix = b"\"challenge\":\"";
    let mut needle = [0u8; 57];
    needle[..13].copy_from_slice(prefix);
    needle[13..56].copy_from_slice(&b64);
    needle[56] = b'"';

    let len = client_data_json.len() as usize;
    if len < needle.len() || len > 1024 {
        return false;
    }
    let mut buf = [0u8; 1024];
    client_data_json.copy_into_slice(&mut buf[..len]);

    let limit = len - needle.len();
    let mut start = 0usize;
    while start <= limit {
        if &buf[start..start + needle.len()] == &needle {
            return true;
        }
        start += 1;
    }
    false
}

#[cfg(test)]
mod test {
    extern crate std;

    use super::*;
    use base64::engine::general_purpose::URL_SAFE_NO_PAD;
    use base64::Engine as _;
    use clearmux_mux_id::{MuxRouteId, CORRIDOR_KES_MPESA};
    use clearmux_omnibus::{ClearMuxOmnibus, ClearMuxOmnibusClient};
    use fips204::ml_dsa_65;
    use fips204::traits::{SerDes, Signer as PqSigner};
    use p256::ecdsa::{signature::hazmat::PrehashSigner, Signature as P256Sig, SigningKey};
    use rand_core::OsRng;
    use sha2::{Digest, Sha256};
    use soroban_sdk::auth::{ContractContext, InvokerContractAuthEntry};
    use soroban_sdk::testutils::{
        storage::Instance as _, Address as _, Ledger, MuxedAddress as _,
    };
    use soroban_sdk::{token, vec, IntoVal, MuxedAddress, Val};

    struct SignerKeys {
        p256_sk: SigningKey,
        p256_pk: [u8; 65],
        pq_sk: ml_dsa_65::PrivateKey,
        pq_pk: [u8; 1952],
    }

    fn gen_keys() -> SignerKeys {
        let p256_sk = SigningKey::random(&mut OsRng);
        let p256_point = p256_sk.verifying_key().to_encoded_point(false);
        let mut p256_pk = [0u8; 65];
        p256_pk.copy_from_slice(p256_point.as_bytes());

        let (pq_pk_obj, pq_sk) = ml_dsa_65::try_keygen().expect("ml-dsa-65 keygen");
        let pq_pk = pq_pk_obj.into_bytes();

        SignerKeys {
            p256_sk,
            p256_pk,
            pq_sk,
            pq_pk,
        }
    }

    fn sign_bundle(env: &Env, keys: &SignerKeys, payload: &[u8; 32], with_pq: bool) -> DualAuthSignature {
        let mut auth_data = [0u8; 37];
        auth_data[32] = 0x05; // UP | UV flags
        let b64_challenge = URL_SAFE_NO_PAD.encode(payload);
        let client_json_str = std::format!(
            r#"{{"type":"webauthn.get","challenge":"{}","origin":"https://clearmux.stellar.local"}}"#,
            b64_challenge
        );
        let client_json_bytes = client_json_str.as_bytes();
        let client_hash = Sha256::digest(client_json_bytes);

        let mut signed_buf = std::vec::Vec::with_capacity(37 + 32);
        signed_buf.extend_from_slice(&auth_data);
        signed_buf.extend_from_slice(&client_hash);
        let digest = Sha256::digest(&signed_buf);

        let sig: P256Sig = keys
            .p256_sk
            .sign_prehash(&digest)
            .expect("p256 prehash sign");
        let low_s = sig.normalize_s().unwrap_or(sig);
        let raw_sig: [u8; 64] = low_s.to_bytes().into();

        let ml_dsa_65_sig = if with_pq {
            let pq_bytes = keys
                .pq_sk
                .try_sign(payload, PQ_CONTEXT)
                .expect("ml-dsa-65 sign");
            Some(Bytes::from_slice(env, &pq_bytes))
        } else {
            None
        };

        DualAuthSignature {
            authenticator_data: Bytes::from_slice(env, &auth_data),
            client_data_json: Bytes::from_slice(env, client_json_bytes),
            p256_sig: BytesN::from_array(env, &raw_sig),
            ml_dsa_65_sig,
        }
    }

    #[test]
    fn dual_curve_policy_enforces_passkey_and_ml_dsa_65() {
        let env = Env::default();
        env.ledger().with_mut(|li| {
            li.timestamp = 1_797_800_000;
            li.sequence_number = 200_000;
        });

        let keys = gen_keys();
        let pq_threshold: i128 = 1_000_0000000;
        let daily_cap: i128 = 5_000_0000000;

        let treasury_id = env.register(
            ClearMuxTreasury,
            (
                BytesN::from_array(&env, &keys.p256_pk),
                Bytes::from_slice(&env, &keys.pq_pk),
                pq_threshold,
                daily_cap,
            ),
        );
        let treasury_client = ClearMuxTreasuryClient::new(&env, &treasury_id);
        let recipient = Address::generate(&env);
        let outsider = Address::generate(&env);
        let dummy_token = Address::generate(&env);
        let dummy_vault = Address::generate(&env);

        // Allowlist recipient via mocked auth for setup, then test real __check_auth directly.
        env.mock_all_auths();
        treasury_client.bind_vault(&dummy_vault);
        treasury_client.allow_recipient(&recipient, &true);
        assert!(treasury_client.is_recipient_allowed(&recipient));

        let payload = [0x42u8; 32];
        let payload_bytes = BytesN::from_array(&env, &payload);

        // 1. Below threshold (450.00) to allowlisted recipient passes with WebAuthn P-256 only.
        let low_args: Vec<Val> = vec![
            &env,
            101u32.into_val(&env),
            dummy_token.clone().into_val(&env),
            recipient.clone().into_val(&env),
            450_0000000i128.into_val(&env),
        ];
        let low_ctx = vec![
            &env,
            Context::Contract(ContractContext {
                contract: dummy_vault.clone(),
                fn_name: Symbol::new(&env, "sweep_sub_account"),
                args: low_args,
            }),
        ];
        let p256_only_sig = sign_bundle(&env, &keys, &payload, false);
        let r1 = env.try_invoke_contract_check_auth::<TreasuryError>(
            &treasury_id,
            &payload_bytes,
            p256_only_sig.clone().into_val(&env),
            &low_ctx,
        );
        assert_eq!(r1, Ok(()));

        // 2. Non-allowlisted recipient is rejected even with valid Passkey + ML-DSA-65.
        let bad_recip_args: Vec<Val> = vec![
            &env,
            101u32.into_val(&env),
            dummy_token.clone().into_val(&env),
            outsider.clone().into_val(&env),
            100_0000000i128.into_val(&env),
        ];
        let bad_recip_ctx = vec![
            &env,
            Context::Contract(ContractContext {
                contract: dummy_vault.clone(),
                fn_name: Symbol::new(&env, "sweep_sub_account"),
                args: bad_recip_args,
            }),
        ];
        let dual_sig = sign_bundle(&env, &keys, &payload, true);
        let r2 = env.try_invoke_contract_check_auth::<TreasuryError>(
            &treasury_id,
            &payload_bytes,
            dual_sig.clone().into_val(&env),
            &bad_recip_ctx,
        );
        assert_eq!(r2, Err(Ok(TreasuryError::RecipientNotAllowlisted)));

        // 3. Above threshold (1,250.00) WITHOUT ML-DSA-65 fails with PostQuantumCoSigRequired.
        let high_args: Vec<Val> = vec![
            &env,
            101u32.into_val(&env),
            dummy_token.clone().into_val(&env),
            recipient.clone().into_val(&env),
            1_250_0000000i128.into_val(&env),
        ];
        let high_ctx = vec![
            &env,
            Context::Contract(ContractContext {
                contract: dummy_vault.clone(),
                fn_name: Symbol::new(&env, "sweep_sub_account"),
                args: high_args,
            }),
        ];
        let r3 = env.try_invoke_contract_check_auth::<TreasuryError>(
            &treasury_id,
            &payload_bytes,
            p256_only_sig.into_val(&env),
            &high_ctx,
        );
        assert_eq!(r3, Err(Ok(TreasuryError::PostQuantumCoSigRequired)));

        // 4. Same above-threshold sweep WITH both WebAuthn P-256 and CAP-0087 ML-DSA-65 SUCCEEDS!
        let r4 = env.try_invoke_contract_check_auth::<TreasuryError>(
            &treasury_id,
            &payload_bytes,
            dual_sig.into_val(&env),
            &high_ctx,
        );
        assert_eq!(r4, Ok(()));

        // 5. Tampered ML-DSA-65 signature fails cryptographic verification inside Stellar host.
        let mut tampered_sig = sign_bundle(&env, &keys, &payload, true);
        let mut bad_pq = [0u8; 3309];
        tampered_sig
            .ml_dsa_65_sig
            .as_ref()
            .unwrap()
            .copy_into_slice(&mut bad_pq);
        bad_pq[17] ^= 0xFF;
        tampered_sig.ml_dsa_65_sig = Some(Bytes::from_slice(&env, &bad_pq));
        let r5 = env.try_invoke_contract_check_auth::<TreasuryError>(
            &treasury_id,
            &payload_bytes,
            tampered_sig.into_val(&env),
            &high_ctx,
        );
        assert!(r5.is_err());

        // 6. Exceeding daily cap fails with DailyCapExceeded.
        let huge_args: Vec<Val> = vec![
            &env,
            101u32.into_val(&env),
            dummy_token.into_val(&env),
            recipient.into_val(&env),
            4_000_0000000i128.into_val(&env),
        ];
        let huge_ctx = vec![
            &env,
            Context::Contract(ContractContext {
                contract: dummy_vault,
                fn_name: Symbol::new(&env, "sweep_sub_account"),
                args: huge_args,
            }),
        ];
        let r6 = env.try_invoke_contract_check_auth::<TreasuryError>(
            &treasury_id,
            &payload_bytes,
            sign_bundle(&env, &keys, &payload, true).into_val(&env),
            &huge_ctx,
        );
        assert_eq!(r6, Err(Ok(TreasuryError::DailyCapExceeded)));
    }

    #[test]
    fn passkey_only_sweep_requires_the_bound_vault() {
        let (env, treasury_id, _client, keys, recipient, token, arbitrary_contract) =
            setup_treasury(1_000_0000000, 5_000_0000000);
        let payload = [0x42u8; 32];
        let payload_bytes = BytesN::from_array(&env, &payload);
        let unbound_contract = Address::generate(&env);
        assert_ne!(unbound_contract, arbitrary_contract);
        let contexts = sweep_ctx(&env, &unbound_contract, &token, &recipient, 450_0000000);

        let result = env.try_invoke_contract_check_auth::<TreasuryError>(
            &treasury_id,
            &payload_bytes,
            sign_bundle(&env, &keys, &payload, false).into_val(&env),
            &contexts,
        );
        assert_eq!(result, Err(Ok(TreasuryError::PostQuantumCoSigRequired)));
    }

    #[test]
    fn passkey_only_auth_without_context_requires_post_quantum_signature() {
        let (env, treasury_id, _client, keys, _recipient, _token, _vault) =
            setup_treasury(1_000_0000000, 5_000_0000000);
        let payload = [0x24u8; 32];
        let payload_bytes = BytesN::from_array(&env, &payload);
        let result = env.try_invoke_contract_check_auth::<TreasuryError>(
            &treasury_id,
            &payload_bytes,
            sign_bundle(&env, &keys, &payload, false).into_val(&env),
            &Vec::new(&env),
        );

        assert_eq!(result, Err(Ok(TreasuryError::PostQuantumCoSigRequired)));
    }

    #[test]
    fn vault_binding_is_immutable() {
        let (env, _treasury_id, client, _keys, _recipient, _token, vault) =
            setup_treasury(1_000_0000000, 5_000_0000000);
        assert_eq!(client.get_vault(), Some(vault));
        let replacement = Address::generate(&env);
        assert_eq!(
            client.try_bind_vault(&replacement),
            Err(Ok(TreasuryError::VaultAlreadyBound))
        );
    }

    #[test]
    fn treasury_instance_renews_within_one_day_of_expiry() {
        let (env, treasury_id, client, _keys, _recipient, _token, _vault) =
            setup_treasury(1_000_0000000, 5_000_0000000);
        env.ledger().with_mut(|li| {
            li.sequence_number += BUMP_PERSISTENT_TTL - 18_400;
        });
        let before = env.as_contract(&treasury_id, || env.storage().instance().get_ttl());
        assert!(before > 17_280);
        assert!(before < MIN_PERSISTENT_TTL);

        client.update_policy(&1_000_0000000, &5_000_0000000);

        let after = env.as_contract(&treasury_id, || env.storage().instance().get_ttl());
        assert!(after >= BUMP_PERSISTENT_TTL - 1);
    }

    #[test]
    fn omnibus_and_treasury_end_to_end_sweep() {
        let env = Env::default();
        env.mock_all_auths();
        env.ledger().with_mut(|li| {
            li.timestamp = 1_797_800_000;
            li.sequence_number = 200_100;
        });
        let keys = gen_keys();
        let treasury_id = env.register(
            ClearMuxTreasury,
            (
                BytesN::from_array(&env, &keys.p256_pk),
                Bytes::from_slice(&env, &keys.pq_pk),
                1_000_0000000i128,
                10_000_0000000i128,
            ),
        );
        let operator = Address::generate(&env);
        let payer = Address::generate(&env);
        let payout_dest = Address::generate(&env);
        let sac = env.register_stellar_asset_contract_v2(Address::generate(&env));
        let token_id = sac.address();
        let sac_admin = token::StellarAssetClient::new(&env, &token_id);
        let token_client = token::TokenClient::new(&env, &token_id);

        let vault_id = env.register(ClearMuxOmnibus, (&treasury_id, &operator, &token_id));
        let treasury_client = ClearMuxTreasuryClient::new(&env, &treasury_id);
        treasury_client.bind_vault(&vault_id);
        let vault_client = ClearMuxOmnibusClient::new(&env, &vault_id);

        sac_admin.mint(&payer, &5_000_0000000);
        vault_client.register_sub_account(
            &101,
            &payout_dest,
            &(CORRIDOR_KES_MPESA as u32),
            &Symbol::new(&env, "KE_MPESA"),
        );

        let route = MuxRouteId::pack(101, CORRIDOR_KES_MPESA, 0).unwrap();
        let dest = MuxedAddress::new(vault_id.clone(), route);
        vault_client.settle_muxed(&payer, &token_id, &dest, &2_000_0000000, &1);

        let rem = vault_client.sweep_sub_account(&101, &token_id, &payout_dest, &1_250_0000000);
        assert_eq!(rem, 750_0000000);
        assert_eq!(token_client.balance(&payout_dest), 1_250_0000000);
        let _ = InvokerContractAuthEntry::Contract;
    }

    fn setup_treasury(
        pq_threshold: i128,
        daily_cap: i128,
    ) -> (
        Env,
        Address,
        ClearMuxTreasuryClient<'static>,
        SignerKeys,
        Address,
        Address,
        Address,
    ) {
        let env = Env::default();
        env.ledger().with_mut(|li| {
            li.timestamp = 1_797_800_000;
            li.sequence_number = 200_000;
        });
        let keys = gen_keys();
        let treasury_id = env.register(
            ClearMuxTreasury,
            (
                BytesN::from_array(&env, &keys.p256_pk),
                Bytes::from_slice(&env, &keys.pq_pk),
                pq_threshold,
                daily_cap,
            ),
        );
        let treasury_client = ClearMuxTreasuryClient::new(&env, &treasury_id);
        let recipient = Address::generate(&env);
        let dummy_token = Address::generate(&env);
        let dummy_vault = Address::generate(&env);

        env.mock_all_auths();
        treasury_client.bind_vault(&dummy_vault);
        treasury_client.allow_recipient(&recipient, &true);

        (
            env,
            treasury_id,
            treasury_client,
            keys,
            recipient,
            dummy_token,
            dummy_vault,
        )
    }

    fn sweep_ctx(
        env: &Env,
        vault: &Address,
        token: &Address,
        recipient: &Address,
        amount: i128,
    ) -> Vec<Context> {
        let args: Vec<Val> = vec![
            env,
            101u32.into_val(env),
            token.clone().into_val(env),
            recipient.clone().into_val(env),
            amount.into_val(env),
        ];
        vec![
            env,
            Context::Contract(ContractContext {
                contract: vault.clone(),
                fn_name: Symbol::new(env, "sweep_sub_account"),
                args,
            }),
        ]
    }

    #[test]
    fn split_transaction_smurfing_across_threshold_forces_ml_dsa_65() {
        let (env, treasury_id, treasury_client, keys, recipient, dummy_token, dummy_vault) =
            setup_treasury(1_000_0000000, 5_000_0000000);

        let p1 = [0x42u8; 32];
        let ctx1 = sweep_ctx(&env, &dummy_vault, &dummy_token, &recipient, 600_0000000);
        let r1 = env.try_invoke_contract_check_auth::<TreasuryError>(
            &treasury_id,
            &BytesN::from_array(&env, &p1),
            sign_bundle(&env, &keys, &p1, false).into_val(&env),
            &ctx1,
        );
        assert_eq!(r1, Ok(()));
        assert_eq!(treasury_client.get_policy().daily_spent, 600_0000000);

        // Second sub-threshold sweep crosses 1,000 XLM cumulative daily spend -> must block without ML-DSA-65.
        let p2 = [0x43u8; 32];
        let ctx2 = sweep_ctx(&env, &dummy_vault, &dummy_token, &recipient, 500_0000000);
        let r2_blocked = env.try_invoke_contract_check_auth::<TreasuryError>(
            &treasury_id,
            &BytesN::from_array(&env, &p2),
            sign_bundle(&env, &keys, &p2, false).into_val(&env),
            &ctx2,
        );
        assert_eq!(r2_blocked, Err(Ok(TreasuryError::PostQuantumCoSigRequired)));
        assert_eq!(treasury_client.get_policy().daily_spent, 600_0000000);

        // Attaching ML-DSA-65 clears the smurfing-guarded sweep and records cumulative daily spend.
        let r2_ok = env.try_invoke_contract_check_auth::<TreasuryError>(
            &treasury_id,
            &BytesN::from_array(&env, &p2),
            sign_bundle(&env, &keys, &p2, true).into_val(&env),
            &ctx2,
        );
        assert_eq!(r2_ok, Ok(()));
        assert_eq!(treasury_client.get_policy().daily_spent, 1_100_0000000);
    }

    #[test]
    fn daily_velocity_cap_resets_cleanly_on_next_utc_day() {
        let (env, treasury_id, treasury_client, keys, recipient, dummy_token, dummy_vault) =
            setup_treasury(1_000_0000000, 5_000_0000000);

        let p1 = [0x51u8; 32];
        let ctx_big = sweep_ctx(&env, &dummy_vault, &dummy_token, &recipient, 4_800_0000000);
        assert_eq!(
            env.try_invoke_contract_check_auth::<TreasuryError>(
                &treasury_id,
                &BytesN::from_array(&env, &p1),
                sign_bundle(&env, &keys, &p1, true).into_val(&env),
                &ctx_big,
            ),
            Ok(())
        );

        let p2 = [0x52u8; 32];
        let ctx_next = sweep_ctx(&env, &dummy_vault, &dummy_token, &recipient, 500_0000000);
        assert_eq!(
            env.try_invoke_contract_check_auth::<TreasuryError>(
                &treasury_id,
                &BytesN::from_array(&env, &p2),
                sign_bundle(&env, &keys, &p2, true).into_val(&env),
                &ctx_next,
            ),
            Err(Ok(TreasuryError::DailyCapExceeded))
        );

        // Advance clock by 24 hours to the next UTC day bucket.
        env.ledger().with_mut(|li| {
            li.timestamp += 86_400;
        });
        assert_eq!(treasury_client.get_policy().daily_spent, 0);

        let p3 = [0x53u8; 32];
        assert_eq!(
            env.try_invoke_contract_check_auth::<TreasuryError>(
                &treasury_id,
                &BytesN::from_array(&env, &p3),
                sign_bundle(&env, &keys, &p3, false).into_val(&env),
                &ctx_next,
            ),
            Ok(())
        );
        assert_eq!(treasury_client.get_policy().daily_spent, 500_0000000);
    }

    #[test]
    fn webauthn_missing_user_present_flag_and_short_auth_data_are_rejected() {
        let (env, treasury_id, _client, keys, recipient, dummy_token, dummy_vault) =
            setup_treasury(1_000_0000000, 5_000_0000000);
        let payload = [0x61u8; 32];
        let payload_bytes = BytesN::from_array(&env, &payload);
        let ctx = sweep_ctx(&env, &dummy_vault, &dummy_token, &recipient, 100_0000000);

        let mut short_sig = sign_bundle(&env, &keys, &payload, false);
        short_sig.authenticator_data = Bytes::from_slice(&env, &[0x05u8; 36]);
        assert_eq!(
            env.try_invoke_contract_check_auth::<TreasuryError>(
                &treasury_id,
                &payload_bytes,
                short_sig.into_val(&env),
                &ctx,
            ),
            Err(Ok(TreasuryError::InvalidAuthenticatorData))
        );

        // Valid P-256 signature over 37-byte authenticatorData with UP bit (0x01) cleared.
        let mut auth_no_up = [0u8; 37];
        auth_no_up[32] = 0x04;
        let b64_challenge = URL_SAFE_NO_PAD.encode(payload);
        let client_json_str = std::format!(
            r#"{{"type":"webauthn.get","challenge":"{}","origin":"https://clearmux.stellar.local"}}"#,
            b64_challenge
        );
        let client_json_bytes = client_json_str.as_bytes();
        let client_hash = Sha256::digest(client_json_bytes);
        let mut signed_buf = std::vec::Vec::with_capacity(69);
        signed_buf.extend_from_slice(&auth_no_up);
        signed_buf.extend_from_slice(&client_hash);
        let digest = Sha256::digest(&signed_buf);
        let sig: P256Sig = keys.p256_sk.sign_prehash(&digest).expect("sign");
        let low_s = sig.normalize_s().unwrap_or(sig);
        let raw_sig: [u8; 64] = low_s.to_bytes().into();

        let no_up_bundle = DualAuthSignature {
            authenticator_data: Bytes::from_slice(&env, &auth_no_up),
            client_data_json: Bytes::from_slice(&env, client_json_bytes),
            p256_sig: BytesN::from_array(&env, &raw_sig),
            ml_dsa_65_sig: None,
        };
        assert_eq!(
            env.try_invoke_contract_check_auth::<TreasuryError>(
                &treasury_id,
                &payload_bytes,
                no_up_bundle.into_val(&env),
                &ctx,
            ),
            Err(Ok(TreasuryError::InvalidAuthenticatorData))
        );
    }

    #[test]
    fn webauthn_challenge_mismatch_is_rejected() {
        let (env, treasury_id, _client, keys, recipient, dummy_token, dummy_vault) =
            setup_treasury(1_000_0000000, 5_000_0000000);
        let signed_payload = [0x11u8; 32];
        let actual_payload = [0x22u8; 32];
        let ctx = sweep_ctx(&env, &dummy_vault, &dummy_token, &recipient, 150_0000000);

        let sig_for_other = sign_bundle(&env, &keys, &signed_payload, false);
        assert_eq!(
            env.try_invoke_contract_check_auth::<TreasuryError>(
                &treasury_id,
                &BytesN::from_array(&env, &actual_payload),
                sig_for_other.into_val(&env),
                &ctx,
            ),
            Err(Ok(TreasuryError::WebAuthnChallengeMismatch))
        );
    }

    #[test]
    fn rogue_passkey_p256_signature_traps_in_host_verifier() {
        let (env, treasury_id, _client, _keys, recipient, dummy_token, dummy_vault) =
            setup_treasury(1_000_0000000, 5_000_0000000);
        let rogue_keys = gen_keys();
        let payload = [0x77u8; 32];
        let ctx = sweep_ctx(&env, &dummy_vault, &dummy_token, &recipient, 100_0000000);

        let rogue_sig = sign_bundle(&env, &rogue_keys, &payload, false);
        let res = env.try_invoke_contract_check_auth::<TreasuryError>(
            &treasury_id,
            &BytesN::from_array(&env, &payload),
            rogue_sig.into_val(&env),
            &ctx,
        );
        assert!(res.is_err());
    }

    #[test]
    fn ml_dsa_65_wrong_domain_context_and_invalid_length_are_rejected() {
        let (env, treasury_id, _client, keys, recipient, dummy_token, dummy_vault) =
            setup_treasury(1_000_0000000, 5_000_0000000);
        let payload = [0x88u8; 32];
        let payload_bytes = BytesN::from_array(&env, &payload);
        let ctx = sweep_ctx(&env, &dummy_vault, &dummy_token, &recipient, 1_500_0000000);

        // Valid ML-DSA-65 signature signed under the wrong domain-separation context string.
        let mut wrong_ctx_bundle = sign_bundle(&env, &keys, &payload, false);
        let wrong_ctx_pq = keys
            .pq_sk
            .try_sign(&payload, b"WRONG-DOMAIN-CTX")
            .expect("ml-dsa-65 sign");
        wrong_ctx_bundle.ml_dsa_65_sig = Some(Bytes::from_slice(&env, &wrong_ctx_pq));
        let r_ctx = env.try_invoke_contract_check_auth::<TreasuryError>(
            &treasury_id,
            &payload_bytes,
            wrong_ctx_bundle.into_val(&env),
            &ctx,
        );
        assert!(r_ctx.is_err());

        // Truncated 3,308-byte PQ signature rejected before host verification.
        let mut short_pq_bundle = sign_bundle(&env, &keys, &payload, false);
        short_pq_bundle.ml_dsa_65_sig = Some(Bytes::from_slice(&env, &[0u8; 3308]));
        let r_len = env.try_invoke_contract_check_auth::<TreasuryError>(
            &treasury_id,
            &payload_bytes,
            short_pq_bundle.into_val(&env),
            &ctx,
        );
        assert_eq!(r_len, Err(Ok(TreasuryError::InvalidPqSignatureLength)));
    }

    #[test]
    fn admin_and_non_sweep_contexts_always_require_ml_dsa_65() {
        let (env, treasury_id, _client, keys, _recipient, _dummy_token, dummy_vault) =
            setup_treasury(1_000_0000000, 5_000_0000000);
        let payload = [0x99u8; 32];
        let payload_bytes = BytesN::from_array(&env, &payload);

        let admin_ctx = vec![
            &env,
            Context::Contract(ContractContext {
                contract: dummy_vault,
                fn_name: Symbol::new(&env, "register_sub_account"),
                args: vec![&env],
            }),
        ];

        assert_eq!(
            env.try_invoke_contract_check_auth::<TreasuryError>(
                &treasury_id,
                &payload_bytes,
                sign_bundle(&env, &keys, &payload, false).into_val(&env),
                &admin_ctx,
            ),
            Err(Ok(TreasuryError::PostQuantumCoSigRequired))
        );
        assert_eq!(
            env.try_invoke_contract_check_auth::<TreasuryError>(
                &treasury_id,
                &payload_bytes,
                sign_bundle(&env, &keys, &payload, true).into_val(&env),
                &admin_ctx,
            ),
            Ok(())
        );
    }

    #[test]
    fn update_policy_bounds_and_recipient_revocation_enforced() {
        let (env, treasury_id, treasury_client, keys, recipient, dummy_token, dummy_vault) =
            setup_treasury(1_000_0000000, 5_000_0000000);

        assert_eq!(
            treasury_client.try_update_policy(&0, &1_000_0000000),
            Err(Ok(TreasuryError::InvalidPolicy))
        );
        assert_eq!(
            treasury_client.try_update_policy(&2_000_0000000, &1_000_0000000),
            Err(Ok(TreasuryError::InvalidPolicy))
        );

        treasury_client.update_policy(&2_000_0000000, &20_000_0000000);
        let policy = treasury_client.get_policy();
        assert_eq!(policy.pq_threshold, 2_000_0000000);
        assert_eq!(policy.daily_cap, 20_000_0000000);
        assert_eq!(treasury_client.get_ml_dsa_65_pubkey().len(), ML_DSA_65_PK_LEN);

        // Revoking recipient immediately blocks sweeps even with valid dual-curve signatures.
        treasury_client.allow_recipient(&recipient, &false);
        assert!(!treasury_client.is_recipient_allowed(&recipient));

        let payload = [0xAAu8; 32];
        let ctx = sweep_ctx(&env, &dummy_vault, &dummy_token, &recipient, 100_0000000);
        assert_eq!(
            env.try_invoke_contract_check_auth::<TreasuryError>(
                &treasury_id,
                &BytesN::from_array(&env, &payload),
                sign_bundle(&env, &keys, &payload, true).into_val(&env),
                &ctx,
            ),
            Err(Ok(TreasuryError::RecipientNotAllowlisted))
        );
    }
}
