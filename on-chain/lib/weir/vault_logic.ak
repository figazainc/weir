//// Vault transitions, checked once per transaction by the `vault`
//// script's withdraw handler (`vault_logic` in `spec/vault.md`).
////
//// Every transition sees the whole transaction. It requires an exact
//// set of `vault` inputs, `vault` outputs and `vault`-policy mints, so
//// nothing rides along unchecked.

use aiken/collection/dict
use aiken/collection/list
use aiken/collection/pairs
use aiken/crypto.{ScriptHash}
use aiken/interval
use cardano/address.{Address, Inline, Script}
use cardano/assets.{Assets, PolicyId}
use cardano/transaction.{InlineDatum, Input, Output, Transaction}
use weir/settings
use weir/types.{
  Create, Deposit, Junior, Senior, Tranche, VaultAction, VaultParams, VaultState,
  bps_denominator, params_are_valid, share_token_name, state_token_name,
}

/// Script hashes the vault logic is wired to. All are parameters of
/// the `vault` script except `own`, its own hash.
pub type Wiring {
  /// The `vault` script: spend, mint and withdraw handlers.
  own: ScriptHash,
  /// The one-shot `vault_state` policy (state NFT).
  state_policy: PolicyId,
  /// The vault address's stake credential.
  stake_script: ScriptHash,
}

/// The exact address of every vault UTxO.
pub fn vault_address(wiring: Wiring) -> Address {
  Address {
    payment_credential: Script(wiring.own),
    stake_credential: Some(Inline(Script(wiring.stake_script))),
  }
}

/// True when the `vault` withdraw handler runs in `tx`. The spend and
/// mint handlers require only this.
pub fn logic_runs(tx: Transaction, own: ScriptHash) -> Bool {
  pairs.has_key(tx.withdrawals, Script(own))
}

/// Check `action` against `tx`. Only Create may mint the state NFT;
/// every other transition requires that no state NFT is minted or
/// burned.
pub fn validate(
  params: VaultParams,
  wiring: Wiring,
  action: VaultAction,
  tx: Transaction,
) -> Bool {
  when action is {
    Create -> create(params, wiring, tx)
    Deposit { tranche } -> and {
        mints(tx, wiring.state_policy) == [],
        deposit(params, wiring, tranche, tx),
      }
  }
}

// ## Create

/// Mint the state NFT into a new state UTxO with initial values. A
/// sponsor commitment is booked as locked junior shares, 1:1.
pub fn create(params: VaultParams, wiring: Wiring, tx: Transaction) -> Bool {
  expect [output] = vault_outputs(tx, wiring)
  let state = state_from_output(output, params, wiring)
  and {
    params_are_valid(params),
    vault_inputs(tx, wiring) == [],
    mints(tx, wiring.state_policy) == [Pair(state_token_name, 1)],
    mints(tx, wiring.own) == [],
    state.senior_shares == 0,
    state.senior_value == 0,
    state.sponsor_locked >= 0,
    state.junior_shares == state.sponsor_locked,
    state.junior_value == state.sponsor_locked,
    state.deployed == [],
    !state.wound_down,
  }
}

// ## Deposit

/// Add `asset` to the reserve and mint `tranche` shares for it,
/// rounded down. Blocked while paused, after a wind-down signal and
/// from `maturity` on.
pub fn deposit(
  params: VaultParams,
  wiring: Wiring,
  tranche: Tranche,
  tx: Transaction,
) -> Bool {
  expect [input] = vault_inputs(tx, wiring)
  expect [output] = vault_outputs(tx, wiring)
  let old = state_from_input(input, wiring)
  let new = state_from_output(output, params, wiring)
  let (old_shares, old_value) = tranche_book(old, tranche)
  let amount = tranche_book(new, tranche).2nd - old_value
  expect Some(minted) = shares_for_deposit(amount, old_shares, old_value)
  and {
    amount > 0,
    minted > 0,
    new == with_tranche(old, tranche, old_shares + minted, old_value + amount),
    mints(tx, wiring.own) == [Pair(share_token_name(tranche), minted)],
    deposits_open(params, old, tx),
    when tranche is {
      Senior -> junior_floor_holds(params, new)
      Junior -> True
    },
  }
}

fn deposits_open(
  params: VaultParams,
  state: VaultState,
  tx: Transaction,
) -> Bool {
  let admin_allows = when params.settings is {
    None -> True
    Some(nft) -> {
      let current = settings.read(tx, nft)
      !current.deposits_paused && !current.wind_down
    }
  }
  and {
    admin_allows,
    !state.wound_down,
    interval.is_entirely_before(tx.validity_range, params.maturity),
  }
}

// ## Accounting

/// Shares minted for depositing `amount` into a tranche holding
/// `shares` and `value`: `floor(amount * shares / value)`, or `amount`
/// for an empty tranche. `None` when exactly one of `shares` and
/// `value` is zero: a price of zero or infinity cannot be traded at.
pub fn shares_for_deposit(amount: Int, shares: Int, value: Int) -> Option<Int> {
  if shares == 0 && value == 0 {
    Some(amount)
  } else if shares > 0 && value > 0 {
    Some(amount * shares / value)
  } else {
    None
  }
}

/// `junior_value * 10_000 >= min_junior_bps * total`, exactly.
pub fn junior_floor_holds(params: VaultParams, state: VaultState) -> Bool {
  let total = state.senior_value + state.junior_value
  state.junior_value * bps_denominator >= params.min_junior_bps * total
}

/// The reserve the accounting identity requires:
/// `senior_value + junior_value - sum(deployed)`.
pub fn reserve(state: VaultState) -> Int {
  let deployed = list.foldl(
    state.deployed,
    0,
    fn(Pair(_, amount), sum) { sum + amount },
  )
  state.senior_value + state.junior_value - deployed
}

/// The exact value of a state UTxO.
pub fn state_value(
  params: VaultParams,
  wiring: Wiring,
  state: VaultState,
) -> Assets {
  assets.from_lovelace(state.min_utxo)
    |> assets.add(
        params.asset.policy_id,
        params.asset.asset_name,
        reserve(state),
      )
    |> assets.add(wiring.state_policy, state_token_name, 1)
}

fn tranche_book(state: VaultState, tranche: Tranche) -> (Int, Int) {
  when tranche is {
    Senior -> (state.senior_shares, state.senior_value)
    Junior -> (state.junior_shares, state.junior_value)
  }
}

fn with_tranche(
  state: VaultState,
  tranche: Tranche,
  shares: Int,
  value: Int,
) -> VaultState {
  when tranche is {
    Senior -> VaultState { ..state, senior_shares: shares, senior_value: value }
    Junior -> VaultState { ..state, junior_shares: shares, junior_value: value }
  }
}

// ## Transaction shape

/// Inputs spent from the `vault` script, at any address.
fn vault_inputs(tx: Transaction, wiring: Wiring) -> List<Input> {
  list.filter(
    tx.inputs,
    fn(input) { input.output.address.payment_credential == Script(wiring.own) },
  )
}

/// Outputs paid to the `vault` script, at any address.
fn vault_outputs(tx: Transaction, wiring: Wiring) -> List<Output> {
  list.filter(
    tx.outputs,
    fn(output) { output.address.payment_credential == Script(wiring.own) },
  )
}

/// Every token minted or burned under `policy`.
fn mints(tx: Transaction, policy: PolicyId) -> Pairs<ByteArray, Int> {
  assets.tokens(tx.mint, policy) |> dict.to_pairs
}

/// The state carried by a state input. Its address and value were
/// checked when it was created.
fn state_from_input(input: Input, wiring: Wiring) -> VaultState {
  expect
    assets.quantity_of(
      input.output.value,
      wiring.state_policy,
      state_token_name,
    ) == 1
  expect InlineDatum(data) = input.output.datum
  expect state: VaultState = data
  state
}

/// The state carried by a new state output, after checking the output's
/// address, value, datum and script are exactly as the state requires.
fn state_from_output(
  output: Output,
  params: VaultParams,
  wiring: Wiring,
) -> VaultState {
  expect InlineDatum(data) = output.datum
  expect state: VaultState = data
  expect and {
      output.address == vault_address(wiring),
      output.reference_script == None,
      book_is_sane(state),
      output.value == state_value(params, wiring, state),
    }
  state
}

fn book_is_sane(state: VaultState) -> Bool {
  and {
    state.senior_shares >= 0,
    state.junior_shares >= state.sponsor_locked,
    state.sponsor_locked >= 0,
    state.senior_value >= 0,
    state.junior_value >= 0,
    state.min_utxo >= 0,
    list.all(state.deployed, fn(Pair(_, amount)) { amount > 0 }),
    reserve(state) >= 0,
  }
}
