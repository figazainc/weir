//// Tests for `weir/vault_logic`: Create and Deposit.

use aiken/fuzz
use aiken/interval
use cardano/address.{Address, Inline, Script, VerificationKey}
use cardano/assets
use cardano/transaction.{
  InlineDatum, Input, NoDatum, Output, OutputReference, Transaction, placeholder,
}
use contracts_library/settings/types.{SettingsDatum} as library_types
use weir/types.{
  Deposit, Junior, Senior, SettingsNft, StoredSettings, Tranche, VaultParams,
  VaultSettings, VaultState, junior_token_name, lovelace, senior_token_name,
  state_token_name,
}
use weir/vault_logic.{
  Wiring, create, deposit, junior_floor_holds, shares_for_deposit, state_value,
  validate, vault_address,
}

// ## Fixtures

const wiring =
  Wiring {
    own: #"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    state_policy: #"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
    stake_script: #"cccccccccccccccccccccccccccccccccccccccccccccccccccccccc",
  }

const maturity = 1_800_000_000_000

const now = 1_700_000_000_000

const settings_nft =
  SettingsNft {
    policy_id: #"dddddddddddddddddddddddddddddddddddddddddddddddddddddddd",
    asset_name: "settings",
  }

const sponsor =
  Address {
    payment_credential: VerificationKey(
      #"eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee",
    ),
    stake_credential: None,
  }

fn params() -> VaultParams {
  VaultParams {
    asset: lovelace,
    min_junior_bps: 2_000,
    junior_bonus_bps: 2_000,
    min_reserve_bps: 3_000,
    yield_script: #"ffffffffffffffffffffffffffffffffffffffffffffffffffffffff",
    settings: None,
    maturity,
    min_request: 10_000_000,
    junior_notice: 604_800_000,
    max_validity_width: 600_000,
  }
}

fn admin_params() -> VaultParams {
  VaultParams { ..params(), settings: Some(settings_nft) }
}

/// 400 ADA sponsor lock, nothing else.
fn fresh_state() -> VaultState {
  VaultState {
    senior_shares: 0,
    junior_shares: 400_000_000,
    senior_value: 0,
    junior_value: 400_000_000,
    deployed: [],
    sponsor,
    sponsor_locked: 400_000_000,
    min_utxo: 2_000_000,
    wound_down: False,
  }
}

fn state_output(p: VaultParams, state: VaultState) -> Output {
  Output {
    address: vault_address(wiring),
    value: state_value(p, wiring, state),
    datum: InlineDatum(state),
    reference_script: None,
  }
}

fn state_input(p: VaultParams, state: VaultState) -> Input {
  Input {
    output_reference: OutputReference {
      transaction_id: #"0101010101010101010101010101010101010101010101010101010101010101",
      output_index: 0,
    },
    output: state_output(p, state),
  }
}

fn logic_tx() -> Transaction {
  Transaction {
    ..placeholder,
    withdrawals: [Pair(Script(wiring.own), 0)],
    validity_range: interval.between(now, now + 60_000),
  }
}

fn create_tx(output: Output) -> Transaction {
  Transaction {
    ..logic_tx(),
    outputs: [output],
    mint: assets.from_asset(wiring.state_policy, state_token_name, 1),
  }
}

/// A deposit of `amount` into `tranche`, minting `minted` shares.
fn deposit_tx(
  p: VaultParams,
  old: VaultState,
  new: VaultState,
  tranche: Tranche,
  minted: Int,
) -> Transaction {
  let name = when tranche is {
    Senior -> senior_token_name
    Junior -> junior_token_name
  }
  Transaction {
    ..logic_tx(),
    inputs: [state_input(p, old)],
    outputs: [state_output(p, new)],
    mint: assets.from_asset(wiring.own, name, minted),
  }
}

fn settings_ref(paused: Bool, wind_down: Bool) -> Input {
  let current: Data = StoredSettings {
    vault: VaultSettings {
      deposits_paused: paused,
      adapters: [],
      wind_down,
      stake_pool: #"00000000000000000000000000000000000000000000000000000000",
    },
  }
  Input {
    output_reference: OutputReference {
      transaction_id: #"0202020202020202020202020202020202020202020202020202020202020202",
      output_index: 0,
    },
    output: Output {
      address: address.from_script(settings_nft.policy_id),
      value: assets.from_lovelace(2_000_000)
        |> assets.add(settings_nft.policy_id, settings_nft.asset_name, 1),
      datum: InlineDatum(
        SettingsDatum { current, next: None, next_apply: None },
      ),
      reference_script: None,
    },
  }
}

/// Fresh state plus a 1,000 ADA senior deposit (junior is 400 of 1,400).
fn senior_deposit() -> (VaultState, VaultState) {
  let old = fresh_state()
  let new = VaultState {
    ..old,
    senior_shares: 1_000_000_000,
    senior_value: 1_000_000_000,
  }
  (old, new)
}

// ## Create

test create_with_sponsor_lock() {
  create(params(), wiring, create_tx(state_output(params(), fresh_state())))
}

test create_without_sponsor_lock() {
  let state = VaultState {
    ..fresh_state(),
    junior_shares: 0,
    junior_value: 0,
    sponsor_locked: 0,
  }
  create(params(), wiring, create_tx(state_output(params(), state)))
}

test create_rejects_invalid_params() fail {
  let bad = VaultParams { ..params(), min_junior_bps: 10_001 }
  create(bad, wiring, create_tx(state_output(bad, fresh_state())))
}

test create_rejects_other_stake_credential() fail {
  let output = Output {
    ..state_output(params(), fresh_state()),
    address: Address {
      payment_credential: Script(wiring.own),
      stake_credential: Some(Inline(VerificationKey(sponsor_key()))),
    },
  }
  create(params(), wiring, create_tx(output))
}

fn sponsor_key() -> ByteArray {
  #"eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee"
}

test create_rejects_stray_token() fail {
  let honest = state_output(params(), fresh_state())
  let output = Output {
    ..honest,
    value: assets.add(honest.value, #"01", "dust", 1),
  }
  create(params(), wiring, create_tx(output))
}

test create_rejects_unbacked_junior_value() fail {
  let state = VaultState { ..fresh_state(), junior_value: 500_000_000 }
  create(params(), wiring, create_tx(state_output(params(), state)))
}

test create_rejects_minting_shares() fail {
  let tx = create_tx(state_output(params(), fresh_state()))
  let mint = assets.add(tx.mint, wiring.own, senior_token_name, 1)
  create(params(), wiring, Transaction { ..tx, mint })
}

test create_rejects_spending_a_vault_utxo() fail {
  let tx = create_tx(state_output(params(), fresh_state()))
  let tx = Transaction { ..tx, inputs: [state_input(params(), fresh_state())] }
  create(params(), wiring, tx)
}

test create_rejects_reference_script() fail {
  let output = Output {
    ..state_output(params(), fresh_state()),
    reference_script: Some(wiring.own),
  }
  create(params(), wiring, create_tx(output))
}

test create_rejects_second_vault_output() fail {
  let output = state_output(params(), fresh_state())
  let junk = Output {
    address: vault_address(wiring),
    value: assets.from_lovelace(2_000_000),
    datum: NoDatum,
    reference_script: None,
  }
  create(
    params(),
    wiring,
    Transaction { ..create_tx(output), outputs: [output, junk] },
  )
}

test create_rejects_starting_wound_down() fail {
  let state = VaultState { ..fresh_state(), wound_down: True }
  create(params(), wiring, create_tx(state_output(params(), state)))
}

// ## Deposit

test senior_deposit_mints_at_par() {
  let (old, new) = senior_deposit()
  deposit(
    params(),
    wiring,
    Senior,
    deposit_tx(params(), old, new, Senior, 1_000_000_000),
  )
}

test junior_deposit_at_existing_price() {
  // 400 shares hold 500 value: 100 deposited buys floor(80) shares.
  let old = VaultState { ..fresh_state(), junior_value: 500_000_000 }
  let new = VaultState {
    ..old,
    junior_shares: 480_000_000,
    junior_value: 600_000_000,
  }
  deposit(
    params(),
    wiring,
    Junior,
    deposit_tx(params(), old, new, Junior, 80_000_000),
  )
}

test deposit_rounds_down() {
  // 3 shares hold 4: depositing 5 buys floor(3.75) = 3.
  let old = VaultState {
    ..fresh_state(),
    junior_shares: 3,
    junior_value: 4,
    sponsor_locked: 3,
  }
  let new = VaultState { ..old, junior_shares: 6, junior_value: 9 }
  deposit(params(), wiring, Junior, deposit_tx(params(), old, new, Junior, 3))
}

test deposit_rejects_rounding_up() fail {
  let old = VaultState {
    ..fresh_state(),
    junior_shares: 3,
    junior_value: 4,
    sponsor_locked: 3,
  }
  let new = VaultState { ..old, junior_shares: 7, junior_value: 9 }
  deposit(params(), wiring, Junior, deposit_tx(params(), old, new, Junior, 4))
}

test senior_deposit_rejects_breaking_junior_floor() fail {
  // Junior 400 of 2,400 total is 16.7%, under 20%.
  let old = fresh_state()
  let new = VaultState {
    ..old,
    senior_shares: 2_000_000_000,
    senior_value: 2_000_000_000,
  }
  deposit(
    params(),
    wiring,
    Senior,
    deposit_tx(params(), old, new, Senior, 2_000_000_000),
  )
}

test junior_floor_is_exact_at_the_boundary() {
  // Junior 400 of 2,000 total is exactly 20%.
  let state = VaultState {
    ..fresh_state(),
    senior_shares: 1_600_000_000,
    senior_value: 1_600_000_000,
  }
  junior_floor_holds(params(), state)
}

test deposit_rejects_mismatched_mint() fail {
  let (old, new) = senior_deposit()
  deposit(
    params(),
    wiring,
    Senior,
    deposit_tx(params(), old, new, Junior, 1_000_000_000),
  )
}

test deposit_rejects_zero() fail {
  let old = fresh_state()
  deposit(params(), wiring, Senior, deposit_tx(params(), old, old, Senior, 0))
}

test deposit_rejects_changing_other_fields() fail {
  let (old, new) = senior_deposit()
  let new = VaultState { ..new, min_utxo: 1_000_000 }
  deposit(
    params(),
    wiring,
    Senior,
    deposit_tx(params(), old, new, Senior, 1_000_000_000),
  )
}

test deposit_rejects_stray_lovelace() fail {
  let (old, new) = senior_deposit()
  let tx = deposit_tx(params(), old, new, Senior, 1_000_000_000)
  expect [output] = tx.outputs
  let output = Output { ..output, value: assets.add(output.value, "", "", 1) }
  deposit(params(), wiring, Senior, Transaction { ..tx, outputs: [output] })
}

test deposit_rejects_worthless_shares() fail {
  // Shares outstanding but no value: the price is undefined.
  let old = VaultState {
    ..fresh_state(),
    junior_value: 0,
    junior_shares: 400_000_000,
  }
  let new = VaultState { ..old, junior_shares: 500_000_000, junior_value: 100 }
  deposit(params(), wiring, Junior, deposit_tx(params(), old, new, Junior, 100))
}

test deposit_rejects_after_maturity() fail {
  let (old, new) = senior_deposit()
  let tx = deposit_tx(params(), old, new, Senior, 1_000_000_000)
  let tx = Transaction {
    ..tx,
    validity_range: interval.between(maturity - 10, maturity),
  }
  deposit(params(), wiring, Senior, tx)
}

test deposit_rejects_unbounded_validity() fail {
  let (old, new) = senior_deposit()
  let tx = deposit_tx(params(), old, new, Senior, 1_000_000_000)
  deposit(
    params(),
    wiring,
    Senior,
    Transaction { ..tx, validity_range: interval.after(now) },
  )
}

test deposit_rejects_wound_down_vault() fail {
  let (old, new) = senior_deposit()
  let old = VaultState { ..old, wound_down: True }
  let new = VaultState { ..new, wound_down: True }
  deposit(
    params(),
    wiring,
    Senior,
    deposit_tx(params(), old, new, Senior, 1_000_000_000),
  )
}

test deposit_rejects_second_vault_input() fail {
  let (old, new) = senior_deposit()
  let tx = deposit_tx(params(), old, new, Senior, 1_000_000_000)
  let extra = state_input(params(), old)
  deposit(
    params(),
    wiring,
    Senior,
    Transaction { ..tx, inputs: [extra, ..tx.inputs] },
  )
}

test deposit_open_with_admin() {
  let (old, new) = senior_deposit()
  let tx = deposit_tx(admin_params(), old, new, Senior, 1_000_000_000)
  let tx = Transaction { ..tx, reference_inputs: [settings_ref(False, False)] }
  deposit(admin_params(), wiring, Senior, tx)
}

test deposit_rejects_missing_settings() fail {
  let (old, new) = senior_deposit()
  deposit(
    admin_params(),
    wiring,
    Senior,
    deposit_tx(admin_params(), old, new, Senior, 1_000_000_000),
  )
}

test deposit_rejects_while_paused() fail {
  let (old, new) = senior_deposit()
  let tx = deposit_tx(admin_params(), old, new, Senior, 1_000_000_000)
  let tx = Transaction { ..tx, reference_inputs: [settings_ref(True, False)] }
  deposit(admin_params(), wiring, Senior, tx)
}

test deposit_rejects_after_wind_down_signal() fail {
  let (old, new) = senior_deposit()
  let tx = deposit_tx(admin_params(), old, new, Senior, 1_000_000_000)
  let tx = Transaction { ..tx, reference_inputs: [settings_ref(False, True)] }
  deposit(admin_params(), wiring, Senior, tx)
}

// ## Properties

/// (amount, shares, value), all positive.
fn priced_deposit() -> Fuzzer<(Int, Int, Int)> {
  fuzz.tuple3(
    fuzz.int_between(1, 1_000_000_000_000),
    fuzz.int_between(1, 1_000_000_000_000),
    fuzz.int_between(1, 1_000_000_000_000),
  )
}

/// Minted shares are the largest count worth no more than the deposit:
/// rounding favours the vault, by less than one share.
test prop_deposit_rounds_for_the_vault(case via priced_deposit()) {
  let (amount, shares, value) = case
  expect Some(minted) = shares_for_deposit(amount, shares, value)
  and {
    minted * value <= amount * shares,
    ( minted + 1 ) * value > amount * shares,
  }
}

/// A deposit never lowers the tranche's share price.
test prop_deposit_keeps_share_price(case via priced_deposit()) {
  let (amount, shares, value) = case
  expect Some(minted) = shares_for_deposit(amount, shares, value)
  // (value + amount) / (shares + minted) >= value / shares
  ( value + amount ) * shares >= value * ( shares + minted )
}

/// A junior deposit priced by `shares_for_deposit` is accepted at any
/// price (or mints nothing and is rejected).
test prop_priced_junior_deposit_is_accepted(case via priced_deposit()) {
  let (amount, shares, value) = case
  expect Some(minted) = shares_for_deposit(amount, shares, value)
  let old = VaultState {
    ..fresh_state(),
    junior_shares: shares,
    junior_value: value,
    sponsor_locked: 0,
  }
  let new = VaultState {
    ..old,
    junior_shares: shares + minted,
    junior_value: value + amount,
  }
  let tx = deposit_tx(params(), old, new, Junior, minted)
  expect [input] = tx.inputs
  expect [output] = tx.outputs
  let added = assets.lovelace_of(output.value) - assets.lovelace_of(
    input.output.value,
  )
  ( minted == 0 || deposit(params(), wiring, Junior, tx) ) && added == amount
}

/// Conservation: a deposit whose state output holds any amount other
/// than old reserve + deposit is rejected.
test prop_deposit_rejects_value_drift(
  drift via fuzz.either(
    fuzz.int_between(-1_000_000_000, -1),
    fuzz.int_between(1, 1_000_000_000),
  ),
) fail {
  let (old, new) = senior_deposit()
  let tx = deposit_tx(params(), old, new, Senior, 1_000_000_000)
  expect [output] = tx.outputs
  let output = Output {
    ..output,
    value: assets.add(output.value, "", "", drift),
  }
  deposit(params(), wiring, Senior, Transaction { ..tx, outputs: [output] })
}

test validate_rejects_state_mint_outside_create() fail {
  let (old, new) = senior_deposit()
  let tx = deposit_tx(params(), old, new, Senior, 1_000_000_000)
  let mint = assets.add(tx.mint, wiring.state_policy, state_token_name, 1)
  validate(params(), wiring, Deposit(Senior), Transaction { ..tx, mint })
}
