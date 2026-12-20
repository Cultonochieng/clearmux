# ClearMux

Omnibus `CAP-0084` W-address settlement vault, self-service misrouted deposit quarantine, and dual-curve WebAuthn `secp256r1` + `CAP-0087` NIST FIPS-204 `ML-DSA-65` smart treasury built for Stellar Soroban (Protocol 30).

- Live operator console (connected to Protocol 30 Testnet RPC): https://cultonochieng.github.io/clearmux/
- Omnibus vault (`clearmux_omnibus`): [`CB2RWLLFOSUXU3AWDI7FBQ27RXPPQR4KRSZKDI2XF7CEAWGODXC4WQFJ`](https://stellar.expert/explorer/testnet/contract/CB2RWLLFOSUXU3AWDI7FBQ27RXPPQR4KRSZKDI2XF7CEAWGODXC4WQFJ)
- Dual-curve treasury (`clearmux_treasury`): [`CB5VCUE3K6YBT4Z2GJOCV53YKZMBVLNK3USK4LUXO2XOVZHNK2NCY7VU`](https://stellar.expert/explorer/testnet/contract/CB5VCUE3K6YBT4Z2GJOCV53YKZMBVLNK3USK4LUXO2XOVZHNK2NCY7VU)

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

`clearmux_omnibus` (19,024 bytes optimized Wasm) enforces the balance-sheet equation `SAC.balance(vault) == total_sub_ledgers + total_quarantined` across two deposit paths:

- Atomic `settle_muxed`: validates non-zero amount, contract destination match, and a `Temporary` storage replay nonce `(payer, client_nonce)`. It pulls funds through the SEP-41 token client using the caller's `MuxedAddress` so canonical `CAP-0084` `to_muxed_id` transfer events emit on-chain, then checks the packed routing ID. Valid deposits credit `SubBalance(sub_account_id, token)` and bump `Persistent` TTL watermarks. Bare `C...` deposits, CRC8 mismatches, corridor mismatches, inactive sub-accounts, or expired windows never vanish into limbo: the contract mints a numbered `QuarantineTicket` that the original depositor can refund via `reclaim_quarantined` (even when the vault is paused) or correct in place via `reattribute_quarantined` with zero support tickets.
- Direct push reconciliation (`reconcile_direct_push`): if a legacy wallet calls `SAC.transfer` directly against the vault outside `settle_muxed`, `get_accounting_snapshot` flags the exact `unattributed_delta = sac_balance - (sub_ledgers + quarantined)`. The operator then books that surplus through the same clearance and quarantine rules.

### 3. WebAuthn P-256 + CAP-0087 ML-DSA-65 smart treasury (`contracts/pq-treasury`)

`clearmux_treasury` (12,475 bytes optimized Wasm) implements Soroban's `CustomAccountInterface` (`__check_auth`) and acts as `clearmux_omnibus`'s sole `treasury` authority:

- Every invocation verifies a FIDO2/WebAuthn `secp256r1` assertion (`authenticatorData` minimum 37-byte length and User Present bit, exact base64url `signature_payload` challenge match inside `clientDataJSON`, and Stellar Core's `env.crypto().secp256r1_verify`).
- Context inspection parses `auth_contexts` directly: `sweep_sub_account` checks the recipient against a `Persistent` allowlist (`TreasuryError #7`) and enforces a `Temporary` UTC-day velocity counter (`TreasuryError #9`).
- Any single sweep at or above `pq_threshold` (`1,000.00 XLM`), any cumulative same-day spend crossing `pq_threshold` (blocking split-transaction smurfing), or any admin call (`register_sub_account`, `allow_recipient`, `update_policy`) requires a 3,309-byte NIST FIPS-204 `ML-DSA-65` co-signature verified by Stellar Core's Protocol 30 host function `env.crypto().ml_dsa_65_verify` under domain-separation context `CLEARMUX-PQ-V1` (rejecting omissions with `TreasuryError #10`).
- Storing the 1,952-byte `ML-DSA-65` public key once in `Instance` storage at deployment instead of repeating it in every authorization credential reduces per-transaction XDR payload size by 37%.

### 4. State-Archival TTL tiering and pre-flight CLI (`crates/clearmux-cli`)

Replay nonces and daily velocity counters live strictly in `Temporary` storage so expired windows drop off ledger without rent accumulation. Active sub-account records, balances, and quarantine tickets live in `Persistent` storage and extend their TTL automatically on every write, backed by `bump_vault_ttl` and `clearmux-cli preflight-ttl`.

## Browser cryptography and signing disclosure

Every signature and policy check in the live operator console (`https://cultonochieng.github.io/clearmux/`) executes real cryptography against Stellar Protocol 30 Testnet RPC (`https://soroban-testnet.stellar.org`). Nothing in the verdict path is mocked or hard-coded.

On the Dual-Curve Treasury tab, clicking any sweep preset constructs a real `sweep_sub_account` transaction, runs a recording `simulateTransaction` call to fetch the exact 32-byte Soroban `signature_payload` challenge, signs a real WebAuthn `authenticatorData || SHA-256(clientDataJSON)` digest client-side with `@noble/curves/p256` (low-S compact `secp256r1`), and (when post-quantum co-signing is selected) computes a real 3,309-byte NIST FIPS-204 `ML-DSA-65` signature client-side with `@noble/post-quantum` under context `CLEARMUX-PQ-V1`. The console then submits the signed `SorobanAuthorizationEntry` in enforcing `simulateTransaction` mode so Stellar Testnet Core executes `__check_auth`, `secp256r1_verify`, and `ml_dsa_65_verify` on-chain and returns the real host outcome.

To let any reviewer test the already-deployed `clearmux_treasury` contract (`CB5VCUE...`) directly in the browser without first deploying a fresh contract bound to their own YubiKey or TouchID device, the console derives the deterministic Testnet demo P-256 and ML-DSA-65 keypairs registered in that Testnet contract's `Instance` storage (matching `scripts/prove_testnet.mjs`). On the Omnibus tab, the interactive Testnet runner generates a fresh ephemeral Stellar `Keypair`, funds it through Testnet Friendbot, and submits real state-changing `settle_muxed` and `reclaim_quarantined` transactions on-chain.

## Verified Protocol 30 Testnet deployment

All contracts below were compiled with `stellar 30.1.0` (`wasm32v1-none`) and verified on `https://soroban-testnet.stellar.org` (Protocol 30):

| Artifact | Value |
| :--- | :--- |
| `clearmux_omnibus` Contract ID | [`CB2RWLLFOSUXU3AWDI7FBQ27RXPPQR4KRSZKDI2XF7CEAWGODXC4WQFJ`](https://stellar.expert/explorer/testnet/contract/CB2RWLLFOSUXU3AWDI7FBQ27RXPPQR4KRSZKDI2XF7CEAWGODXC4WQFJ) |
| `clearmux_omnibus.wasm` SHA-256 | `8c3386d3b9cd74756a2fb4a50bc543f71a200adaccd5bc3519dbcc9b4ec86154` (19,024 bytes) |
| `clearmux_treasury` Contract ID | [`CB5VCUE3K6YBT4Z2GJOCV53YKZMBVLNK3USK4LUXO2XOVZHNK2NCY7VU`](https://stellar.expert/explorer/testnet/contract/CB5VCUE3K6YBT4Z2GJOCV53YKZMBVLNK3USK4LUXO2XOVZHNK2NCY7VU) |
| `clearmux_treasury.wasm` SHA-256 | `59e5eba6fda9ef50775bc635eb37481bacd11d91f56ef8b77f7479e658973afa` (12,475 bytes) |
| Native XLM SAC (Testnet) | `CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC` |
| Sample valid `KES_MPESA` W-address | `WB2RWLLFOSUXU3AWDI7FBQ27RXPPQR4KRSZKDI2XF7CEAWGODXC4WADFAEAAAAAAM77QI` |
| Sample tampered CRC8 W-address | `WB2RWLLFOSUXU3AWDI7FBQ27RXPPQR4KRSZKDI2XF7CEAWGODXC4WADFAEAAAAIAM7HTG` |

### Confirmed Testnet proof transactions

| Flow | Auth / Primitive | Ledger | Transaction |
| :--- | :--- | ---: | :--- |
| Register Sub-Account #101 (`KES_MPESA`) | WebAuthn P-256 + ML-DSA-65 | `6349387` | [`a27cc84e...`](https://stellar.expert/explorer/testnet/tx/a27cc84eaa0e1b7697356cbfe5f23464c167fc8bef7513e3aa876957dd200a97) |
| Valid `W...` deposit (`4,000.00 XLM` -> Cleared) | CAP-0084 `MuxedAddress` | `6349410` | [`e3105be2...`](https://stellar.expert/explorer/testnet/tx/e3105be271eb569e1efe183a368604ca4819e2bd6f1a75665fe378d213a2d85b) |
| Tampered `W...` deposit (`125.00 XLM` -> Ticket #1) | CRC8 Quarantine | `6349418` | [`d0c4b5b5...`](https://stellar.expert/explorer/testnet/tx/d0c4b5b5b768d62c84ad8bbf38d8c5c22f3fe6e672b902f59392b8fed44990d8) |
| Self-service `reclaim_quarantined(1)` (`125.00 XLM`) | Atomic depositor refund | `6349424` | [`f2c43f9b...`](https://stellar.expert/explorer/testnet/tx/f2c43f9b6e898dc96da4b3fc808f71462efb73317d39a537adf0687794a0be89) |
| Routine sweep (`200.00 XLM` < `1,000` threshold) | WebAuthn P-256 only | `6349438` | [`af5350bd...`](https://stellar.expert/explorer/testnet/tx/af5350bd93861fede4aaabbc04976717d16afb9e74d0e694de9cf8a7d341b44b) |
| Institutional sweep (`1,250.00 XLM` >= `1,000` threshold) | WebAuthn P-256 + ML-DSA-65 | `6349470` | [`7f11da79...`](https://stellar.expert/explorer/testnet/tx/7f11da79cd90f606345b9d9792522ed79a7325ba29b1f6c50171f11d71fd6641) |
| State-Archival TTL extension (`bump_vault_ttl`) | Persistent TTL bump | `6349471` | [`f1b05e3c...`](https://stellar.expert/explorer/testnet/tx/f1b05e3cc8db9efc4df383f6f6bae64d33d0bc2276f87c8fd1c4e3583e58c299) |

Full deployment metadata is stored in [deployments/testnet.proof.json](deployments/testnet.proof.json).

## Build, test, and verify locally

The repository includes [rust-toolchain.toml](rust-toolchain.toml), which automatically selects stable Rust (`1.94+`) and the `wasm32v1-none` target under `rustup`. Node `20+` is required for the console and proof replay script, and `stellar-cli 30.1+` is only needed if you rebuild Wasm artifacts locally.

If your machine does not have the Wasm target or Protocol 30 CLI installed yet:

```bash
rustup target add wasm32v1-none
cargo install --locked stellar-cli --version 30.1.0
```

Run the full 34-test suite (30 Rust unit, cross-contract, and adversarial security tests plus 4 Vitest codec and UI tests) and inspect live Testnet state:

```bash
# 1. Run all 30 Rust tests (mux-id codec, omnibus quarantine & pause invariants,
#    split-tx smurfing, WebAuthn UP/challenge checks, and live P-256 + ML-DSA-65 __check_auth)
cargo test --workspace

# 2. Build optimized Protocol 30 Wasm contracts and verify deterministic SHA-256 digests
stellar contract build
sha256sum target/wasm32v1-none/release/clearmux_omnibus.wasm \
          target/wasm32v1-none/release/clearmux_treasury.wasm

# 3. Decode a live CAP-0084 W-address and query Testnet TTL headroom
cargo run -p clearmux-cli -- decode-w WB2RWLLFOSUXU3AWDI7FBQ27RXPPQR4KRSZKDI2XF7CEAWGODXC4WADFAEAAAAAAM77QI
cargo run -p clearmux-cli -- preflight-ttl \
  --omnibus CB2RWLLFOSUXU3AWDI7FBQ27RXPPQR4KRSZKDI2XF7CEAWGODXC4WQFJ \
  --treasury CB5VCUE3K6YBT4Z2GJOCV53YKZMBVLNK3USK4LUXO2XOVZHNK2NCY7VU

# 4. Run the 4 Vitest frontend tests and start the operator console locally
npm --prefix web ci
npm --prefix web test
npm --prefix web run dev
```

To deploy a fresh independent copy of both contracts and replay all 7 proof transactions on Stellar Testnet:

```bash
node scripts/prove_testnet.mjs
```

## License

MIT. See [LICENSE](LICENSE).
