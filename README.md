# ClearMux

Omnibus `CAP-0084` W-address settlement vault, self-service misrouted deposit quarantine, and dual-curve WebAuthn `secp256r1` + `CAP-0087` NIST FIPS-204 `ML-DSA-65` smart treasury built for Stellar Soroban (Protocol 30).

- Console URL: https://cultonochieng.github.io/clearmux/
- Testnet contract IDs, Wasm hashes, and proof transactions: see the generated deployment section below

## Who ClearMux is built for

SEP-24 and SEP-31 payment anchors, exchanges, cross-border remittance desks (such as `KES_MPESA`, `EUR_SEPA`, `USD_FEDWIRE`, and `NGN_NIP`), and tokenized RWA custodians on Stellar pool thousands of customer deposits into one shared omnibus vault instead of deploying one contract per user. Moving that pattern onto Soroban breaks when a customer mistypes a routing tag or pays an expired quote, stranding funds in an unattributed contract balance until support investigates, while per-user smart contracts accumulate unbounded State Archival rent. ClearMux solves both sides of the institutional settlement loop in one Protocol 30 system: inbound `CAP-0084` `W...` deposit routing with self-service quarantine refunds (`clearmux_omnibus`) governed by an outbound `CAP-0087` `ML-DSA-65` + WebAuthn `secp256r1` smart treasury (`clearmux_treasury`).

## Why ClearMux exists

Classic Stellar anchors and exchanges relied on a single `G...` omnibus account paired with `MEMO_ID` or `M...` muxed addresses to attribute millions of customer deposits. Replicating that workflow on Soroban (`C...` contracts) exposed three concrete failure modes:

1. Deploying one smart contract per customer multiplies persistent ledger entries under Soroban State Archival. Payout batches abort whenever an archived entry is touched without pre-simulated `RestoreFootprintOp` handling.
2. SEP-41 token contracts (including the Stellar Asset Contract) intentionally omit ERC-777 receiver callbacks. Protocol 30's `CAP-0084` (`W...` muxed contract addresses) propagates a 64-bit routing ID into transfer events, yet leaves vaults with no built-in way to reject mistyped routing IDs, isolate orphaned transfers, or reconcile unsolicited direct SAC pushes.
3. Server-side hot Ed25519 keys on treasury boxes remain single points of compromise. Institutional custodians need hardware biometric sign-off (`secp256r1`) for routine corridor payouts paired with post-quantum authorization (`CAP-0087` `ML-DSA-65`) above policy thresholds.

## Architecture

ClearMux splits those responsibilities across three `#![no_std]` Rust crates (`soroban-sdk 30.0.0`, `wasm32v1-none`) plus a Rust pre-flight CLI and React/TypeScript operator console.

### 1. CRC8-guarded CAP-0084 routing codec (`crates/mux-id`)

Every 64-bit routing ID embedded inside a 69-character `W...` StrKey (SEP-23 version byte `0xb0`) packs four big-endian fields:

- Bits `63..48`: `sub_account_id` (`1..=65535`, zero rejected)
- Bits `47..40`: `corridor` (`1 = KES_MPESA`, `2 = EUR_SEPA`, `3 = USD_FEDWIRE`, `4 = NGN_NIP`, `5 = RWA_TBILL`)
- Bits `39..8`: `expiry_epoch_sec` (`0` for evergreen rails, non-zero Unix second quote deadlines)
- Bits `7..0`: `CRC-8/ATM` (polynomial `0x07`, init `0x5A`) over the top 7 bytes so all-zero IDs and any single-bit routing flip fail validation on-chain

### 2. Omnibus settlement vault and quarantine ledger (`contracts/omnibus-vault`)

`clearmux_omnibus` (20,001 bytes optimized Wasm) enforces the balance-sheet equation `SAC.balance(vault) == total_sub_ledgers + total_quarantined` across two deposit paths:

- Atomic `settle_muxed`: validates non-zero amount, contract destination match, and a `Temporary` storage replay nonce `(payer, client_nonce)`. It pulls funds through the SEP-41 token client using the caller's `MuxedAddress` so canonical `CAP-0084` `to_muxed_id` transfer events emit on-chain, then checks the packed routing ID. Valid deposits credit `SubBalance(sub_account_id, token)` and bump `Persistent` TTL watermarks. Bare `C...` deposits, CRC8 mismatches, corridor mismatches, inactive sub-accounts, or expired windows never vanish into limbo: the contract mints a numbered `QuarantineTicket` that the original depositor can refund via `reclaim_quarantined` (even when the vault is paused) or correct in place via `reattribute_quarantined` with zero support tickets.
- Direct push reconciliation (`reconcile_direct_push`): if a legacy wallet calls `SAC.transfer` directly against the vault outside `settle_muxed`, `get_accounting_snapshot` flags the exact `unattributed_delta = sac_balance - (sub_ledgers + quarantined)`. The operator books a selected amount no larger than that surplus, so separate pushes can be credited to their own depositors. The token must be on the vault's treasury-controlled allowlist.

### 3. WebAuthn P-256 + CAP-0087 ML-DSA-65 smart treasury (`contracts/pq-treasury`)

`clearmux_treasury` (13,028 bytes optimized Wasm) implements Soroban's `CustomAccountInterface` (`__check_auth`) and acts as `clearmux_omnibus`'s sole `treasury` authority:

- Every invocation verifies a FIDO2/WebAuthn `secp256r1` assertion (`authenticatorData` minimum 37-byte length and User Present bit, exact base64url `signature_payload` challenge match inside `clientDataJSON`, and Stellar Core's `env.crypto().secp256r1_verify`).
- Context inspection parses `auth_contexts` directly: `sweep_sub_account` checks the recipient against a `Persistent` allowlist (`TreasuryError #7`) and enforces a `Temporary` UTC-day velocity counter (`TreasuryError #9`).
- The passkey-only sweep path is limited to `sweep_sub_account` calls originating from the vault address bound once with `bind_vault`; other contract calls and callers need the post-quantum co-signature.
- Any single sweep at or above `pq_threshold` (`1,000.00 XLM`), any cumulative same-day spend crossing `pq_threshold` (blocking split-transaction smurfing), or any admin call (`bind_vault`, `register_sub_account`, `allow_recipient`, `set_token_allowed`, `update_policy`) requires a 3,309-byte NIST FIPS-204 `ML-DSA-65` co-signature verified by Stellar Core's Protocol 30 host function `env.crypto().ml_dsa_65_verify` under domain-separation context `CLEARMUX-PQ-V1` (rejecting omissions with `TreasuryError #10`).
- Storing the 1,952-byte `ML-DSA-65` public key once in `Instance` storage at deployment instead of repeating it in every authorization credential reduces per-transaction XDR payload size by 37%.

### 4. State-Archival TTL tiering and pre-flight CLI (`crates/clearmux-cli`)

Replay nonces and daily velocity counters live strictly in `Temporary` storage so expired windows drop off ledger without rent accumulation. Active sub-account records, balances, and quarantine tickets live in `Persistent` storage; writes renew entries to about 30 days when fewer than about 29 days remain. `bump_vault_ttl` and `clearmux-cli preflight-ttl` support explicit renewal and inspection.

## Browser cryptography and signing disclosure

The console creates a visitor-owned pair of testnet contracts from the Wasm hashes in the proof bundle, binds the vault to its treasury, and seeds a sample sub-account. This creates real testnet transactions and requires a browser session with Web Crypto; it uses only testnet XLM.

The Dual-Curve Treasury tab generates fresh P-256 and ML-DSA-65 signing keys in the browser for that sandbox. The private key bytes stay in component memory for the current page session: they are not stored in the repository, proof JSON, browser storage, or sent to a service. Sweep simulations sign a WebAuthn-shaped P-256 assertion and, when policy requires it, a 3,309-byte FIPS-204 ML-DSA-65 signature, then ask Testnet RPC to execute `__check_auth` and the host verification functions.

An earlier deployment published fixed demo signing seeds for its treasury. Those seeds are gone from the proof files and the console source, and they have no authority over the contracts listed below, which were deployed with keys generated at deploy time and kept off the repository.

<!-- GENERATED_TESTNET_DEPLOYMENT_START -->

## Verified Protocol 30 Testnet deployment

These IDs, hashes, and transactions were generated by the latest `scripts/prove_testnet.mjs` run.

| Artifact | Value |
| :--- | :--- |
| `clearmux_omnibus` Contract ID | [`CAF7BSJAUIPNUCLQ5ZHSVC5M44REGDWZYZO6LYBWQ2HCCJBVTY4RYMC3`](https://stellar.expert/explorer/testnet/contract/CAF7BSJAUIPNUCLQ5ZHSVC5M44REGDWZYZO6LYBWQ2HCCJBVTY4RYMC3) |
| `clearmux_omnibus.wasm` SHA-256 | `b303a2d3b19525a2560ff3f011130de07cfdae961e9918a3674f37016d3d079c` (20001 bytes) |
| `clearmux_treasury` Contract ID | [`CCF7XD55D4SI6GYSIJ2DBQMZ3TNZ3LHYG4F6GELXQO6A66OFGNURRC5N`](https://stellar.expert/explorer/testnet/contract/CCF7XD55D4SI6GYSIJ2DBQMZ3TNZ3LHYG4F6GELXQO6A66OFGNURRC5N) |
| `clearmux_treasury.wasm` SHA-256 | `04accda01064b1ecd060050677853b7ffa7a6b7d11867f2882a4113fcfb57c59` (13028 bytes) |
| Native XLM SAC (Testnet) | `CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC` |
| Sample valid `KES_MPESA` W-address | `WAF7BSJAUIPNUCLQ5ZHSVC5M44REGDWZYZO6LYBWQ2HCCJBVTY4RYADFAEAAAAAAM62UE` |
| Sample tampered CRC8 W-address | `WAF7BSJAUIPNUCLQ5ZHSVC5M44REGDWZYZO6LYBWQ2HCCJBVTY4RYADFAEAAAAIAM6CXK` |

### Confirmed Testnet proof transactions

| Flow | Auth / Primitive | Ledger | Transaction |
| :--- | :--- | ---: | :--- |
| Register Sub-Account #101 (KES_MPESA) | WebAuthn P-256 + ML-DSA-65 | `6400426` | [`cbe80763...`](https://stellar.expert/explorer/testnet/tx/cbe80763579aa5c94fb0f7dea10b7edb8e9c1c5a60f40616cdd7c0a926d2f81c) |
| CAP-0084 W-Address Settlement (4,000 XLM) | CAP-0084 W-Address | `6400431` | [`ac9574b6...`](https://stellar.expert/explorer/testnet/tx/ac9574b61d9b18e1355d2497565140ea4c5339bfc0f875b17ff68d87160269a0) |
| Mistyped W-Address Quarantine (125 XLM) | Self-Service Quarantine | `6400435` | [`ce4d4141...`](https://stellar.expert/explorer/testnet/tx/ce4d41413eb494682656d61c51568731f57a0cc7cb6dc579bfd4c726c5b01a64) |
| Self-Service Quarantine Refund (Ticket #1) | Self-Service Quarantine | `6400439` | [`8b639198...`](https://stellar.expert/explorer/testnet/tx/8b63919810be02e080ffcdca08a15b55afc4280038af605e442639ff38357143) |
| Routine Corridor Sweep (200 XLM) | WebAuthn P-256 | `6400442` | [`32d6cae0...`](https://stellar.expert/explorer/testnet/tx/32d6cae00d8fb7b88bc4fbdc01d1db598e960845de97f26866ead6eaaf4e11aa) |
| High-Value Institutional Sweep (1,250 XLM) | WebAuthn P-256 + ML-DSA-65 | `6400444` | [`d46ee394...`](https://stellar.expert/explorer/testnet/tx/d46ee39440439335ef80f31e98e76d8577e68c834583c7c8d2870be338304d6b) |
| State-Archival TTL Watermark Bump | CAP-0084 W-Address | `6400445` | [`9b6d4ed6...`](https://stellar.expert/explorer/testnet/tx/9b6d4ed642d17519ef4655b350b8e5792abe0731feaa4ed5b22e3ba866349814) |

The proof bundle is stored in [deployments/testnet.proof.json](deployments/testnet.proof.json).

<!-- GENERATED_TESTNET_DEPLOYMENT_END -->

## Build, test, and verify locally

The repository includes [rust-toolchain.toml](rust-toolchain.toml), which automatically selects stable Rust (`1.94+`) and the `wasm32v1-none` target under `rustup`. Node `20+` is required for the console and proof replay script, and `stellar-cli 30.1+` is only needed if you rebuild Wasm artifacts locally.

If your machine does not have the Wasm target or Protocol 30 CLI installed yet:

```bash
rustup target add wasm32v1-none
cargo install --locked stellar-cli --version 30.1.0
```

Run the full 42-test suite (37 Rust unit, cross-contract, and adversarial security tests plus 5 Vitest codec, signing, and UI tests) and inspect live Testnet state:

```bash
# 1. Run all 37 Rust tests (mux-id codec, omnibus quarantine & pause invariants,
#    split-tx smurfing, WebAuthn UP/challenge checks, and live P-256 + ML-DSA-65 __check_auth)
cargo test --workspace

# 2. Build optimized Protocol 30 Wasm contracts and verify deterministic SHA-256 digests
stellar contract build
sha256sum target/wasm32v1-none/release/clearmux_omnibus.wasm \
          target/wasm32v1-none/release/clearmux_treasury.wasm

# 3. Decode a live CAP-0084 W-address and query Testnet TTL headroom
cargo run -p clearmux-cli -- decode-w WAF7BSJAUIPNUCLQ5ZHSVC5M44REGDWZYZO6LYBWQ2HCCJBVTY4RYADFAEAAAAAAM62UE
cargo run -p clearmux-cli -- preflight-ttl \
  --omnibus CAF7BSJAUIPNUCLQ5ZHSVC5M44REGDWZYZO6LYBWQ2HCCJBVTY4RYMC3 \
  --treasury CCF7XD55D4SI6GYSIJ2DBQMZ3TNZ3LHYG4F6GELXQO6A66OFGNURRC5N

# 4. Run the 5 Vitest frontend tests and start the operator console locally
npm --prefix web ci
npm --prefix web test
npm --prefix web run dev
```

To deploy a fresh independent copy of both contracts and replay all 7 proof transactions on Stellar Testnet:

```bash
stellar contract build
node scripts/prove_testnet.mjs
```

This sends real Testnet transactions. It generates fresh account and treasury signing keys and writes them to a timestamped `~/.config/clearmux/testnet-keys-*.json` file with mode `0600`; keep that file private and do not commit it. The script updates both proof JSON files and the generated deployment section in this README.

## License

MIT. See [LICENSE](LICENSE).
