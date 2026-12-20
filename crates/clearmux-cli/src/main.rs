use base64::engine::general_purpose::STANDARD;
use base64::Engine as _;
use clap::{Parser, Subcommand};
use clearmux_mux_id::{
    corridor_name, decode_c_strkey, decode_w_strkey, encode_c_strkey, encode_w_strkey, MuxRouteId,
    CORRIDOR_EUR_SEPA, CORRIDOR_KES_MPESA, CORRIDOR_NGN_NIP, CORRIDOR_RWA_TBILL,
    CORRIDOR_USD_FEDWIRE,
};
use serde_json::{json, Value};

#[derive(Parser)]
#[command(name = "clearmux-cli")]
#[command(about = "CAP-0084 W-address codec and Soroban State-Archival TTL pre-flight CLI")]
struct Cli {
    #[command(subcommand)]
    command: Commands,
}

#[derive(Subcommand)]
enum Commands {
    /// Encode a C... contract ID and routing metadata into a CRC8-guarded W... CAP-0084 address.
    EncodeW {
        #[arg(long)]
        contract: String,
        #[arg(long)]
        sub_account: u16,
        #[arg(long, default_value = "KES_MPESA")]
        corridor: String,
        #[arg(long, default_value_t = 0)]
        expiry: u32,
    },
    /// Decode a W... CAP-0084 address and verify both StrKey CRC16 and routing CRC8 checksums.
    DecodeW {
        address: String,
    },
    /// Query live Soroban RPC for contract instance TTL and State-Archival headroom.
    PreflightTtl {
        #[arg(long, default_value = "https://soroban-testnet.stellar.org")]
        rpc_url: String,
        #[arg(long)]
        omnibus: String,
        #[arg(long)]
        treasury: Option<String>,
    },
}

fn parse_corridor(raw: &str) -> Result<u8, String> {
    if let Ok(num) = raw.parse::<u8>() {
        if num == 0 {
            return Err("corridor code must be 1..=255".into());
        }
        return Ok(num);
    }
    match raw.to_ascii_uppercase().as_str() {
        "KES_MPESA" | "MPESA" | "KE" => Ok(CORRIDOR_KES_MPESA),
        "EUR_SEPA" | "SEPA" | "EU" => Ok(CORRIDOR_EUR_SEPA),
        "USD_FEDWIRE" | "FEDWIRE" | "US" => Ok(CORRIDOR_USD_FEDWIRE),
        "NGN_NIP" | "NIP" | "NG" => Ok(CORRIDOR_NGN_NIP),
        "RWA_TBILL" | "RWA" => Ok(CORRIDOR_RWA_TBILL),
        other => Err(format!("unknown corridor '{other}' (use KES_MPESA, EUR_SEPA, USD_FEDWIRE, NGN_NIP, RWA_TBILL, or 1..255)")),
    }
}

/// Minimal XDR LedgerKey for CONTRACT_DATA(ContractInstance) so preflight-ttl runs with zero heavy XDR crates.
fn encode_contract_instance_ledger_key_b64(contract_bytes: &[u8; 32]) -> String {
    // LedgerEntryType::CONTRACT_DATA = 6 (4 bytes BE)
    // SCAddress::SC_ADDRESS_TYPE_CONTRACT = 1 (4 bytes BE) + 32-byte hash
    // SCVal::SCV_LEDGER_KEY_CONTRACT_INSTANCE = 20 (4 bytes BE)
    // ContractDataDurability::PERSISTENT = 1 (4 bytes BE)
    let mut xdr = Vec::with_capacity(48);
    xdr.extend_from_slice(&6u32.to_be_bytes());
    xdr.extend_from_slice(&1u32.to_be_bytes());
    xdr.extend_from_slice(contract_bytes);
    xdr.extend_from_slice(&20u32.to_be_bytes());
    xdr.extend_from_slice(&1u32.to_be_bytes());
    STANDARD.encode(&xdr)
}

use std::process::Command;

fn rpc_post(url: &str, method: &str, params: Value) -> Result<Value, String> {
    let body = json!({
        "jsonrpc": "2.0",
        "id": 1,
        "method": method,
        "params": params
    })
    .to_string();
    let output = Command::new("curl")
        .args(["-4", "-fsSL", "-X", "POST", "-H", "Content-Type: application/json", "-d", &body, url])
        .output()
        .map_err(|e| format!("failed to invoke curl: {e}"))?;
    if !output.status.success() {
        return Err(format!(
            "RPC HTTP error: {}",
            String::from_utf8_lossy(&output.stderr).trim()
        ));
    }
    let resp: Value = serde_json::from_slice(&output.stdout)
        .map_err(|e| format!("RPC JSON decode error: {e}"))?;
    if let Some(err) = resp.get("error") {
        return Err(format!("RPC error: {err}"));
    }
    resp.get("result")
        .cloned()
        .ok_or_else(|| "missing result in RPC response".into())
}

fn main() {
    let cli = Cli::parse();
    let res = match cli.command {
        Commands::EncodeW {
            contract,
            sub_account,
            corridor,
            expiry,
        } => (|| -> Result<(), String> {
            let c_bytes = decode_c_strkey(contract.as_bytes())
                .map_err(|e| format!("invalid C-address: {e:?}"))?;
            let corridor_code = parse_corridor(&corridor)?;
            let raw_id = MuxRouteId::pack(sub_account, corridor_code, expiry)
                .map_err(|e| format!("invalid routing params: {e:?}"))?;
            let w_bytes = encode_w_strkey(&c_bytes, raw_id);
            let w_str = std::str::from_utf8(&w_bytes).unwrap();
            println!("w_address:       {w_str}");
            println!("base_contract:   {contract}");
            println!("muxed_id_dec:    {raw_id}");
            println!("muxed_id_hex:    0x{raw_id:016x}");
            println!("sub_account_id:  {sub_account}");
            println!("corridor:        {} ({corridor_code})", corridor_name(corridor_code));
            println!("expiry_epoch:    {expiry}");
            println!("crc8_atm:        0x{:02x}", raw_id & 0xFF);
            Ok(())
        })(),
        Commands::DecodeW { address } => (|| -> Result<(), String> {
            let (c_bytes, raw_id) = decode_w_strkey(address.as_bytes())
                .map_err(|e| format!("invalid W-address StrKey: {e:?}"))?;
            let c_str_bytes = encode_c_strkey(&c_bytes);
            let c_str = std::str::from_utf8(&c_str_bytes).unwrap();
            println!("base_contract:   {c_str}");
            println!("muxed_id_dec:    {raw_id}");
            println!("muxed_id_hex:    0x{raw_id:016x}");
            match MuxRouteId::unpack_and_verify(raw_id) {
                Ok(route) => {
                    println!("crc8_status:     VALID (0x{:02x})", route.crc8);
                    println!("sub_account_id:  {}", route.sub_account_id);
                    println!(
                        "corridor:        {} ({})",
                        corridor_name(route.corridor),
                        route.corridor
                    );
                    println!("expiry_epoch:    {}", route.expiry_epoch_sec);
                }
                Err(e) => {
                    println!("crc8_status:     INVALID ({e:?}) -> routes to Quarantine Ledger");
                }
            }
            Ok(())
        })(),
        Commands::PreflightTtl {
            rpc_url,
            omnibus,
            treasury,
        } => (|| -> Result<(), String> {
            let latest = rpc_post(&rpc_url, "getLatestLedger", json!({}))?;
            let seq = latest
                .get("sequence")
                .and_then(|v| v.as_u64())
                .ok_or("missing sequence")?;
            let proto = latest
                .get("protocolVersion")
                .and_then(|v| v.as_u64())
                .unwrap_or(0);
            println!("RPC Endpoint:     {rpc_url}");
            println!("Latest Ledger:    {seq} (Protocol {proto})");

            let mut targets: Vec<(&str, String)> = vec![("omnibus-vault", omnibus)];
            if let Some(t) = treasury {
                targets.push(("pq-treasury", t));
            }

            let mut keys = Vec::new();
            for (_, addr) in &targets {
                let bytes = decode_c_strkey(addr.as_bytes())
                    .map_err(|e| format!("invalid contract ID {addr}: {e:?}"))?;
                keys.push(encode_contract_instance_ledger_key_b64(&bytes));
            }

            let entries_res = rpc_post(&rpc_url, "getLedgerEntries", json!({ "keys": keys }))?;
            let entries = entries_res
                .get("entries")
                .and_then(|v| v.as_array())
                .cloned()
                .unwrap_or_default();

            println!("\n{:<16} {:<58} {:<12} {:<12} {}", "CONTRACT", "ID", "LIVE_UNTIL", "REM_LEDGERS", "STATUS");
            for (idx, (label, addr)) in targets.iter().enumerate() {
                if let Some(entry) = entries.get(idx) {
                    let live_until = entry
                        .get("liveUntilLedgerSeq")
                        .and_then(|v| v.as_u64())
                        .unwrap_or(0);
                    let remaining = live_until.saturating_sub(seq);
                    let hours = (remaining as f64) * 5.0 / 3600.0;
                    let status = if remaining > 17_280 {
                        format!("HEALTHY ({hours:.1}h)")
                    } else if remaining > 0 {
                        format!("BUMP_RECOMMENDED ({hours:.1}h)")
                    } else {
                        "ARCHIVED (RestoreFootprintOp required)".to_string()
                    };
                    println!("{:<16} {:<58} {:<12} {:<12} {}", label, addr, live_until, remaining, status);
                } else {
                    println!("{:<16} {:<58} {:<12} {:<12} {}", label, addr, "-", "-", "NOT_FOUND_ON_CHAIN");
                }
            }
            Ok(())
        })(),
    };

    if let Err(err) = res {
        eprintln!("error: {err}");
        std::process::exit(1);
    }
}
