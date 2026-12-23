#![no_std]

use clearmux_mux_id::{MuxIdError, MuxRouteId};
use soroban_sdk::{
    contract, contracterror, contractevent, contractimpl, contracttype, token, Address, Env,
    MuxedAddress, Symbol,
};

const BUMP_PERSISTENT_TTL: u32 = 518_400; // ~30d at 5s/ledger
const MIN_PERSISTENT_TTL: u32 = BUMP_PERSISTENT_TTL - 17_280; // renew within ~24h of expiry
const NONCE_TEMPORARY_TTL: u32 = 17_280; // ephemeral replay window

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum VaultError {
    AlreadyInitialized = 1,
    NotInitialized = 2,
    VaultPaused = 3,
    InvalidAmount = 4,
    WrongDestinationContract = 5,
    DuplicateNonce = 6,
    InvalidSubAccountId = 7,
    InvalidCorridor = 8,
    SubAccountNotFound = 9,
    InsufficientSubBalance = 10,
    TicketNotFound = 11,
    TicketAlreadyResolved = 12,
    InvalidCorrectionRoute = 13,
    NoUnaccountedSurplus = 14,
    ArithmeticOverflow = 15,
    TokenNotAllowed = 16,
}

#[contracttype]
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum QuarantineReason {
    MissingMuxedId = 1,
    InvalidChecksum = 2,
    InactiveSubAccount = 3,
    CorridorMismatch = 4,
    ExpiredWindow = 5,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum SettlementOutcome {
    Cleared(u32, u32, i128),
    Quarantined(u64, QuarantineReason),
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct VaultConfig {
    pub treasury: Address,
    pub operator: Address,
    pub paused: bool,
    pub min_ttl: u32,
    pub bump_ttl: u32,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct SubAccountRecord {
    pub sub_account_id: u32,
    pub payout_dest: Address,
    pub corridor: u32,
    pub active: bool,
    pub label: Symbol,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct QuarantineTicket {
    pub id: u64,
    pub depositor: Address,
    pub token: Address,
    pub amount: i128,
    pub raw_muxed_id: Option<u64>,
    pub reason: QuarantineReason,
    pub created_at: u64,
    pub resolved: bool,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct TokenTotals {
    pub sub_ledgers: i128,
    pub quarantined: i128,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AccountingSnapshot {
    pub sac_balance: i128,
    pub sub_ledgers: i128,
    pub quarantined: i128,
    pub unattributed_delta: i128,
    pub invariant_ok: bool,
    pub next_ticket_id: u64,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum DataKey {
    Config,
    SubAccount(u32),
    SubBalance(u32, Address),
    Ticket(u64),
    Totals(Address),
    NextTicketId,
    Nonce(Address, u64),
    TokenAllowed(Address),
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ClearedEvent {
    #[topic]
    pub sub_account_id: u32,
    #[topic]
    pub token: Address,
    pub depositor: Address,
    pub corridor: u32,
    pub raw_muxed_id: u64,
    pub amount: i128,
    pub new_balance: i128,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct QuarantinedEvent {
    #[topic]
    pub ticket_id: u64,
    #[topic]
    pub depositor: Address,
    pub token: Address,
    pub amount: i128,
    pub raw_muxed_id: Option<u64>,
    pub reason: QuarantineReason,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct QuarantineResolvedEvent {
    #[topic]
    pub ticket_id: u64,
    pub action: Symbol,
    pub target_sub_account: u32,
    pub amount: i128,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct SweptEvent {
    #[topic]
    pub sub_account_id: u32,
    #[topic]
    pub token: Address,
    pub recipient: Address,
    pub amount: i128,
    pub remaining_balance: i128,
}

#[contract]
pub struct ClearMuxOmnibus;

#[contractimpl]
impl ClearMuxOmnibus {
    pub fn __constructor(env: Env, treasury: Address, operator: Address, token: Address) {
        let cfg = VaultConfig {
            treasury,
            operator,
            paused: false,
            min_ttl: MIN_PERSISTENT_TTL,
            bump_ttl: BUMP_PERSISTENT_TTL,
        };
        env.storage().instance().set(&DataKey::Config, &cfg);
        env.storage().persistent().set(&DataKey::NextTicketId, &1u64);
        let token_key = DataKey::TokenAllowed(token);
        env.storage().persistent().set(&token_key, &true);
        extend_persistent(&env, &token_key, &cfg);
        extend_instance(&env, &cfg);
        extend_persistent(&env, &DataKey::NextTicketId, &cfg);
    }

    pub fn register_sub_account(
        env: Env,
        sub_account_id: u32,
        payout_dest: Address,
        corridor: u32,
        label: Symbol,
    ) -> Result<(), VaultError> {
        let cfg = load_config(&env)?;
        cfg.treasury.require_auth();
        if sub_account_id == 0 || sub_account_id > (u16::MAX as u32) {
            return Err(VaultError::InvalidSubAccountId);
        }
        if corridor == 0 || corridor > (u8::MAX as u32) {
            return Err(VaultError::InvalidCorridor);
        }
        let rec = SubAccountRecord {
            sub_account_id,
            payout_dest,
            corridor,
            active: true,
            label,
        };
        let key = DataKey::SubAccount(sub_account_id);
        env.storage().persistent().set(&key, &rec);
        extend_persistent(&env, &key, &cfg);
        extend_instance(&env, &cfg);
        Ok(())
    }

    pub fn set_sub_account_active(
        env: Env,
        sub_account_id: u32,
        active: bool,
    ) -> Result<(), VaultError> {
        let cfg = load_config(&env)?;
        cfg.treasury.require_auth();
        let key = DataKey::SubAccount(sub_account_id);
        let mut rec: SubAccountRecord = env
            .storage()
            .persistent()
            .get(&key)
            .ok_or(VaultError::SubAccountNotFound)?;
        rec.active = active;
        env.storage().persistent().set(&key, &rec);
        extend_persistent(&env, &key, &cfg);
        extend_instance(&env, &cfg);
        Ok(())
    }

    pub fn set_paused(env: Env, paused: bool) -> Result<(), VaultError> {
        let mut cfg = load_config(&env)?;
        cfg.treasury.require_auth();
        cfg.paused = paused;
        env.storage().instance().set(&DataKey::Config, &cfg);
        extend_instance(&env, &cfg);
        Ok(())
    }

    pub fn set_token_allowed(
        env: Env,
        token: Address,
        allowed: bool,
    ) -> Result<(), VaultError> {
        let cfg = load_config(&env)?;
        cfg.treasury.require_auth();
        let key = DataKey::TokenAllowed(token);
        env.storage().persistent().set(&key, &allowed);
        extend_persistent(&env, &key, &cfg);
        extend_instance(&env, &cfg);
        Ok(())
    }

    pub fn is_token_allowed(env: Env, token: Address) -> bool {
        env.storage()
            .persistent()
            .get(&DataKey::TokenAllowed(token))
            .unwrap_or(false)
    }

    /// Atomic CAP-0084 W-address settlement entrypoint.
    /// Pulls SAC tokens using the MuxedAddress so canonical transfer events carry `to_muxed_id`,
    /// verifies the packed CRC8 routing ID, and either credits the sub-ledger or creates a
    /// self-refundable QuarantineTicket so funds are never stranded.
    pub fn settle_muxed(
        env: Env,
        payer: Address,
        token: Address,
        destination: MuxedAddress,
        amount: i128,
        client_nonce: u64,
    ) -> Result<SettlementOutcome, VaultError> {
        let cfg = load_config(&env)?;
        if cfg.paused {
            return Err(VaultError::VaultPaused);
        }
        if amount <= 0 {
            return Err(VaultError::InvalidAmount);
        }
        require_token_allowed(&env, &token, &cfg)?;
        if destination.address() != env.current_contract_address() {
            return Err(VaultError::WrongDestinationContract);
        }

        let nonce_key = DataKey::Nonce(payer.clone(), client_nonce);
        if env.storage().temporary().has(&nonce_key) {
            return Err(VaultError::DuplicateNonce);
        }

        payer.require_auth();

        env.storage().temporary().set(&nonce_key, &true);
        env.storage()
            .temporary()
            .extend_ttl(&nonce_key, NONCE_TEMPORARY_TTL, NONCE_TEMPORARY_TTL);

        // Execute SEP-41 token pull to the MuxedAddress (CAP-0084).
        let token_client = token::TokenClient::new(&env, &token);
        token_client.transfer(&payer, &destination, &amount);

        extend_instance(&env, &cfg);
        book_deposit(&env, &cfg, payer, token, destination.id(), amount)
    }

    /// Self-service atomic refund of a quarantined deposit back to its original depositor.
    pub fn reclaim_quarantined(env: Env, ticket_id: u64) -> Result<i128, VaultError> {
        let cfg = load_config(&env)?;
        let ticket_key = DataKey::Ticket(ticket_id);
        let mut ticket: QuarantineTicket = env
            .storage()
            .persistent()
            .get(&ticket_key)
            .ok_or(VaultError::TicketNotFound)?;
        if ticket.resolved {
            return Err(VaultError::TicketAlreadyResolved);
        }
        ticket.depositor.require_auth();

        ticket.resolved = true;
        env.storage().persistent().set(&ticket_key, &ticket);
        extend_persistent(&env, &ticket_key, &cfg);

        let totals_key = DataKey::Totals(ticket.token.clone());
        let mut totals = load_totals(&env, &ticket.token);
        totals.quarantined = totals
            .quarantined
            .checked_sub(ticket.amount)
            .ok_or(VaultError::ArithmeticOverflow)?;
        env.storage().persistent().set(&totals_key, &totals);
        extend_persistent(&env, &totals_key, &cfg);

        let token_client = token::TokenClient::new(&env, &ticket.token);
        token_client.transfer(
            &env.current_contract_address(),
            &MuxedAddress::from(ticket.depositor.clone()),
            &ticket.amount,
        );

        QuarantineResolvedEvent {
            ticket_id,
            action: Symbol::new(&env, "refund"),
            target_sub_account: 0,
            amount: ticket.amount,
        }
        .publish(&env);

        extend_instance(&env, &cfg);
        Ok(ticket.amount)
    }

    /// Re-attribute a quarantined deposit to a valid, CRC8-verified routing ID without withdrawing.
    pub fn reattribute_quarantined(
        env: Env,
        ticket_id: u64,
        corrected_muxed_id: u64,
    ) -> Result<i128, VaultError> {
        let cfg = load_config(&env)?;
        if cfg.paused {
            return Err(VaultError::VaultPaused);
        }
        let ticket_key = DataKey::Ticket(ticket_id);
        let mut ticket: QuarantineTicket = env
            .storage()
            .persistent()
            .get(&ticket_key)
            .ok_or(VaultError::TicketNotFound)?;
        if ticket.resolved {
            return Err(VaultError::TicketAlreadyResolved);
        }
        ticket.depositor.require_auth();

        let route = validate_route(&env, Some(corrected_muxed_id))
            .map_err(|_| VaultError::InvalidCorrectionRoute)?;
        let sub_id = route.sub_account_id as u32;

        ticket.resolved = true;
        env.storage().persistent().set(&ticket_key, &ticket);
        extend_persistent(&env, &ticket_key, &cfg);

        let totals_key = DataKey::Totals(ticket.token.clone());
        let mut totals = load_totals(&env, &ticket.token);
        totals.quarantined = totals
            .quarantined
            .checked_sub(ticket.amount)
            .ok_or(VaultError::ArithmeticOverflow)?;
        totals.sub_ledgers = totals
            .sub_ledgers
            .checked_add(ticket.amount)
            .ok_or(VaultError::ArithmeticOverflow)?;
        env.storage().persistent().set(&totals_key, &totals);
        extend_persistent(&env, &totals_key, &cfg);

        let bal_key = DataKey::SubBalance(sub_id, ticket.token.clone());
        let prev_bal: i128 = env.storage().persistent().get(&bal_key).unwrap_or(0);
        let new_bal = prev_bal
            .checked_add(ticket.amount)
            .ok_or(VaultError::ArithmeticOverflow)?;
        env.storage().persistent().set(&bal_key, &new_bal);
        extend_persistent(&env, &bal_key, &cfg);

        QuarantineResolvedEvent {
            ticket_id,
            action: Symbol::new(&env, "reattrib"),
            target_sub_account: sub_id,
            amount: ticket.amount,
        }
        .publish(&env);

        extend_instance(&env, &cfg);
        Ok(new_bal)
    }

    /// Reconciles unsolicited direct SAC transfers sent to the vault outside `settle_muxed`.
    /// Measures `SAC.balance(vault) - (sub_ledgers + quarantined)` and books the surplus through
    /// the exact same CRC8/corridor/quarantine rules to restore the vault balance-sheet invariant.
    pub fn reconcile_direct_push(
        env: Env,
        token: Address,
        depositor: Address,
        raw_muxed_id: Option<u64>,
        amount: i128,
    ) -> Result<SettlementOutcome, VaultError> {
        let cfg = load_config(&env)?;
        cfg.operator.require_auth();
        require_token_allowed(&env, &token, &cfg)?;
        if amount <= 0 {
            return Err(VaultError::InvalidAmount);
        }

        let token_client = token::TokenClient::new(&env, &token);
        let sac_balance = token_client.balance(&env.current_contract_address());
        let totals = load_totals(&env, &token);
        let accounted = totals
            .sub_ledgers
            .checked_add(totals.quarantined)
            .ok_or(VaultError::ArithmeticOverflow)?;
        let delta = sac_balance
            .checked_sub(accounted)
            .ok_or(VaultError::ArithmeticOverflow)?;
        if delta <= 0 || amount > delta {
            return Err(VaultError::NoUnaccountedSurplus);
        }

        extend_instance(&env, &cfg);
        book_deposit(&env, &cfg, depositor, token, raw_muxed_id, amount)
    }

    /// Treasury-authorized payout sweep from a cleared sub-ledger bucket.
    /// Because `cfg.treasury` is the ClearMux dual-curve smart account, invoking this entrypoint
    /// triggers `clearmux_treasury::__check_auth` with `(sub_account_id, token, recipient, amount)`.
    pub fn sweep_sub_account(
        env: Env,
        sub_account_id: u32,
        token: Address,
        recipient: Address,
        amount: i128,
    ) -> Result<i128, VaultError> {
        let cfg = load_config(&env)?;
        if cfg.paused {
            return Err(VaultError::VaultPaused);
        }
        if amount <= 0 {
            return Err(VaultError::InvalidAmount);
        }
        cfg.treasury.require_auth();

        let bal_key = DataKey::SubBalance(sub_account_id, token.clone());
        let prev_bal: i128 = env.storage().persistent().get(&bal_key).unwrap_or(0);
        if prev_bal < amount {
            return Err(VaultError::InsufficientSubBalance);
        }
        let new_bal = prev_bal
            .checked_sub(amount)
            .ok_or(VaultError::ArithmeticOverflow)?;
        env.storage().persistent().set(&bal_key, &new_bal);
        extend_persistent(&env, &bal_key, &cfg);

        let totals_key = DataKey::Totals(token.clone());
        let mut totals = load_totals(&env, &token);
        totals.sub_ledgers = totals
            .sub_ledgers
            .checked_sub(amount)
            .ok_or(VaultError::ArithmeticOverflow)?;
        env.storage().persistent().set(&totals_key, &totals);
        extend_persistent(&env, &totals_key, &cfg);

        let token_client = token::TokenClient::new(&env, &token);
        token_client.transfer(
            &env.current_contract_address(),
            &MuxedAddress::from(recipient.clone()),
            &amount,
        );

        SweptEvent {
            sub_account_id,
            token,
            recipient,
            amount,
            remaining_balance: new_bal,
        }
        .publish(&env);

        extend_instance(&env, &cfg);
        Ok(new_bal)
    }

    /// Explicit TTL keeper entrypoint to bump Instance and Persistent ledger entries ahead of archival.
    pub fn bump_vault_ttl(
        env: Env,
        sub_account_id: u32,
        token: Address,
    ) -> Result<(), VaultError> {
        let cfg = load_config(&env)?;
        extend_instance(&env, &cfg);
        extend_persistent(&env, &DataKey::NextTicketId, &cfg);
        let sub_key = DataKey::SubAccount(sub_account_id);
        if env.storage().persistent().has(&sub_key) {
            extend_persistent(&env, &sub_key, &cfg);
        }
        let bal_key = DataKey::SubBalance(sub_account_id, token.clone());
        if env.storage().persistent().has(&bal_key) {
            extend_persistent(&env, &bal_key, &cfg);
        }
        let token_key = DataKey::TokenAllowed(token.clone());
        if env.storage().persistent().get(&token_key).unwrap_or(false) {
            extend_persistent(&env, &token_key, &cfg);
        }
        let totals_key = DataKey::Totals(token);
        if env.storage().persistent().has(&totals_key) {
            extend_persistent(&env, &totals_key, &cfg);
        }
        Ok(())
    }

    pub fn get_accounting_snapshot(env: Env, token: Address) -> AccountingSnapshot {
        let token_client = token::TokenClient::new(&env, &token);
        let sac_balance = token_client.balance(&env.current_contract_address());
        let totals = load_totals(&env, &token);
        let accounted = totals.sub_ledgers.saturating_add(totals.quarantined);
        let unattributed_delta = sac_balance.saturating_sub(accounted);
        let next_ticket_id: u64 = env
            .storage()
            .persistent()
            .get(&DataKey::NextTicketId)
            .unwrap_or(1);
        AccountingSnapshot {
            sac_balance,
            sub_ledgers: totals.sub_ledgers,
            quarantined: totals.quarantined,
            unattributed_delta,
            invariant_ok: sac_balance >= accounted && unattributed_delta == 0,
            next_ticket_id,
        }
    }

    pub fn get_sub_balance(env: Env, sub_account_id: u32, token: Address) -> i128 {
        env.storage()
            .persistent()
            .get(&DataKey::SubBalance(sub_account_id, token))
            .unwrap_or(0)
    }

    pub fn get_sub_account(env: Env, sub_account_id: u32) -> Option<SubAccountRecord> {
        env.storage()
            .persistent()
            .get(&DataKey::SubAccount(sub_account_id))
    }

    pub fn get_ticket(env: Env, ticket_id: u64) -> Option<QuarantineTicket> {
        env.storage().persistent().get(&DataKey::Ticket(ticket_id))
    }

    pub fn get_config(env: Env) -> Result<VaultConfig, VaultError> {
        load_config(&env)
    }
}

fn load_config(env: &Env) -> Result<VaultConfig, VaultError> {
    env.storage()
        .instance()
        .get(&DataKey::Config)
        .ok_or(VaultError::NotInitialized)
}

fn require_token_allowed(
    env: &Env,
    token: &Address,
    cfg: &VaultConfig,
) -> Result<(), VaultError> {
    let key = DataKey::TokenAllowed(token.clone());
    if !env.storage().persistent().get(&key).unwrap_or(false) {
        return Err(VaultError::TokenNotAllowed);
    }
    extend_persistent(env, &key, cfg);
    Ok(())
}

fn load_totals(env: &Env, token: &Address) -> TokenTotals {
    env.storage()
        .persistent()
        .get(&DataKey::Totals(token.clone()))
        .unwrap_or(TokenTotals {
            sub_ledgers: 0,
            quarantined: 0,
        })
}

fn extend_instance(env: &Env, cfg: &VaultConfig) {
    env.storage().instance().extend_ttl(cfg.min_ttl, cfg.bump_ttl);
}

fn extend_persistent(env: &Env, key: &DataKey, cfg: &VaultConfig) {
    env.storage()
        .persistent()
        .extend_ttl(key, cfg.min_ttl, cfg.bump_ttl);
}

fn validate_route(env: &Env, raw_muxed_id: Option<u64>) -> Result<MuxRouteId, QuarantineReason> {
    let raw = raw_muxed_id.ok_or(QuarantineReason::MissingMuxedId)?;
    let parsed = MuxRouteId::unpack_and_verify(raw).map_err(|err| match err {
        MuxIdError::ChecksumMismatch | MuxIdError::ZeroSubAccount | MuxIdError::ZeroCorridor => {
            QuarantineReason::InvalidChecksum
        }
    })?;

    let rec: SubAccountRecord = env
        .storage()
        .persistent()
        .get(&DataKey::SubAccount(parsed.sub_account_id as u32))
        .ok_or(QuarantineReason::InactiveSubAccount)?;
    if !rec.active {
        return Err(QuarantineReason::InactiveSubAccount);
    }
    if rec.corridor != (parsed.corridor as u32) {
        return Err(QuarantineReason::CorridorMismatch);
    }
    if parsed.is_expired(env.ledger().timestamp()) {
        return Err(QuarantineReason::ExpiredWindow);
    }
    Ok(parsed)
}

fn book_deposit(
    env: &Env,
    cfg: &VaultConfig,
    depositor: Address,
    token: Address,
    raw_muxed_id: Option<u64>,
    amount: i128,
) -> Result<SettlementOutcome, VaultError> {
    let totals_key = DataKey::Totals(token.clone());
    let mut totals = load_totals(env, &token);

    match validate_route(env, raw_muxed_id) {
        Ok(route) => {
            let sub_id = route.sub_account_id as u32;
            let corr = route.corridor as u32;
            let bal_key = DataKey::SubBalance(sub_id, token.clone());
            let prev: i128 = env.storage().persistent().get(&bal_key).unwrap_or(0);
            let new_bal = prev
                .checked_add(amount)
                .ok_or(VaultError::ArithmeticOverflow)?;
            env.storage().persistent().set(&bal_key, &new_bal);
            extend_persistent(env, &bal_key, cfg);

            totals.sub_ledgers = totals
                .sub_ledgers
                .checked_add(amount)
                .ok_or(VaultError::ArithmeticOverflow)?;
            env.storage().persistent().set(&totals_key, &totals);
            extend_persistent(env, &totals_key, cfg);

            ClearedEvent {
                sub_account_id: sub_id,
                token,
                depositor,
                corridor: corr,
                raw_muxed_id: raw_muxed_id.unwrap_or(0),
                amount,
                new_balance: new_bal,
            }
            .publish(env);

            Ok(SettlementOutcome::Cleared(sub_id, corr, new_bal))
        }
        Err(reason) => {
            let ticket_id: u64 = env
                .storage()
                .persistent()
                .get(&DataKey::NextTicketId)
                .unwrap_or(1);
            let next_id = ticket_id
                .checked_add(1)
                .ok_or(VaultError::ArithmeticOverflow)?;
            env.storage()
                .persistent()
                .set(&DataKey::NextTicketId, &next_id);
            extend_persistent(env, &DataKey::NextTicketId, cfg);

            let ticket = QuarantineTicket {
                id: ticket_id,
                depositor: depositor.clone(),
                token: token.clone(),
                amount,
                raw_muxed_id,
                reason,
                created_at: env.ledger().timestamp(),
                resolved: false,
            };
            let ticket_key = DataKey::Ticket(ticket_id);
            env.storage().persistent().set(&ticket_key, &ticket);
            extend_persistent(env, &ticket_key, cfg);

            totals.quarantined = totals
                .quarantined
                .checked_add(amount)
                .ok_or(VaultError::ArithmeticOverflow)?;
            env.storage().persistent().set(&totals_key, &totals);
            extend_persistent(env, &totals_key, cfg);

            QuarantinedEvent {
                ticket_id,
                depositor,
                token,
                amount,
                raw_muxed_id,
                reason,
            }
            .publish(env);

            Ok(SettlementOutcome::Quarantined(ticket_id, reason))
        }
    }
}

#[cfg(test)]
mod test {
    use super::*;
    use clearmux_mux_id::{CORRIDOR_EUR_SEPA, CORRIDOR_KES_MPESA};
    use soroban_sdk::testutils::{
        storage::Persistent as _, Address as _, Ledger, MockAuth, MockAuthInvoke, MuxedAddress as _,
    };
    use soroban_sdk::IntoVal;

    fn setup() -> (
        Env,
        ClearMuxOmnibusClient<'static>,
        Address,
        Address,
        Address,
        Address,
        token::StellarAssetClient<'static>,
        token::TokenClient<'static>,
    ) {
        let env = Env::default();
        env.mock_all_auths();
        env.ledger().with_mut(|li| {
            li.timestamp = 1_797_800_000;
            li.sequence_number = 100_000;
        });

        let treasury = Address::generate(&env);
        let operator = Address::generate(&env);
        let payer = Address::generate(&env);
        let payout_dest = Address::generate(&env);

        let token_admin = Address::generate(&env);
        let sac = env.register_stellar_asset_contract_v2(token_admin);
        let token_id = sac.address();
        let sac_admin = token::StellarAssetClient::new(&env, &token_id);
        let token_client = token::TokenClient::new(&env, &token_id);

        let vault_id = env.register(ClearMuxOmnibus, (&treasury, &operator, &token_id));
        let client = ClearMuxOmnibusClient::new(&env, &vault_id);

        sac_admin.mint(&payer, &10_000_0000000);
        client.register_sub_account(
            &101,
            &payout_dest,
            &(CORRIDOR_KES_MPESA as u32),
            &Symbol::new(&env, "KE_MPESA"),
        );

        (
            env,
            client,
            vault_id,
            treasury,
            payer,
            payout_dest,
            sac_admin,
            token_client,
        )
    }

    #[test]
    fn valid_w_address_settles_and_preserves_invariant() {
        let (_env, client, vault_id, _treasury, payer, _payout, _admin, token_client) = setup();
        let raw_id = MuxRouteId::pack(101, CORRIDOR_KES_MPESA, 1_800_000_000).unwrap();
        let dest = MuxedAddress::new(vault_id.clone(), raw_id);

        let outcome = client.settle_muxed(&payer, &token_client.address, &dest, &450_0000000, &1);
        assert_eq!(
            outcome,
            SettlementOutcome::Cleared(101, CORRIDOR_KES_MPESA as u32, 450_0000000)
        );
        assert_eq!(client.get_sub_balance(&101, &token_client.address), 450_0000000);

        let snap = client.get_accounting_snapshot(&token_client.address);
        assert!(snap.invariant_ok);
        assert_eq!(snap.sac_balance, 450_0000000);
        assert_eq!(snap.sub_ledgers, 450_0000000);
        assert_eq!(snap.quarantined, 0);
        assert_eq!(snap.unattributed_delta, 0);

        // Duplicate client nonce must fail atomically.
        let dup = client.try_settle_muxed(&payer, &token_client.address, &dest, &10_0000000, &1);
        assert_eq!(dup, Err(Ok(VaultError::DuplicateNonce)));
    }

    #[test]
    fn settle_rejects_a_token_outside_the_vault_allowlist() {
        let (env, client, vault_id, _treasury, payer, _payout, _admin, _token_client) = setup();
        let other_token = env.register_stellar_asset_contract_v2(Address::generate(&env));
        let other_token_admin = token::StellarAssetClient::new(&env, &other_token.address());
        other_token_admin.mint(&payer, &10_000_0000000);
        let route = MuxRouteId::pack(101, CORRIDOR_KES_MPESA, 0).unwrap();
        let destination = MuxedAddress::new(vault_id, route);

        assert_eq!(
            client.try_settle_muxed(
                &payer,
                &other_token.address(),
                &destination,
                &100_0000000,
                &2,
            ),
            Err(Ok(VaultError::TokenNotAllowed))
        );
        assert!(!client.is_token_allowed(&other_token.address()));
        client.set_token_allowed(&other_token.address(), &true);
        assert!(client.is_token_allowed(&other_token.address()));
        assert!(client
            .try_settle_muxed(
                &payer,
                &other_token.address(),
                &destination,
                &100_0000000,
                &3,
            )
            .is_ok());
    }

    #[test]
    fn bad_checksum_and_bare_contract_quarantine_and_self_refund() {
        let (_env, client, vault_id, _treasury, payer, _payout, _admin, token_client) = setup();
        let valid_id = MuxRouteId::pack(101, CORRIDOR_KES_MPESA, 0).unwrap();
        let tampered_id = valid_id ^ 0x0001_0000;
        let bad_dest = MuxedAddress::new(vault_id.clone(), tampered_id);

        let q1 = client.settle_muxed(&payer, &token_client.address, &bad_dest, &125_0000000, &10);
        assert_eq!(
            q1,
            SettlementOutcome::Quarantined(1, QuarantineReason::InvalidChecksum)
        );

        let bare_dest = MuxedAddress::from(vault_id.clone());
        let q2 = client.settle_muxed(&payer, &token_client.address, &bare_dest, &75_0000000, &11);
        assert_eq!(
            q2,
            SettlementOutcome::Quarantined(2, QuarantineReason::MissingMuxedId)
        );

        let snap = client.get_accounting_snapshot(&token_client.address);
        assert!(snap.invariant_ok);
        assert_eq!(snap.quarantined, 200_0000000);
        assert_eq!(snap.sub_ledgers, 0);

        let payer_before = token_client.balance(&payer);
        let refunded = client.reclaim_quarantined(&1);
        assert_eq!(refunded, 125_0000000);
        assert_eq!(token_client.balance(&payer), payer_before + 125_0000000);

        let credited = client.reattribute_quarantined(&2, &valid_id);
        assert_eq!(credited, 75_0000000);

        let final_snap = client.get_accounting_snapshot(&token_client.address);
        assert!(final_snap.invariant_ok);
        assert_eq!(final_snap.quarantined, 0);
        assert_eq!(final_snap.sub_ledgers, 75_0000000);
    }

    #[test]
    fn corridor_mismatch_and_expired_window_quarantine() {
        let (_env, client, vault_id, _treasury, payer, _payout, _admin, token_client) = setup();

        let wrong_corridor = MuxRouteId::pack(101, CORRIDOR_EUR_SEPA, 0).unwrap();
        let o1 = client.settle_muxed(
            &payer,
            &token_client.address,
            &MuxedAddress::new(vault_id.clone(), wrong_corridor),
            &50_0000000,
            &21,
        );
        assert_eq!(
            o1,
            SettlementOutcome::Quarantined(1, QuarantineReason::CorridorMismatch)
        );

        let expired = MuxRouteId::pack(101, CORRIDOR_KES_MPESA, 1_700_000_000).unwrap();
        let o2 = client.settle_muxed(
            &payer,
            &token_client.address,
            &MuxedAddress::new(vault_id.clone(), expired),
            &60_0000000,
            &22,
        );
        assert_eq!(
            o2,
            SettlementOutcome::Quarantined(2, QuarantineReason::ExpiredWindow)
        );
    }

    #[test]
    fn unsolicited_direct_sac_push_reconciles_balance_invariant() {
        let (_env, client, vault_id, _treasury, payer, _payout, _admin, token_client) = setup();
        let valid_id = MuxRouteId::pack(101, CORRIDOR_KES_MPESA, 0).unwrap();
        let muxed = MuxedAddress::new(vault_id.clone(), valid_id);

        token_client.transfer(&payer, &muxed, &330_0000000);

        let before = client.get_accounting_snapshot(&token_client.address);
        assert!(!before.invariant_ok);
        assert_eq!(before.unattributed_delta, 330_0000000);

        let reconciled = client.reconcile_direct_push(
            &token_client.address,
            &payer,
            &Some(valid_id),
            &330_0000000,
        );
        assert_eq!(
            reconciled,
            SettlementOutcome::Cleared(101, CORRIDOR_KES_MPESA as u32, 330_0000000)
        );

        let after = client.get_accounting_snapshot(&token_client.address);
        assert!(after.invariant_ok);
        assert_eq!(after.unattributed_delta, 0);
        assert_eq!(after.sub_ledgers, 330_0000000);
    }

    #[test]
    fn direct_push_reconciliation_books_only_the_selected_surplus_amount() {
        let (env, client, vault_id, _treasury, payer, _payout, admin, token_client) = setup();
        let second_payer = Address::generate(&env);
        let second_dest = Address::generate(&env);
        admin.mint(&second_payer, &10_000_0000000);
        client.register_sub_account(
            &102,
            &second_dest,
            &(CORRIDOR_KES_MPESA as u32),
            &Symbol::new(&env, "KE_MPESA_2"),
        );

        let first_route = MuxRouteId::pack(101, CORRIDOR_KES_MPESA, 0).unwrap();
        let second_route = MuxRouteId::pack(102, CORRIDOR_KES_MPESA, 0).unwrap();
        token_client.transfer(
            &payer,
            &MuxedAddress::new(vault_id.clone(), first_route),
            &100_0000000,
        );
        token_client.transfer(
            &second_payer,
            &MuxedAddress::new(vault_id, second_route),
            &200_0000000,
        );

        let first = client.reconcile_direct_push(
            &token_client.address,
            &payer,
            &Some(first_route),
            &100_0000000,
        );
        assert_eq!(
            first,
            SettlementOutcome::Cleared(101, CORRIDOR_KES_MPESA as u32, 100_0000000)
        );
        let second = client.reconcile_direct_push(
            &token_client.address,
            &second_payer,
            &Some(second_route),
            &200_0000000,
        );
        assert_eq!(
            second,
            SettlementOutcome::Cleared(102, CORRIDOR_KES_MPESA as u32, 200_0000000)
        );
        let snapshot = client.get_accounting_snapshot(&token_client.address);
        assert!(snapshot.invariant_ok);
        assert_eq!(snapshot.sub_ledgers, 300_0000000);
        assert_eq!(snapshot.unattributed_delta, 0);
    }

    #[test]
    fn unregistered_and_deactivated_sub_accounts_quarantine_safely() {
        let (_env, client, vault_id, _treasury, payer, _payout, _admin, token_client) = setup();

        let unknown_id = MuxRouteId::pack(999, CORRIDOR_KES_MPESA, 0).unwrap();
        let q1 = client.settle_muxed(
            &payer,
            &token_client.address,
            &MuxedAddress::new(vault_id.clone(), unknown_id),
            &40_0000000,
            &30,
        );
        assert_eq!(
            q1,
            SettlementOutcome::Quarantined(1, QuarantineReason::InactiveSubAccount)
        );

        client.set_sub_account_active(&101, &false);
        let id_101 = MuxRouteId::pack(101, CORRIDOR_KES_MPESA, 0).unwrap();
        let dest_101 = MuxedAddress::new(vault_id.clone(), id_101);
        let q2 = client.settle_muxed(&payer, &token_client.address, &dest_101, &55_0000000, &31);
        assert_eq!(
            q2,
            SettlementOutcome::Quarantined(2, QuarantineReason::InactiveSubAccount)
        );

        client.set_sub_account_active(&101, &true);
        let cleared = client.settle_muxed(&payer, &token_client.address, &dest_101, &100_0000000, &32);
        assert_eq!(
            cleared,
            SettlementOutcome::Cleared(101, CORRIDOR_KES_MPESA as u32, 100_0000000)
        );

        let snap = client.get_accounting_snapshot(&token_client.address);
        assert!(snap.invariant_ok);
        assert_eq!(snap.sub_ledgers, 100_0000000);
        assert_eq!(snap.quarantined, 95_0000000);
    }

    #[test]
    fn unauthorized_reclaim_and_double_reclaim_are_rejected() {
        let (env, client, vault_id, _treasury, payer, _payout, _admin, token_client) = setup();
        let valid_id = MuxRouteId::pack(101, CORRIDOR_KES_MPESA, 0).unwrap();
        let bad_dest = MuxedAddress::new(vault_id.clone(), valid_id ^ 0x0001_0000);

        let q = client.settle_muxed(&payer, &token_client.address, &bad_dest, &125_0000000, &40);
        assert_eq!(
            q,
            SettlementOutcome::Quarantined(1, QuarantineReason::InvalidChecksum)
        );

        // Unauthenticated reclaim must fail.
        env.mock_auths(&[]);
        assert!(client.try_reclaim_quarantined(&1).is_err());

        // Reclaim authorized only by a different address must fail.
        let attacker = Address::generate(&env);
        env.mock_auths(&[MockAuth {
            address: &attacker,
            invoke: &MockAuthInvoke {
                contract: &vault_id,
                fn_name: "reclaim_quarantined",
                args: (1u64,).into_val(&env),
                sub_invokes: &[],
            },
        }]);
        assert!(client.try_reclaim_quarantined(&1).is_err());

        // Rightful depositor reclaims once, then repeat reclaim and missing ticket fail.
        env.mock_all_auths();
        assert_eq!(client.reclaim_quarantined(&1), 125_0000000);
        assert_eq!(
            client.try_reclaim_quarantined(&1),
            Err(Ok(VaultError::TicketAlreadyResolved))
        );
        assert_eq!(
            client.try_reclaim_quarantined(&999),
            Err(Ok(VaultError::TicketNotFound))
        );
    }

    #[test]
    fn reattribute_quarantined_rejects_corrupted_or_expired_correction_route() {
        let (_env, client, vault_id, _treasury, payer, _payout, _admin, token_client) = setup();
        let bare_dest = MuxedAddress::from(vault_id.clone());
        let q = client.settle_muxed(&payer, &token_client.address, &bare_dest, &65_0000000, &50);
        assert_eq!(
            q,
            SettlementOutcome::Quarantined(1, QuarantineReason::MissingMuxedId)
        );

        let valid_id = MuxRouteId::pack(101, CORRIDOR_KES_MPESA, 0).unwrap();
        let bad_crc_id = valid_id ^ 0x0000_0004;
        assert_eq!(
            client.try_reattribute_quarantined(&1, &bad_crc_id),
            Err(Ok(VaultError::InvalidCorrectionRoute))
        );

        let expired_id = MuxRouteId::pack(101, CORRIDOR_KES_MPESA, 1_700_000_000).unwrap();
        assert_eq!(
            client.try_reattribute_quarantined(&1, &expired_id),
            Err(Ok(VaultError::InvalidCorrectionRoute))
        );

        let wrong_corr_id = MuxRouteId::pack(101, CORRIDOR_EUR_SEPA, 0).unwrap();
        assert_eq!(
            client.try_reattribute_quarantined(&1, &wrong_corr_id),
            Err(Ok(VaultError::InvalidCorrectionRoute))
        );

        let ticket = client.get_ticket(&1).unwrap();
        assert!(!ticket.resolved);
        assert_eq!(client.get_sub_balance(&101, &token_client.address), 0);
    }

    #[test]
    fn pause_guard_blocks_inflows_and_sweeps_while_allowing_depositor_refund() {
        let (_env, client, vault_id, _treasury, payer, payout, _admin, token_client) = setup();
        let valid_id = MuxRouteId::pack(101, CORRIDOR_KES_MPESA, 0).unwrap();
        let valid_dest = MuxedAddress::new(vault_id.clone(), valid_id);
        let bad_dest = MuxedAddress::new(vault_id.clone(), valid_id ^ 0x0001_0000);

        client.settle_muxed(&payer, &token_client.address, &valid_dest, &300_0000000, &60);
        client.settle_muxed(&payer, &token_client.address, &bad_dest, &80_0000000, &61);

        client.set_paused(&true);

        assert_eq!(
            client.try_settle_muxed(&payer, &token_client.address, &valid_dest, &10_0000000, &62),
            Err(Ok(VaultError::VaultPaused))
        );
        assert_eq!(
            client.try_sweep_sub_account(&101, &token_client.address, &payout, &50_0000000),
            Err(Ok(VaultError::VaultPaused))
        );
        assert_eq!(
            client.try_reattribute_quarantined(&1, &valid_id),
            Err(Ok(VaultError::VaultPaused))
        );

        // Emergency non-custodial exit: depositor reclaim must still work while paused.
        let payer_before = token_client.balance(&payer);
        assert_eq!(client.reclaim_quarantined(&1), 80_0000000);
        assert_eq!(token_client.balance(&payer), payer_before + 80_0000000);

        client.set_paused(&false);
        assert_eq!(
            client.sweep_sub_account(&101, &token_client.address, &payout, &100_0000000),
            200_0000000
        );
        assert_eq!(token_client.balance(&payout), 100_0000000);
    }

    #[test]
    fn settle_muxed_rejects_zero_negative_amount_and_wrong_destination_contract() {
        let (env, client, vault_id, _treasury, payer, _payout, _admin, token_client) = setup();
        let valid_id = MuxRouteId::pack(101, CORRIDOR_KES_MPESA, 0).unwrap();
        let valid_dest = MuxedAddress::new(vault_id.clone(), valid_id);

        assert_eq!(
            client.try_settle_muxed(&payer, &token_client.address, &valid_dest, &0, &70),
            Err(Ok(VaultError::InvalidAmount))
        );
        assert_eq!(
            client.try_settle_muxed(&payer, &token_client.address, &valid_dest, &-10, &71),
            Err(Ok(VaultError::InvalidAmount))
        );

        let wrong_contract = Address::generate(&env);
        let wrong_dest = MuxedAddress::new(wrong_contract, valid_id);
        assert_eq!(
            client.try_settle_muxed(&payer, &token_client.address, &wrong_dest, &50_0000000, &72),
            Err(Ok(VaultError::WrongDestinationContract))
        );
    }

    #[test]
    fn sweep_rejects_insufficient_balance_and_invalid_amount() {
        let (_env, client, vault_id, _treasury, payer, payout, _admin, token_client) = setup();
        let valid_id = MuxRouteId::pack(101, CORRIDOR_KES_MPESA, 0).unwrap();
        let dest = MuxedAddress::new(vault_id, valid_id);
        client.settle_muxed(&payer, &token_client.address, &dest, &200_0000000, &80);

        assert_eq!(
            client.try_sweep_sub_account(&101, &token_client.address, &payout, &0),
            Err(Ok(VaultError::InvalidAmount))
        );
        assert_eq!(
            client.try_sweep_sub_account(&101, &token_client.address, &payout, &201_0000000),
            Err(Ok(VaultError::InsufficientSubBalance))
        );
        assert_eq!(client.get_sub_balance(&101, &token_client.address), 200_0000000);
        assert!(client.get_accounting_snapshot(&token_client.address).invariant_ok);
    }

    #[test]
    fn direct_push_without_surplus_fails_and_unrouted_surplus_quarantines() {
        let (_env, client, vault_id, _treasury, payer, _payout, _admin, token_client) = setup();

        assert_eq!(
            client.try_reconcile_direct_push(&token_client.address, &payer, &None, &1),
            Err(Ok(VaultError::NoUnaccountedSurplus))
        );

        let bare = MuxedAddress::from(vault_id);
        token_client.transfer(&payer, &bare, &90_0000000);
        assert!(!client.get_accounting_snapshot(&token_client.address).invariant_ok);
        assert_eq!(
            client.try_reconcile_direct_push(&token_client.address, &payer, &None, &100_0000000),
            Err(Ok(VaultError::NoUnaccountedSurplus))
        );

        let outcome = client.reconcile_direct_push(&token_client.address, &payer, &None, &90_0000000);
        assert_eq!(
            outcome,
            SettlementOutcome::Quarantined(1, QuarantineReason::MissingMuxedId)
        );
        let snap = client.get_accounting_snapshot(&token_client.address);
        assert!(snap.invariant_ok);
        assert_eq!(snap.quarantined, 90_0000000);

        assert_eq!(client.reclaim_quarantined(&1), 90_0000000);
        assert_eq!(client.get_accounting_snapshot(&token_client.address).quarantined, 0);
    }

    #[test]
    fn register_sub_account_bounds_and_bump_vault_ttl_succeed() {
        let (env, client, _vault_id, treasury, _payer, payout, _admin, token_client) = setup();
        let sym = Symbol::new(&env, "TEST_CORR");

        assert_eq!(
            client.try_register_sub_account(&0, &payout, &(CORRIDOR_KES_MPESA as u32), &sym),
            Err(Ok(VaultError::InvalidSubAccountId))
        );
        assert_eq!(
            client.try_register_sub_account(&70_000, &payout, &(CORRIDOR_KES_MPESA as u32), &sym),
            Err(Ok(VaultError::InvalidSubAccountId))
        );
        assert_eq!(
            client.try_register_sub_account(&102, &payout, &0, &sym),
            Err(Ok(VaultError::InvalidCorridor))
        );
        assert_eq!(
            client.try_register_sub_account(&102, &payout, &300, &sym),
            Err(Ok(VaultError::InvalidCorridor))
        );

        client.bump_vault_ttl(&101, &token_client.address);
        let cfg = client.get_config();
        assert_eq!(cfg.treasury, treasury);
        assert!(!cfg.paused);

        let rec = client.get_sub_account(&101).unwrap();
        assert_eq!(rec.sub_account_id, 101);
        assert_eq!(rec.corridor, CORRIDOR_KES_MPESA as u32);
        assert!(rec.active);
    }

    #[test]
    fn persistent_entries_renew_within_one_day_of_expiry() {
        let (env, client, vault_id, _treasury, payer, _payout, _admin, token_client) = setup();
        env.ledger().with_mut(|li| {
            li.sequence_number += BUMP_PERSISTENT_TTL - 18_400;
        });
        let key = DataKey::SubAccount(101);
        let before = env.as_contract(&vault_id, || env.storage().persistent().get_ttl(&key));
        assert!(before > 17_280);
        assert!(before < MIN_PERSISTENT_TTL);

        client.set_sub_account_active(&101, &false);

        let after = env.as_contract(&vault_id, || env.storage().persistent().get_ttl(&key));
        assert!(after >= BUMP_PERSISTENT_TTL - 1);

        let token_key = DataKey::TokenAllowed(token_client.address.clone());
        let token_before = env.as_contract(&vault_id, || {
            env.storage().persistent().get_ttl(&token_key)
        });
        assert!(token_before > 17_280);
        assert!(token_before < MIN_PERSISTENT_TTL);

        client.set_sub_account_active(&101, &true);
        let route = MuxRouteId::pack(101, CORRIDOR_KES_MPESA, 0).unwrap();
        client.settle_muxed(
            &payer,
            &token_client.address,
            &MuxedAddress::new(vault_id.clone(), route),
            &1,
            &77,
        );

        let token_after = env.as_contract(&vault_id, || {
            env.storage().persistent().get_ttl(&token_key)
        });
        assert!(token_after >= BUMP_PERSISTENT_TTL - 1);

        env.ledger().with_mut(|li| {
            li.sequence_number += BUMP_PERSISTENT_TTL - 18_400;
        });
        client.bump_vault_ttl(&101, &token_client.address);
        let after_manual_bump = env.as_contract(&vault_id, || {
            env.storage().persistent().get_ttl(&token_key)
        });
        assert!(after_manual_bump >= BUMP_PERSISTENT_TTL - 1);
    }
}
