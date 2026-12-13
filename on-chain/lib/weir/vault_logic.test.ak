//// Tests for `weir/vault_logic`: Create, Fill, PlaceOrder, Cancel, Request, Admit,
//// Settle, WindDown, Release and Close.

use aiken/collection/list
use aiken/fuzz
use aiken/interval
use cardano/address.{Address, Inline, Script, VerificationKey}
use cardano/assets
use cardano/certificate.{
  AlwaysAbstain, AlwaysNoConfidence, Certificate, DelegateBoth,
  DelegateCredential, RegisterAndDelegateCredential, UnregisterCredential,
}
use cardano/transaction.{
  InlineDatum, Input, NoDatum, Output, OutputReference, ScriptPurpose,
  Transaction, Withdraw, placeholder,
}
use contracts_library/settings/types.{SettingsDatum} as library_types
use weir/types.{
  AdapterAction, AdapterCall, AdapterEntry, Admit, Cancel, Close, Deploy,
  DepositOrder, Fill, Harvest, Junior, PlaceOrder, Position, QueueElement,
  QueueEntry, QueueLink, QueueNode, QueueRoot, Recall, Redeem, Release, Request,
  Senior, SettingsNft, Settle, StoredSettings, Supply, Tranche, VaultAsset,
  VaultParams, VaultSettings, VaultState, WindDown, YieldSplit,
  genesis_token_name, junior_token_name, lovelace, order_token_name, position,
  queue_end, queue_node_key, queue_node_name, queue_root_name, queue_unlinked,
  senior_token_name, share_token_name, state_token_name,
}
use weir/vault_logic.{
  Wiring, create, fill, junior_floor_holds, payout_for, shares_for_deposit,
  state_value, validate, vault_address,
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
    min_reserve_bps: 3_000,
    yield_script: #"ffffffffffffffffffffffffffffffffffffffffffffffffffffffff",
    adapters: [],
    settings: None,
    maturity,
    junior_notice: 604_800_000,
    max_validity_width: 600_000,
    admit_delay: 300_000,
    operator: VerificationKey(operator_key),
    fill_batch: 3,
    max_deployed_entries: 2,
  }
}

const operator_key = #"44444444444444444444444444444444444444444444444444444444"

const depositor_key =
  #"55555555555555555555555555555555555555555555555555555555"

const depositor =
  Address {
    payment_credential: VerificationKey(depositor_key),
    stake_credential: None,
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
    stake_deposit: 2_000_000,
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

fn genesis_output() -> Output {
  Output {
    address: vault_address(wiring),
    value: assets.from_lovelace(1_500_000)
      |> assets.add(wiring.own, genesis_token_name, 1),
    datum: NoDatum,
    reference_script: None,
  }
}

fn genesis_ref() -> Input {
  Input {
    output_reference: OutputReference {
      transaction_id: #"0303030303030303030303030303030303030303030303030303030303030303",
      output_index: 3,
    },
    output: genesis_output(),
  }
}

const pool = #"33333333333333333333333333333333333333333333333333333333"

fn stake_registration(deposit: Int) -> Certificate {
  RegisterAndDelegateCredential {
    credential: Script(wiring.stake_script),
    delegate: DelegateBoth {
      stake_pool: pool,
      delegate_representative: AlwaysAbstain,
    },
    deposit,
  }
}

fn create_tx(output: Output) -> Transaction {
  Transaction {
    ..logic_tx(),
    certificates: [stake_registration(2_000_000)],
    outputs: [
      output,
      queue_output(empty_root(Senior)),
      queue_output(empty_root(Junior)),
      genesis_output(),
    ],
    mint: assets.from_asset(wiring.state_policy, state_token_name, 1)
      |> assets.add(wiring.own, genesis_token_name, 1)
      |> assets.add(wiring.own, queue_root_name(Senior), 1)
      |> assets.add(wiring.own, queue_root_name(Junior), 1),
  }
}

fn empty_root(tranche: Tranche) -> QueueElement {
  QueueRoot { tranche, min_utxo: 2_000_000, next: queue_end }
}

/// The exact value a queue UTxO must hold.
fn queue_value(element: QueueElement) -> assets.Assets {
  when element is {
    QueueRoot { tranche, min_utxo, .. } ->
      assets.from_lovelace(min_utxo)
        |> assets.add(wiring.own, queue_root_name(tranche), 1)
    QueueNode { key, entry, .. } ->
      assets.from_lovelace(entry.min_utxo)
        |> assets.add(wiring.own, share_token_name(entry.tranche), entry.shares)
        |> assets.add(wiring.own, queue_node_name(key), 1)
  }
}

fn queue_output(element: QueueElement) -> Output {
  Output {
    address: vault_address(wiring),
    value: queue_value(element),
    datum: InlineDatum(element),
    reference_script: None,
  }
}

/// A queue input at outref `#05..05#index`.
fn queue_input(element: QueueElement, index: Int) -> Input {
  Input {
    output_reference: OutputReference {
      transaction_id: #"0505050505050505050505050505050505050505050505050505050505050505",
      output_index: index,
    },
    output: queue_output(element),
  }
}

fn relink(element: QueueElement, next: QueueLink) -> QueueElement {
  when element is {
    QueueRoot { tranche, min_utxo, .. } -> QueueRoot { tranche, min_utxo, next }
    QueueNode { key, entry, .. } -> QueueNode { key, entry, next }
  }
}

fn order_of(tranche: Tranche, expires_at: Int) -> DepositOrder {
  DepositOrder { owner: depositor, tranche, min_utxo: 2_000_000, expires_at }
}

fn order_output(order: DepositOrder, amount: Int) -> Output {
  Output {
    address: vault_address(wiring),
    value: assets.from_lovelace(order.min_utxo + amount)
      |> assets.add(wiring.own, order_token_name, 1),
    datum: InlineDatum(order),
    reference_script: None,
  }
}

fn order_input(order: DepositOrder, amount: Int, index: Int) -> Input {
  Input {
    output_reference: OutputReference {
      transaction_id: #"0404040404040404040404040404040404040404040404040404040404040404",
      output_index: index,
    },
    output: order_output(order, amount),
  }
}

fn share_output(tranche: Tranche, minted: Int) -> Output {
  Output {
    address: depositor,
    value: assets.from_lovelace(2_000_000)
      |> assets.add(wiring.own, share_token_name(tranche), minted),
    datum: NoDatum,
    reference_script: None,
  }
}

fn value_of(state: VaultState, tranche: Tranche) -> Int {
  when tranche is {
    Senior -> state.senior_value
    Junior -> state.junior_value
  }
}

/// Both roots empty, read to prove nothing is payable.
fn empty_queue_refs() -> List<Input> {
  [
    genesis_ref(),
    queue_input(empty_root(Senior), 7),
    queue_input(empty_root(Junior), 8),
  ]
}

/// A Fill of one order into `tranche` (its value change from `old` to
/// `new`), minting `minted` shares and paying nothing.
fn deposit_tx(
  p: VaultParams,
  old: VaultState,
  new: VaultState,
  tranche: Tranche,
  minted: Int,
) -> Transaction {
  let amount = value_of(new, tranche) - value_of(old, tranche)
  Transaction {
    ..logic_tx(),
    inputs: [
      state_input(p, old),
      order_input(order_of(tranche, maturity), amount, 0),
    ],
    reference_inputs: empty_queue_refs(),
    outputs: [state_output(p, new), share_output(tranche, minted)],
    mint: assets.from_asset(wiring.own, share_token_name(tranche), minted)
      |> assets.add(wiring.own, order_token_name, -1),
    extra_signatories: [operator_key],
  }
}

/// Deposit tests run as single-order Fills.
fn deposit(
  p: VaultParams,
  w: Wiring,
  _tranche: Tranche,
  tx: Transaction,
) -> Bool {
  fill(p, w, tx)
}

fn settings_ref(paused: Bool, wind_down: Bool) -> Input {
  let current: Data = StoredSettings {
    vault: VaultSettings {
      deposits_paused: paused,
      adapters: [],
      wind_down,
      stake_pool: #"00000000000000000000000000000000000000000000000000000000",
      operator: VerificationKey(operator_key),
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

test create_rejects_extra_vault_output() fail {
  let tx = create_tx(state_output(params(), fresh_state()))
  let junk = Output {
    address: vault_address(wiring),
    value: assets.from_lovelace(2_000_000),
    datum: NoDatum,
    reference_script: None,
  }
  create(
    params(),
    wiring,
    Transaction { ..tx, outputs: list.concat(tx.outputs, [junk]) },
  )
}

test create_rejects_root_with_a_link() fail {
  let tx = create_tx(state_output(params(), fresh_state()))
  expect [state, senior, _, genesis] = tx.outputs
  let junior = queue_output(
    relink(empty_root(Junior), QueueLink { at: now, key: #"a1" }),
  )
  create(
    params(),
    wiring,
    Transaction { ..tx, outputs: [state, senior, junior, genesis] },
  )
}

/// A root must start at the end marker, never as unlinked.
test create_rejects_unlinked_root() fail {
  let tx = create_tx(state_output(params(), fresh_state()))
  expect [state, senior, _, genesis] = tx.outputs
  let junior = queue_output(relink(empty_root(Junior), queue_unlinked))
  create(
    params(),
    wiring,
    Transaction { ..tx, outputs: [state, senior, junior, genesis] },
  )
}

test create_rejects_swapped_roots() fail {
  let tx = create_tx(state_output(params(), fresh_state()))
  expect [state, senior, junior, genesis] = tx.outputs
  create(
    params(),
    wiring,
    Transaction { ..tx, outputs: [state, junior, senior, genesis] },
  )
}

test create_rejects_missing_root() fail {
  let tx = create_tx(state_output(params(), fresh_state()))
  expect [state, senior, _, genesis] = tx.outputs
  let mint = assets.add(tx.mint, wiring.own, queue_root_name(Junior), -1)
  create(
    params(),
    wiring,
    Transaction { ..tx, outputs: [state, senior, genesis], mint },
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

/// F4: without the genesis marker the state may be forged (NFT minted
/// outside Create, no queue roots), so deposits are refused.
test deposit_rejects_without_genesis() fail {
  let (old, new) = senior_deposit()
  let tx = deposit_tx(params(), old, new, Senior, 1_000_000_000)
  deposit(
    params(),
    wiring,
    Senior,
    Transaction { ..tx, reference_inputs: list.drop(empty_queue_refs(), 1) },
  )
}

test deposit_rejects_genesis_of_another_policy() fail {
  let (old, new) = senior_deposit()
  let tx = deposit_tx(params(), old, new, Senior, 1_000_000_000)
  let fake = Input {
    ..genesis_ref(),
    output: Output {
      ..genesis_output(),
      value: assets.from_lovelace(1_500_000)
        |> assets.add(#"0101", genesis_token_name, 1),
    },
  }
  deposit(
    params(),
    wiring,
    Senior,
    Transaction {
      ..tx,
      reference_inputs: [fake, ..list.drop(empty_queue_refs(), 1)],
    },
  )
}

test create_rejects_missing_genesis() fail {
  let tx = create_tx(state_output(params(), fresh_state()))
  expect [state, senior, junior, _] = tx.outputs
  let mint = assets.add(tx.mint, wiring.own, genesis_token_name, -1)
  create(
    params(),
    wiring,
    Transaction { ..tx, outputs: [state, senior, junior], mint },
  )
}

test create_rejects_genesis_with_extra_token() fail {
  let tx = create_tx(state_output(params(), fresh_state()))
  expect [state, senior, junior, genesis] = tx.outputs
  let genesis = Output {
    ..genesis,
    value: assets.add(genesis.value, #"0101", "x", 1),
  }
  create(
    params(),
    wiring,
    Transaction { ..tx, outputs: [state, senior, junior, genesis] },
  )
}

/// The genesis UTxO can never be spent: every transition rejects it as
/// an input.
test settle_rejects_spending_genesis() fail {
  let tx = settle_seniors()
  validate_settle(
    Senior,
    Transaction { ..tx, inputs: [genesis_ref(), ..tx.inputs] },
  )
}

test admit_rejects_spending_genesis() fail {
  let tx = admit_tx(empty_root(Senior), [unlinked_a()])
  validate_admit(
    Senior,
    Transaction { ..tx, inputs: [genesis_ref(), ..tx.inputs] },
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
  let tx = Transaction {
    ..tx,
    reference_inputs: [settings_ref(False, False), ..empty_queue_refs()],
  }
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
  let tx = Transaction {
    ..tx,
    reference_inputs: [settings_ref(True, False), ..empty_queue_refs()],
  }
  deposit(admin_params(), wiring, Senior, tx)
}

test deposit_rejects_after_wind_down_signal() fail {
  let (old, new) = senior_deposit()
  let tx = deposit_tx(admin_params(), old, new, Senior, 1_000_000_000)
  let tx = Transaction {
    ..tx,
    reference_inputs: [settings_ref(False, True), ..empty_queue_refs()],
  }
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
  expect [input, ..] = tx.inputs
  expect [output, ..] = tx.outputs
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
  validate(params(), wiring, Fill, Transaction { ..tx, mint })
}

// ## Queue fixtures

const owner =
  Address {
    payment_credential: VerificationKey(
      #"99999999999999999999999999999999999999999999999999999999",
    ),
    stake_credential: None,
  }

/// Senior 1,000 / 1,000 shares; junior 400 / 400 (100 locked).
fn funded_state() -> VaultState {
  VaultState {
    ..fresh_state(),
    senior_shares: 1_000_000_000,
    senior_value: 1_000_000_000,
    sponsor_locked: 100_000_000,
  }
}

/// Request times: `t_a < t_b < t_c`. `t_a` is the upper bound of
/// `logic_tx()`'s validity range.
const t_a = now + 60_000

const t_b = now + 61_000

const t_c = now + 62_000

fn entry_at(tranche: Tranche, shares: Int, at: Int) -> QueueEntry {
  QueueEntry { owner, tranche, shares, inserted_at: at, min_utxo: 2_000_000 }
}

fn entry(tranche: Tranche, shares: Int) -> QueueEntry {
  entry_at(tranche, shares, t_a)
}

const key_a = #"a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1"

const key_b = #"b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2"

const key_c = #"c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3"

fn node(key: ByteArray, e: QueueEntry, next: QueueLink) -> QueueElement {
  QueueNode { key, entry: e, next }
}

/// The link pointing at `element`, a node.
fn link_to(element: QueueElement) -> QueueLink {
  expect QueueNode { key, entry: e, .. } = element
  position(key, e)
}

fn entry_of(element: QueueElement) -> QueueEntry {
  expect QueueNode { entry, .. } = element
  entry
}

// ## Request

const seed =
  OutputReference {
    transaction_id: #"0606060606060606060606060606060606060606060606060606060606060606",
    output_index: 3,
  }

fn seed_input() -> Input {
  Input {
    output_reference: seed,
    output: Output {
      address: owner,
      value: assets.from_lovelace(10_000_000)
        |> assets.add(wiring.own, senior_token_name, 1_000_000_000),
      datum: NoDatum,
      reference_script: None,
    },
  }
}

/// Request `e`: spend the seed, create its unlinked node.
fn request_tx(e: QueueEntry) -> Transaction {
  let key = queue_node_key(seed)
  Transaction {
    ..logic_tx(),
    inputs: [seed_input()],
    outputs: [queue_output(node(key, e, queue_unlinked))],
    mint: assets.from_asset(wiring.own, queue_node_name(key), 1),
  }
}

fn validate_request(tranche: Tranche, tx: Transaction) -> Bool {
  validate(params(), wiring, Request { tranche, seed }, tx)
}

fn senior_request() -> Transaction {
  request_tx(entry(Senior, 200_000_000))
}

/// `senior_request` with its node's output replaced by `element`.
fn with_node(tx: Transaction, element: QueueElement) -> Transaction {
  Transaction { ..tx, outputs: [queue_output(element)] }
}

fn with_entry(tx: Transaction, e: QueueEntry) -> Transaction {
  with_node(tx, node(queue_node_key(seed), e, queue_unlinked))
}

test request_creates_unlinked_node() {
  validate_request(Senior, senior_request())
}

test request_junior() {
  validate_request(Junior, request_tx(entry(Junior, 50_000_000)))
}

test request_accepts_one_share() {
  validate_request(Senior, request_tx(entry(Senior, 1)))
}

test request_ignores_reference_inputs() {
  let tx = senior_request()
  validate_request(
    Senior,
    Transaction {
      ..tx,
      reference_inputs: [state_input(params(), funded_state())],
    },
  )
}

test request_rejects_unspent_seed() fail {
  validate_request(Senior, Transaction { ..senior_request(), inputs: [] })
}

test request_rejects_chosen_key() fail {
  let tx = senior_request()
  validate_request(
    Senior,
    Transaction {
      ..with_node(tx, node(key_a, entry(Senior, 200_000_000), queue_unlinked)),
      mint: assets.from_asset(wiring.own, queue_node_name(key_a), 1),
    },
  )
}

test request_rejects_linked_node() fail {
  let key = queue_node_key(seed)
  validate_request(
    Senior,
    with_node(
      senior_request(),
      node(key, entry(Senior, 200_000_000), queue_end),
    ),
  )
}

test request_rejects_spending_a_vault_utxo() fail {
  let tx = senior_request()
  validate_request(
    Senior,
    Transaction {
      ..tx,
      inputs: [seed_input(), queue_input(empty_root(Senior), 0)],
    },
  )
}

test request_rejects_wrong_entry_tranche() fail {
  validate_request(Junior, senior_request())
}

test request_rejects_zero_shares() fail {
  validate_request(Senior, request_tx(entry(Senior, 0)))
}

test request_rejects_backdating() fail {
  validate_request(
    Senior,
    with_entry(senior_request(), entry_at(Senior, 200_000_000, t_a - 1)),
  )
}

test request_rejects_wide_validity() fail {
  validate_request(
    Senior,
    Transaction {
      ..senior_request(),
      validity_range: interval.between(t_a - 600_001, t_a),
    },
  )
}

test request_rejects_unbounded_validity() fail {
  validate_request(
    Senior,
    Transaction { ..senior_request(), validity_range: interval.after(now) },
  )
}

/// A request time equal to a marker's could be confused with it.
test request_rejects_marker_time() fail {
  let at = types.link_at_max
  validate_request(
    Senior,
    Transaction {
      ..with_entry(senior_request(), entry_at(Senior, 200_000_000, at)),
      validity_range: interval.between(at - 1, at),
    },
  )
}

test request_rejects_vault_owner() fail {
  validate_request(
    Senior,
    with_entry(
      senior_request(),
      QueueEntry { ..entry(Senior, 200_000_000), owner: vault_address(wiring) },
    ),
  )
}

test request_rejects_unpayable_owner() fail {
  let bad = Address {
    payment_credential: VerificationKey(sponsor_key()),
    stake_credential: Some(Inline(VerificationKey(#"01"))),
  }
  validate_request(
    Senior,
    with_entry(
      senior_request(),
      QueueEntry { ..entry(Senior, 200_000_000), owner: bad },
    ),
  )
}

test request_rejects_pointer_owner() fail {
  let bad = Address {
    payment_credential: VerificationKey(sponsor_key()),
    stake_credential: Some(
      address.Pointer {
        slot_number: 1,
        transaction_index: 0,
        certificate_index: 0,
      },
    ),
  }
  validate_request(
    Senior,
    with_entry(
      senior_request(),
      QueueEntry { ..entry(Senior, 200_000_000), owner: bad },
    ),
  )
}

test request_rejects_stray_node_value() fail {
  let tx = senior_request()
  expect [out] = tx.outputs
  validate_request(
    Senior,
    Transaction {
      ..tx,
      outputs: [Output { ..out, value: assets.add(out.value, "", "", 1) }],
    },
  )
}

test request_rejects_node_elsewhere() fail {
  let tx = senior_request()
  expect [out] = tx.outputs
  validate_request(
    Senior,
    Transaction { ..tx, outputs: [Output { ..out, address: owner }] },
  )
}

test request_rejects_minting_shares() fail {
  let tx = senior_request()
  let mint = assets.add(tx.mint, wiring.own, senior_token_name, 1)
  validate_request(Senior, Transaction { ..tx, mint })
}

test request_rejects_stake_reward_withdrawal() fail {
  validate_request(
    Senior,
    Transaction {
      ..senior_request(),
      withdrawals: [
        Pair(Script(wiring.own), 0),
        Pair(Script(wiring.stake_script), 5_000_000),
      ],
    },
  )
}

test create_rejects_unpayable_sponsor() fail {
  let state = VaultState {
    ..fresh_state(),
    sponsor: address.from_verification_key(#"0102"),
  }
  validate(
    params(),
    wiring,
    types.Create,
    create_tx(state_output(params(), state)),
  )
}

test create_rejects_vault_as_sponsor() fail {
  let state = VaultState { ..fresh_state(), sponsor: vault_address(wiring) }
  validate(
    params(),
    wiring,
    types.Create,
    create_tx(state_output(params(), state)),
  )
}

test create_rejects_stake_reward_withdrawal() fail {
  let tx = create_tx(state_output(params(), fresh_state()))
  validate(
    params(),
    wiring,
    types.Create,
    Transaction {
      ..tx,
      withdrawals: [
        Pair(Script(wiring.own), 0),
        Pair(Script(wiring.stake_script), 0),
      ],
    },
  )
}

// ## Admit

/// Unlinked senior nodes at `t_a`, `t_b`, `t_c`.
fn unlinked_a() -> QueueElement {
  node(key_a, entry_at(Senior, 200_000_000, t_a), queue_unlinked)
}

fn unlinked_b() -> QueueElement {
  node(key_b, entry_at(Senior, 100_000_000, t_b), queue_unlinked)
}

fn unlinked_c() -> QueueElement {
  node(key_c, entry_at(Senior, 50_000_000, t_c), queue_unlinked)
}

/// Link `run` (unlinked, in position order) after `anchor`. Inputs in
/// ledger order are not positional; outputs are: anchor, then the run.
fn admit_tx(anchor: QueueElement, run: List<QueueElement>) -> Transaction {
  expect [first, ..] = run
  let links = list.concat(
    list.drop(list.map(run, link_to), 1),
    [link_of(anchor)],
  )
  Transaction {
    ..logic_tx(),
    inputs: list.indexed_map(
      [anchor, ..run],
      fn(i, element) { queue_input(element, i) },
    ),
    outputs: [
      queue_output(relink(anchor, link_to(first))),
      ..list.map2(run, links, fn(n, link) { queue_output(relink(n, link)) })
    ],
  }
}

fn link_of(element: QueueElement) -> QueueLink {
  when element is {
    QueueRoot { next, .. } -> next
    QueueNode { next, .. } -> next
  }
}

fn validate_admit(tranche: Tranche, tx: Transaction) -> Bool {
  validate(params(), wiring, Admit(tranche), tx)
}

/// root -> a, in a fully admitted list.
fn root_to_a() -> QueueElement {
  relink(empty_root(Senior), link_to(unlinked_a()))
}

fn linked_a(next: QueueLink) -> QueueElement {
  relink(unlinked_a(), next)
}

test admit_into_empty_list() {
  validate_admit(Senior, admit_tx(empty_root(Senior), [unlinked_a()]))
}

test admit_a_run_of_three() {
  validate_admit(
    Senior,
    admit_tx(empty_root(Senior), [unlinked_a(), unlinked_b(), unlinked_c()]),
  )
}

test admit_after_a_linked_node() {
  validate_admit(Senior, admit_tx(linked_a(queue_end), [unlinked_b()]))
}

test admit_between_two_nodes() {
  // a -> c; b sorts between them.
  let c = relink(unlinked_c(), queue_end)
  validate_admit(Senior, admit_tx(linked_a(link_to(c)), [unlinked_b()]))
}

test admit_follows_tokens_not_input_order() {
  let tx = admit_tx(empty_root(Senior), [unlinked_a(), unlinked_b()])
  validate_admit(Senior, Transaction { ..tx, inputs: list.reverse(tx.inputs) })
}

test admit_rejects_an_empty_run() fail {
  let tx = admit_tx(empty_root(Senior), [unlinked_a()])
  expect [anchor, _] = tx.outputs
  expect [root_in, _] = tx.inputs
  validate_admit(
    Senior,
    Transaction {
      ..tx,
      inputs: [root_in],
      outputs: [Output { ..anchor, datum: InlineDatum(empty_root(Senior)) }],
    },
  )
}

test admit_rejects_run_out_of_order() fail {
  let tx = admit_tx(empty_root(Senior), [unlinked_a(), unlinked_b()])
  expect [root, a, b] = tx.outputs
  validate_admit(Senior, Transaction { ..tx, outputs: [root, b, a] })
}

test admit_rejects_skipping_ahead_of_the_anchor_link() fail {
  // root -> a; b sorts after a, so it cannot go between root and a.
  validate_admit(Senior, admit_tx(root_to_a(), [unlinked_b()]))
}

test admit_rejects_node_before_its_anchor() fail {
  // Anchor b; a sorts before b.
  let b = relink(unlinked_b(), queue_end)
  validate_admit(Senior, admit_tx(b, [unlinked_a()]))
}

/// F9: an unlinked node is not reachable, so linking after it would
/// strand the run.
test admit_rejects_an_unlinked_anchor() fail {
  validate_admit(Senior, admit_tx(unlinked_a(), [unlinked_b()]))
}

test admit_rejects_relinking_a_linked_node() fail {
  validate_admit(Senior, admit_tx(empty_root(Senior), [linked_a(queue_end)]))
}

test admit_rejects_a_wrong_written_link() fail {
  let tx = admit_tx(empty_root(Senior), [unlinked_a(), unlinked_b()])
  expect [root, a, b] = tx.outputs
  let off = QueueLink { at: t_b + 1, key: key_b }
  let a = Output { ..a, datum: InlineDatum(relink(unlinked_a(), off)) }
  validate_admit(Senior, Transaction { ..tx, outputs: [root, a, b] })
}

test admit_rejects_dropping_the_old_link() fail {
  // a -> c; admitting b must hand c's link to b.
  let c = relink(unlinked_c(), queue_end)
  let tx = admit_tx(linked_a(link_to(c)), [unlinked_b()])
  expect [a, b] = tx.outputs
  let b = Output { ..b, datum: InlineDatum(relink(unlinked_b(), queue_end)) }
  validate_admit(Senior, Transaction { ..tx, outputs: [a, b] })
}

test admit_rejects_an_unmatched_unlinked_input() fail {
  let tx = admit_tx(empty_root(Senior), [unlinked_a()])
  validate_admit(
    Senior,
    Transaction {
      ..tx,
      inputs: list.concat(tx.inputs, [queue_input(unlinked_b(), 7)]),
    },
  )
}

test admit_rejects_other_tranche_anchor() fail {
  validate_admit(Junior, admit_tx(empty_root(Senior), [unlinked_a()]))
}

test admit_rejects_other_tranche_node() fail {
  let junior = node(key_a, entry_at(Junior, 50_000_000, t_a), queue_unlinked)
  validate_admit(Senior, admit_tx(empty_root(Senior), [junior]))
}

test admit_rejects_minting() fail {
  let tx = admit_tx(empty_root(Senior), [unlinked_a()])
  validate_admit(
    Senior,
    Transaction {
      ..tx,
      mint: assets.from_asset(wiring.own, senior_token_name, 1),
    },
  )
}

test admit_rejects_spending_the_state() fail {
  let tx = admit_tx(empty_root(Senior), [unlinked_a()])
  validate_admit(
    Senior,
    Transaction {
      ..tx,
      inputs: [state_input(params(), funded_state()), ..tx.inputs],
    },
  )
}

/// A lovelace top-up on a continued node raises its `min_utxo`; the
/// owner gets it back at payout.
test admit_accepts_a_lovelace_top_up() {
  let tx = admit_tx(empty_root(Senior), [unlinked_a()])
  expect [root, _] = tx.outputs
  let e = QueueEntry {
    ..entry_at(Senior, 200_000_000, t_a),
    min_utxo: 3_000_000,
  }
  let a = queue_output(node(key_a, e, queue_end))
  validate_admit(Senior, Transaction { ..tx, outputs: [root, a] })
}

test admit_rejects_lowering_min_utxo() fail {
  let tx = admit_tx(empty_root(Senior), [unlinked_a()])
  expect [root, _] = tx.outputs
  let e = QueueEntry {
    ..entry_at(Senior, 200_000_000, t_a),
    min_utxo: 1_000_000,
  }
  let a = queue_output(node(key_a, e, queue_end))
  validate_admit(Senior, Transaction { ..tx, outputs: [root, a] })
}

test admit_rejects_a_token_top_up() fail {
  let tx = admit_tx(empty_root(Senior), [unlinked_a()])
  expect [root, a] = tx.outputs
  let a = Output { ..a, value: assets.add(a.value, #"0101", "x", 1) }
  validate_admit(Senior, Transaction { ..tx, outputs: [root, a] })
}

test admit_rejects_an_owner_swap() fail {
  let tx = admit_tx(empty_root(Senior), [unlinked_a()])
  expect [root, _] = tx.outputs
  let e = QueueEntry {
    ..entry_at(Senior, 200_000_000, t_a),
    owner: address.from_verification_key(sponsor_key()),
  }
  let a = queue_output(node(key_a, e, queue_end))
  validate_admit(Senior, Transaction { ..tx, outputs: [root, a] })
}

// ## Settle

/// Late enough to pay every node at `t_a .. t_c` past `admit_delay`.
const settle_from = t_c + 300_000

fn payout(e: QueueEntry, amount: Int) -> Output {
  Output {
    address: e.owner,
    value: assets.from_lovelace(e.min_utxo + amount),
    datum: NoDatum,
    reference_script: None,
  }
}

/// `entries` linked in order, the last to `end`.
fn chain(
  entries: List<(ByteArray, QueueEntry)>,
  end: QueueLink,
) -> List<QueueElement> {
  when entries is {
    [] -> []
    [(key, e), ..rest] -> {
      let next = when rest is {
        [] -> end
        [(k, later), ..] -> position(k, later)
      }
      [node(key, e, next), ..chain(rest, end)]
    }
  }
}

/// Settle `nodes` (in list order, following `root`) from `old` into
/// `new`, paying `amounts`. Junior settles read an empty senior root.
fn settle_tx(
  old: VaultState,
  new: VaultState,
  root: QueueElement,
  nodes: List<QueueElement>,
  amounts: List<Int>,
) -> Transaction {
  expect QueueRoot { tranche, .. } = root
  let paid = list.foldl(nodes, 0, fn(n, sum) { sum + entry_of(n).shares })
  let burn = list.foldl(
    nodes,
    assets.from_asset(wiring.own, share_token_name(tranche), -paid),
    fn(n, acc) {
      expect QueueNode { key, .. } = n
      assets.add(acc, wiring.own, queue_node_name(key), -1)
    },
  )
  let rest_link = when list.last(nodes) is {
    Some(QueueNode { next, .. }) -> next
    _ -> fail
  }
  Transaction {
    ..logic_tx(),
    validity_range: interval.between(settle_from, settle_from + 60_000),
    inputs: [
      state_input(params(), old),
      queue_input(root, 0),
      ..list.indexed_map(nodes, fn(i, n) { queue_input(n, i + 1) })
    ],
    reference_inputs: when tranche is {
      Senior -> []
      Junior -> [queue_input(empty_root(Senior), 9)]
    },
    outputs: [
      state_output(params(), new),
      queue_output(relink(root, rest_link)),
      ..list.map2(nodes, amounts, fn(n, a) { payout(entry_of(n), a) })
    ],
    mint: burn,
  }
}

/// Senior list: root -> a (200) -> b (100).
fn two_seniors() -> List<QueueElement> {
  chain(
    [
      (key_a, entry_at(Senior, 200_000_000, t_a)),
      (key_b, entry_at(Senior, 100_000_000, t_b)),
    ],
    queue_end,
  )
}

fn senior_root() -> QueueElement {
  expect [a, ..] = two_seniors()
  relink(empty_root(Senior), link_to(a))
}

fn seniors_paid() -> VaultState {
  VaultState {
    ..funded_state(),
    senior_shares: 700_000_000,
    senior_value: 700_000_000,
  }
}

fn settle_seniors() -> Transaction {
  settle_tx(
    funded_state(),
    seniors_paid(),
    senior_root(),
    two_seniors(),
    [200_000_000, 100_000_000],
  )
}

fn validate_settle(tranche: Tranche, tx: Transaction) -> Bool {
  validate(params(), wiring, Settle(tranche), tx)
}

test settle_pays_seniors_in_order() {
  validate_settle(Senior, settle_seniors())
}

test settle_pays_a_prefix_of_the_list() {
  // root -> a -> b; pay a only. The root then points at b.
  expect [a, _] = two_seniors()
  let new = VaultState {
    ..funded_state(),
    senior_shares: 800_000_000,
    senior_value: 800_000_000,
  }
  validate_settle(
    Senior,
    settle_tx(funded_state(), new, senior_root(), [a], [200_000_000]),
  )
}

test settle_follows_links_not_input_order() {
  let tx = settle_seniors()
  validate_settle(Senior, Transaction { ..tx, inputs: list.reverse(tx.inputs) })
}

test settle_rejects_skipping_the_head() fail {
  expect [_, b] = two_seniors()
  let new = VaultState {
    ..funded_state(),
    senior_shares: 900_000_000,
    senior_value: 900_000_000,
  }
  validate_settle(
    Senior,
    settle_tx(funded_state(), new, senior_root(), [b], [100_000_000]),
  )
}

test settle_rejects_paying_from_an_empty_queue() fail {
  let tx = settle_seniors()
  expect [state, _, ..payouts] = tx.outputs
  let inputs = list.map(
    tx.inputs,
    fn(input) {
      if input.output.datum == InlineDatum(senior_root()) {
        queue_input(empty_root(Senior), 0)
      } else {
        input
      }
    },
  )
  validate_settle(
    Senior,
    Transaction {
      ..tx,
      inputs,
      outputs: [state, queue_output(empty_root(Senior)), ..payouts],
    },
  )
}

/// A link whose time disagrees with the node it names never pays it.
test settle_rejects_a_link_with_the_wrong_position() fail {
  let root = relink(empty_root(Senior), QueueLink { at: t_a + 5, key: key_a })
  validate_settle(
    Senior,
    settle_tx(
      funded_state(),
      seniors_paid(),
      root,
      two_seniors(),
      [200_000_000, 100_000_000],
    ),
  )
}

test settle_rejects_an_unlinked_node() fail {
  let a = node(key_a, entry_at(Senior, 200_000_000, t_a), queue_unlinked)
  let new = VaultState {
    ..funded_state(),
    senior_shares: 800_000_000,
    senior_value: 800_000_000,
  }
  validate_settle(
    Senior,
    settle_tx(funded_state(), new, senior_root(), [a], [200_000_000]),
  )
}

test settle_rejects_root_not_advanced() fail {
  let tx = settle_seniors()
  expect [state, _, ..payouts] = tx.outputs
  validate_settle(
    Senior,
    Transaction {
      ..tx,
      outputs: [state, queue_output(senior_root()), ..payouts],
    },
  )
}

test settle_accepts_a_root_top_up() {
  let tx = settle_seniors()
  expect [state, _, ..payouts] = tx.outputs
  let root = QueueRoot { tranche: Senior, min_utxo: 3_000_000, next: queue_end }
  validate_settle(
    Senior,
    Transaction { ..tx, outputs: [state, queue_output(root), ..payouts] },
  )
}

test settle_rejects_lowering_root_min_utxo() fail {
  let tx = settle_seniors()
  expect [state, _, ..payouts] = tx.outputs
  let root = QueueRoot { tranche: Senior, min_utxo: 1_000_000, next: queue_end }
  validate_settle(
    Senior,
    Transaction { ..tx, outputs: [state, queue_output(root), ..payouts] },
  )
}

test settle_rejects_other_tranche_root() fail {
  validate_settle(Junior, settle_seniors())
}

/// F13: a junior entry in the senior list is never paid as senior.
test settle_rejects_a_node_of_the_other_tranche() fail {
  let nodes = chain([(key_a, entry_at(Junior, 200_000_000, t_a))], queue_end)
  expect [a] = nodes
  let new = VaultState {
    ..funded_state(),
    senior_shares: 800_000_000,
    senior_value: 800_000_000,
  }
  validate_settle(
    Senior,
    settle_tx(
      funded_state(),
      new,
      relink(empty_root(Senior), link_to(a)),
      nodes,
      [200_000_000],
    ),
  )
}

test settle_rejects_a_node_younger_than_admit_delay() fail {
  let from = t_b + params().admit_delay - 1
  validate_settle(
    Senior,
    Transaction {
      ..settle_seniors(),
      validity_range: interval.between(from, from + 60_000),
    },
  )
}

test settle_rejects_swapped_payouts() fail {
  let tx = settle_seniors()
  expect [state, root, a, b] = tx.outputs
  validate_settle(Senior, Transaction { ..tx, outputs: [state, root, b, a] })
}

test settle_rejects_short_payout() fail {
  validate_settle(
    Senior,
    settle_tx(
      funded_state(),
      seniors_paid(),
      senior_root(),
      two_seniors(),
      [200_000_000, 99_999_999],
    ),
  )
}

/// F8: the settler may add lovelace, so a min-UTxO rise cannot make a
/// payout unpayable.
test settle_accepts_extra_payout_lovelace() {
  let tx = settle_seniors()
  expect [state, root, a, b] = tx.outputs
  let b = Output { ..b, value: assets.add(b.value, "", "", 1_000_000) }
  validate_settle(Senior, Transaction { ..tx, outputs: [state, root, a, b] })
}

test settle_rejects_an_extra_payout_token() fail {
  let tx = settle_seniors()
  expect [state, root, a, b] = tx.outputs
  let b = Output { ..b, value: assets.add(b.value, #"0101", "x", 1) }
  validate_settle(Senior, Transaction { ..tx, outputs: [state, root, a, b] })
}

test settle_rejects_payout_with_datum() fail {
  let tx = settle_seniors()
  expect [state, root, a, b] = tx.outputs
  let b = Output { ..b, datum: InlineDatum(0) }
  validate_settle(Senior, Transaction { ..tx, outputs: [state, root, a, b] })
}

test settle_rejects_keeping_shares_unburned() fail {
  let tx = settle_seniors()
  let mint = assets.add(tx.mint, wiring.own, senior_token_name, 1)
  validate_settle(Senior, Transaction { ..tx, mint })
}

/// One junior node c of 50 pending, senior list empty.
fn junior_pending() -> (VaultState, VaultState, QueueElement, QueueElement) {
  let old = funded_state()
  let new = VaultState {
    ..old,
    junior_shares: 350_000_000,
    junior_value: 350_000_000,
  }
  let c = node(key_c, entry_at(Junior, 50_000_000, t_c), queue_end)
  (old, new, relink(empty_root(Junior), link_to(c)), c)
}

fn after_notice(tx: Transaction, n: QueueElement) -> Transaction {
  let from = entry_of(n).inserted_at + params().junior_notice
  Transaction { ..tx, validity_range: interval.between(from, from + 60_000) }
}

fn settle_junior() -> Transaction {
  let (old, new, root, n) = junior_pending()
  after_notice(settle_tx(old, new, root, [n], [50_000_000]), n)
}

test settle_pays_junior_after_notice() {
  validate_settle(Junior, settle_junior())
}

test settle_rejects_junior_while_senior_pending() fail {
  validate_settle(
    Junior,
    Transaction {
      ..settle_junior(),
      reference_inputs: [queue_input(senior_root(), 9)],
    },
  )
}

test settle_rejects_junior_without_senior_root() fail {
  validate_settle(
    Junior,
    Transaction { ..settle_junior(), reference_inputs: [] },
  )
}

test settle_rejects_junior_within_notice() fail {
  let lower = t_c + params().junior_notice - 1
  validate_settle(
    Junior,
    Transaction {
      ..settle_junior(),
      validity_range: interval.between(lower, lower + 60_000),
    },
  )
}

fn big_junior() -> QueueElement {
  node(key_c, entry_at(Junior, 160_000_000, t_c), queue_end)
}

test settle_rejects_junior_below_floor() fail {
  // Junior 400 of 1,400; paying 150 leaves 250 of 1,250 = 20%. Paying
  // 160 leaves 240 of 1,240 < 20%.
  let (old, new, root, _) = junior_pending()
  let new = VaultState {
    ..new,
    junior_shares: 240_000_000,
    junior_value: 240_000_000,
  }
  validate_settle(
    Junior,
    after_notice(
      settle_tx(old, new, root, [big_junior()], [160_000_000]),
      big_junior(),
    ),
  )
}

test settle_waives_floor_and_notice_after_wind_down() {
  let (old, new, root, _) = junior_pending()
  let old = VaultState { ..old, wound_down: True }
  let new = VaultState {
    ..new,
    junior_shares: 240_000_000,
    junior_value: 240_000_000,
    wound_down: True,
  }
  validate_settle(
    Junior,
    settle_tx(old, new, root, [big_junior()], [160_000_000]),
  )
}

test settle_rejects_empty_batch() fail {
  let tx = Transaction {
    ..logic_tx(),
    inputs: [
      state_input(params(), funded_state()),
      queue_input(senior_root(), 0),
    ],
    outputs: [
      state_output(params(), funded_state()),
      queue_output(senior_root()),
    ],
  }
  validate_settle(Senior, tx)
}

/// Payouts round down: never more than the shares are worth, by less
/// than one unit.
test prop_payout_rounds_for_the_vault(case via priced_deposit()) {
  let (redeemed, shares, value) = case
  let shares = shares + redeemed
  let amount = payout_for(redeemed, shares, value)
  and {
    amount * shares <= redeemed * value,
    ( amount + 1 ) * shares > redeemed * value,
  }
}

/// A payout never lowers the share price for those who stay.
test prop_payout_keeps_share_price(case via priced_deposit()) {
  let (redeemed, staying, value) = case
  let shares = staying + redeemed
  let amount = payout_for(redeemed, shares, value)
  // (value - amount) / staying >= value / shares
  ( value - amount ) * shares >= value * staying
}

/// Conservation: a payout short of the exact amount is rejected. (Extra
/// lovelace is allowed, F8: it comes from the settler, not the reserve,
/// which the exact state value pins.)
test prop_settle_rejects_short_payout(
  drift via fuzz.int_between(-100_000_000, -1),
) fail {
  validate(
    params(),
    wiring,
    Settle(Senior),
    settle_tx(
      funded_state(),
      seniors_paid(),
      senior_root(),
      two_seniors(),
      [200_000_000, 100_000_000 + drift],
    ),
  )
}

// ## WindDown

fn wind_down_tx(p: VaultParams, from: Int) -> Transaction {
  let old = funded_state()
  Transaction {
    ..logic_tx(),
    inputs: [state_input(p, old)],
    outputs: [state_output(p, VaultState { ..old, wound_down: True })],
    validity_range: interval.between(from, from + 60_000),
  }
}

test wind_down_after_maturity() {
  validate(params(), wiring, WindDown, wind_down_tx(params(), maturity + 1))
}

test wind_down_rejects_before_maturity() fail {
  validate(params(), wiring, WindDown, wind_down_tx(params(), maturity - 1))
}

/// The maturity path never reads Settings, so Settings `Close` cannot
/// block it.
test wind_down_after_maturity_needs_no_settings() {
  validate(
    admin_params(),
    wiring,
    WindDown,
    wind_down_tx(admin_params(), maturity + 1),
  )
}

test wind_down_on_settings_signal() {
  let tx = wind_down_tx(admin_params(), now)
  validate(
    admin_params(),
    wiring,
    WindDown,
    Transaction { ..tx, reference_inputs: [settings_ref(False, True)] },
  )
}

test wind_down_rejects_settings_without_signal() fail {
  let tx = wind_down_tx(admin_params(), now)
  validate(
    admin_params(),
    wiring,
    WindDown,
    Transaction { ..tx, reference_inputs: [settings_ref(True, False)] },
  )
}

test wind_down_rejects_twice() fail {
  let old = VaultState { ..funded_state(), wound_down: True }
  let tx = wind_down_tx(params(), maturity + 1)
  validate(
    params(),
    wiring,
    WindDown,
    Transaction { ..tx, inputs: [state_input(params(), old)] },
  )
}

test wind_down_rejects_other_change() fail {
  let new = VaultState { ..funded_state(), wound_down: True, sponsor_locked: 0 }
  let tx = wind_down_tx(params(), maturity + 1)
  validate(
    params(),
    wiring,
    WindDown,
    Transaction { ..tx, outputs: [state_output(params(), new)] },
  )
}

test wind_down_rejects_mint() fail {
  let tx = wind_down_tx(params(), maturity + 1)
  validate(
    params(),
    wiring,
    WindDown,
    Transaction {
      ..tx,
      mint: assets.from_asset(wiring.own, junior_token_name, 1),
    },
  )
}

// ## Release

const locked = 100_000_000

fn wound_down() -> VaultState {
  VaultState { ..funded_state(), wound_down: True }
}

fn sponsor_shares(quantity: Int) -> Output {
  Output {
    address: sponsor,
    value: assets.from_lovelace(1_500_000)
      |> assets.add(wiring.own, junior_token_name, quantity),
    datum: NoDatum,
    reference_script: None,
  }
}

fn release_tx(old: VaultState) -> Transaction {
  Transaction {
    ..logic_tx(),
    inputs: [state_input(params(), old)],
    outputs: [
      state_output(params(), VaultState { ..old, sponsor_locked: 0 }),
      sponsor_shares(old.sponsor_locked),
    ],
    mint: assets.from_asset(wiring.own, junior_token_name, old.sponsor_locked),
  }
}

test release_mints_lock_to_sponsor() {
  validate(params(), wiring, Release, release_tx(wound_down()))
}

test release_rejects_before_wind_down() fail {
  validate(params(), wiring, Release, release_tx(funded_state()))
}

test release_rejects_while_deployed() fail {
  let old = VaultState {
    ..wound_down(),
    deployed: [
      Pair(#"0a0a", Position { principal: 100_000_000, receipts: 100_000_000 }),
    ],
  }
  validate(params(), wiring, Release, release_tx(old))
}

test release_rejects_nothing_locked() fail {
  let old = VaultState {
    ..wound_down(),
    junior_shares: 300_000_000,
    sponsor_locked: 0,
  }
  validate(params(), wiring, Release, release_tx(old))
}

test release_rejects_shares_elsewhere() fail {
  let tx = release_tx(wound_down())
  expect [state, paid] = tx.outputs
  let paid = Output { ..paid, address: owner }
  validate(
    params(),
    wiring,
    Release,
    Transaction { ..tx, outputs: [state, paid] },
  )
}

test release_rejects_extra_shares() fail {
  let tx = release_tx(wound_down())
  expect [state, _] = tx.outputs
  validate(
    params(),
    wiring,
    Release,
    Transaction {
      ..tx,
      outputs: [state, sponsor_shares(locked + 1)],
      mint: assets.from_asset(wiring.own, junior_token_name, locked + 1),
    },
  )
}

test release_rejects_lock_kept() fail {
  let old = wound_down()
  let tx = release_tx(old)
  expect [_, paid] = tx.outputs
  validate(
    params(),
    wiring,
    Release,
    Transaction { ..tx, outputs: [state_output(params(), old), paid] },
  )
}

test release_rejects_book_change() fail {
  let old = wound_down()
  let tx = release_tx(old)
  expect [_, paid] = tx.outputs
  let new = VaultState {
    ..old,
    sponsor_locked: 0,
    junior_shares: old.junior_shares - locked,
  }
  validate(
    params(),
    wiring,
    Release,
    Transaction { ..tx, outputs: [state_output(params(), new), paid] },
  )
}

// ## Close

fn closed_book() -> VaultState {
  VaultState {
    ..fresh_state(),
    junior_shares: 0,
    junior_value: 0,
    sponsor_locked: 0,
    wound_down: True,
  }
}

fn close_inputs(state: VaultState) -> List<Input> {
  [
    state_input(params(), state),
    queue_input(empty_root(Senior), 1),
    queue_input(empty_root(Junior), 2),
    genesis_ref(),
  ]
}

fn lovelace_in(inputs: List<Input>) -> Int {
  list.foldl(inputs, 0, fn(i, sum) { sum + assets.lovelace_of(i.output.value) })
}

fn close_payment(amount: Int) -> Output {
  Output {
    address: sponsor,
    value: assets.from_lovelace(amount),
    datum: InlineDatum(wiring.state_policy),
    reference_script: None,
  }
}

fn close_burn() -> assets.Assets {
  assets.from_asset(wiring.state_policy, state_token_name, -1)
    |> assets.add(wiring.own, genesis_token_name, -1)
    |> assets.add(wiring.own, queue_root_name(Senior), -1)
    |> assets.add(wiring.own, queue_root_name(Junior), -1)
}

const final_rewards = 3_000_000

fn close_tx(state: VaultState) -> Transaction {
  let inputs = close_inputs(state)
  Transaction {
    ..logic_tx(),
    inputs,
    outputs: [
      close_payment(lovelace_in(inputs) + final_rewards + state.stake_deposit),
    ],
    mint: close_burn(),
    withdrawals: [
      Pair(Script(wiring.own), 0),
      Pair(Script(wiring.stake_script), final_rewards),
    ],
    certificates: [
      UnregisterCredential {
        credential: Script(wiring.stake_script),
        refund: Never,
      },
    ],
  }
}

test close_empty_vault() {
  validate(params(), wiring, Close, close_tx(closed_book()))
}

test close_rejects_before_wind_down() fail {
  validate(
    params(),
    wiring,
    Close,
    close_tx(VaultState { ..closed_book(), wound_down: False }),
  )
}

test close_rejects_outstanding_shares() fail {
  let state = VaultState { ..closed_book(), junior_shares: 1, junior_value: 1 }
  validate(params(), wiring, Close, close_tx(state))
}

/// Value left with no shares must not go to the sponsor.
test close_rejects_value_without_shares() fail {
  let state = VaultState { ..closed_book(), senior_value: 5 }
  validate(params(), wiring, Close, close_tx(state))
}

test close_rejects_unburned_state() fail {
  let tx = close_tx(closed_book())
  validate(
    params(),
    wiring,
    Close,
    Transaction {
      ..tx,
      mint: assets.add(tx.mint, wiring.state_policy, state_token_name, 1),
    },
  )
}

test close_rejects_missing_genesis() fail {
  let tx = close_tx(closed_book())
  expect [state, senior, junior, _] = tx.inputs
  validate(
    params(),
    wiring,
    Close,
    Transaction {
      ..tx,
      inputs: [state, senior, junior],
      mint: assets.add(tx.mint, wiring.own, genesis_token_name, 1),
    },
  )
}

test close_rejects_linked_root() fail {
  let tx = close_tx(closed_book())
  expect [state, _, junior, genesis] = tx.inputs
  let senior = queue_input(relink(empty_root(Senior), link_to(unlinked_a())), 1)
  validate(
    params(),
    wiring,
    Close,
    Transaction { ..tx, inputs: [state, senior, junior, genesis] },
  )
}

test close_rejects_vault_output() fail {
  let tx = close_tx(closed_book())
  validate(
    params(),
    wiring,
    Close,
    Transaction { ..tx, outputs: list.concat(tx.outputs, [genesis_output()]) },
  )
}

test close_rejects_short_payment() fail {
  let tx = close_tx(closed_book())
  validate(
    params(),
    wiring,
    Close,
    Transaction {
      ..tx,
      outputs: [
        close_payment(lovelace_in(tx.inputs) + final_rewards + 2_000_000 - 1),
      ],
    },
  )
}

/// Untagged, one payment could satisfy the Close of two vaults with
/// the same sponsor.
test close_rejects_untagged_payment() fail {
  let tx = close_tx(closed_book())
  expect [paid] = tx.outputs
  let paid = Output { ..paid, datum: NoDatum }
  validate(params(), wiring, Close, Transaction { ..tx, outputs: [paid] })
}

test close_rejects_payment_elsewhere() fail {
  let tx = close_tx(closed_book())
  expect [paid] = tx.outputs
  let paid = Output { ..paid, address: owner }
  validate(params(), wiring, Close, Transaction { ..tx, outputs: [paid] })
}

/// Only Close may burn the state NFT.
test settle_rejects_state_burn() fail {
  let tx = settle_seniors()
  validate_settle(
    Senior,
    Transaction {
      ..tx,
      mint: assets.add(tx.mint, wiring.state_policy, state_token_name, -1),
    },
  )
}

test create_rejects_without_stake_registration() fail {
  let tx = create_tx(state_output(params(), fresh_state()))
  create(params(), wiring, Transaction { ..tx, certificates: [] })
}

test create_rejects_wrong_recorded_deposit() fail {
  let tx = create_tx(state_output(params(), fresh_state()))
  create(
    params(),
    wiring,
    Transaction { ..tx, certificates: [stake_registration(1_000_000)] },
  )
}

test create_rejects_vote_to_other_drep() fail {
  let tx = create_tx(state_output(params(), fresh_state()))
  let cert = RegisterAndDelegateCredential {
    credential: Script(wiring.stake_script),
    delegate: DelegateBoth {
      stake_pool: pool,
      delegate_representative: AlwaysNoConfidence,
    },
    deposit: 2_000_000,
  }
  create(params(), wiring, Transaction { ..tx, certificates: [cert] })
}

test close_rejects_without_deregistration() fail {
  let tx = close_tx(closed_book())
  validate(params(), wiring, Close, Transaction { ..tx, certificates: [] })
}

/// The last rewards and the stake deposit belong to the sponsor.
test close_rejects_payment_without_rewards() fail {
  let tx = close_tx(closed_book())
  validate(
    params(),
    wiring,
    Close,
    Transaction {
      ..tx,
      outputs: [close_payment(lovelace_in(tx.inputs) + 2_000_000)],
    },
  )
}

test close_with_no_rewards_left() {
  let tx = close_tx(closed_book())
  validate(
    params(),
    wiring,
    Close,
    Transaction {
      ..tx,
      outputs: [close_payment(lovelace_in(tx.inputs) + 2_000_000)],
      withdrawals: [
        Pair(Script(wiring.own), 0),
        Pair(Script(wiring.stake_script), 0),
      ],
    },
  )
}

/// Closing without withdrawing would strand the sponsor's last rewards.
test close_rejects_without_reward_withdrawal() fail {
  let tx = close_tx(closed_book())
  validate(
    params(),
    wiring,
    Close,
    Transaction {
      ..tx,
      outputs: [close_payment(lovelace_in(tx.inputs) + 2_000_000)],
      withdrawals: [Pair(Script(wiring.own), 0)],
    },
  )
}

// ### Pre-registered `vault_stake` (someone registered it first)

fn delegation_only() -> Certificate {
  DelegateCredential {
    credential: Script(wiring.stake_script),
    delegate: DelegateBoth {
      stake_pool: pool,
      delegate_representative: AlwaysAbstain,
    },
  }
}

test create_delegates_a_preregistered_stake() {
  let state = VaultState { ..fresh_state(), stake_deposit: 0 }
  let tx = create_tx(state_output(params(), state))
  create(
    params(),
    wiring,
    Transaction { ..tx, certificates: [delegation_only()] },
  )
}

/// A deposit the sponsor did not pay must not be recorded as theirs.
test create_rejects_recorded_deposit_without_registration() fail {
  let tx = create_tx(state_output(params(), fresh_state()))
  create(
    params(),
    wiring,
    Transaction { ..tx, certificates: [delegation_only()] },
  )
}

test close_without_deposit_keeps_registration() {
  let state = VaultState { ..closed_book(), stake_deposit: 0 }
  let tx = close_tx(state)
  validate(
    params(),
    wiring,
    Close,
    Transaction {
      ..tx,
      outputs: [close_payment(lovelace_in(tx.inputs) + final_rewards)],
      certificates: [],
    },
  )
}

/// The deposit is not the sponsor's: deregistering would hand its
/// refund to whoever builds Close.
test close_without_deposit_rejects_deregistration() fail {
  let state = VaultState { ..closed_book(), stake_deposit: 0 }
  let tx = close_tx(state)
  validate(
    params(),
    wiring,
    Close,
    Transaction {
      ..tx,
      outputs: [close_payment(lovelace_in(tx.inputs) + final_rewards)],
    },
  )
}

// ## Harvest

const yield_script = #"9999999999999999999999999999999999999999999999999999abcd"

fn yield_params() -> VaultParams {
  VaultParams { ..params(), yield_script }
}

fn harvest_tx(
  old: VaultState,
  senior_gain: Int,
  junior_gain: Int,
  rewards: Int,
) -> Transaction {
  let new = VaultState {
    ..old,
    senior_value: old.senior_value + senior_gain,
    junior_value: old.junior_value + junior_gain,
  }
  Transaction {
    ..logic_tx(),
    inputs: [state_input(yield_params(), old)],
    outputs: [state_output(yield_params(), new)],
    withdrawals: [
      Pair(Script(wiring.own), 0),
      Pair(Script(wiring.stake_script), rewards),
      Pair(Script(yield_script), 0),
    ],
    redeemers: [
      Pair(Withdraw(Script(yield_script)), split_of(old, rewards, senior_gain)),
    ],
  }
}

/// The yield script's redeemer booking `amount`, `senior` of it to
/// senior.
fn split_of(old: VaultState, amount: Int, senior: Int) -> Data {
  let split: Data = YieldSplit {
    senior_shares: old.senior_shares,
    senior_value: old.senior_value,
    junior_shares: old.junior_shares,
    junior_value: old.junior_value,
    amount,
    senior_part: senior,
  }
  split
}

fn validate_harvest(tx: Transaction) -> Bool {
  validate(yield_params(), wiring, Harvest, tx)
}

test harvest_books_rewards() {
  validate_harvest(harvest_tx(funded_state(), 8_000_000, 2_000_000, 10_000_000))
}

test harvest_rejects_unbooked_rewards() fail {
  validate_harvest(harvest_tx(funded_state(), 8_000_000, 1_000_000, 10_000_000))
}

test harvest_rejects_overbooking() fail {
  validate_harvest(harvest_tx(funded_state(), 8_000_000, 3_000_000, 10_000_000))
}

test harvest_rejects_nothing_to_harvest() fail {
  validate_harvest(harvest_tx(funded_state(), 0, 0, 0))
}

test harvest_rejects_without_yield_script() fail {
  let tx = harvest_tx(funded_state(), 8_000_000, 2_000_000, 10_000_000)
  validate_harvest(
    Transaction {
      ..tx,
      withdrawals: [
        Pair(Script(wiring.own), 0),
        Pair(Script(wiring.stake_script), 10_000_000),
      ],
      redeemers: [],
    },
  )
}

/// A split may only add to each tranche.
test harvest_rejects_taking_from_a_tranche() fail {
  validate_harvest(
    harvest_tx(funded_state(), -1_000_000, 11_000_000, 10_000_000),
  )
}

/// Value with no shares could never be paid out and would block Close.
test harvest_rejects_yield_to_tranche_without_shares() fail {
  let old = VaultState { ..funded_state(), senior_shares: 0, senior_value: 0 }
  validate_harvest(harvest_tx(old, 1_000_000, 9_000_000, 10_000_000))
}

test harvest_rejects_with_no_shares_at_all() fail {
  validate_harvest(harvest_tx(closed_book(), 0, 10_000_000, 10_000_000))
}

test harvest_rejects_other_change() fail {
  let old = funded_state()
  let tx = harvest_tx(old, 8_000_000, 2_000_000, 10_000_000)
  let new = VaultState {
    ..old,
    senior_value: old.senior_value + 8_000_000,
    junior_value: old.junior_value + 2_000_000,
    sponsor_locked: 0,
  }
  validate_harvest(
    Transaction { ..tx, outputs: [state_output(yield_params(), new)] },
  )
}

test harvest_allowed_after_wind_down() {
  let old = VaultState { ..funded_state(), wound_down: True }
  validate_harvest(harvest_tx(old, 8_000_000, 2_000_000, 10_000_000))
}

/// No other transition may withdraw the vault's rewards.
test deposit_rejects_reward_withdrawal() fail {
  let (old, new) = senior_deposit()
  let tx = deposit_tx(params(), old, new, Senior, 1_000_000_000)
  validate(
    params(),
    wiring,
    Fill,
    Transaction {
      ..tx,
      withdrawals: [
        Pair(Script(wiring.own), 0),
        Pair(Script(wiring.stake_script), 5_000_000),
      ],
    },
  )
}

// ## Fill: operator, expiry, validity width

test fill_rejects_without_operator() fail {
  let (old, new) = senior_deposit()
  let tx = deposit_tx(params(), old, new, Senior, 1_000_000_000)
  fill(params(), wiring, Transaction { ..tx, extra_signatories: [] })
}

/// With Settings, its operator replaces the parameter's.
test fill_rejects_params_operator_when_settings_differ() fail {
  let (old, new) = senior_deposit()
  let tx = deposit_tx(admin_params(), old, new, Senior, 1_000_000_000)
  let current: Data = StoredSettings {
    vault: VaultSettings {
      deposits_paused: False,
      adapters: [],
      wind_down: False,
      stake_pool: #"00000000000000000000000000000000000000000000000000000000",
      operator: VerificationKey(
        #"66666666666666666666666666666666666666666666666666666666",
      ),
    },
  }
  let settings = Input {
    ..settings_ref(False, False),
    output: Output {
      ..settings_ref(False, False).output,
      datum: InlineDatum(
        SettingsDatum { current, next: None, next_apply: None },
      ),
    },
  }
  fill(
    admin_params(),
    wiring,
    Transaction { ..tx, reference_inputs: [settings, ..empty_queue_refs()] },
  )
}

test fill_rejects_expired_order() fail {
  let (old, new) = senior_deposit()
  let tx = deposit_tx(params(), old, new, Senior, 1_000_000_000)
  expect [state, _] = tx.inputs
  let expired = order_input(order_of(Senior, now + 60_000), 1_000_000_000, 0)
  fill(params(), wiring, Transaction { ..tx, inputs: [state, expired] })
}

test fill_rejects_wide_validity() fail {
  let (old, new) = senior_deposit()
  let tx = deposit_tx(params(), old, new, Senior, 1_000_000_000)
  fill(
    params(),
    wiring,
    Transaction { ..tx, validity_range: interval.between(now, now + 600_001) },
  )
}

test fill_two_orders_priced_in_order() {
  // Junior 400/400 at par: 100 then 50 buy 100 and 50 shares.
  let old = fresh_state()
  let new = VaultState {
    ..old,
    junior_shares: 550_000_000,
    junior_value: 550_000_000,
  }
  let tx = Transaction {
    ..logic_tx(),
    inputs: [
      state_input(params(), old),
      order_input(order_of(Junior, maturity), 100_000_000, 0),
      order_input(order_of(Junior, maturity), 50_000_000, 1),
    ],
    reference_inputs: empty_queue_refs(),
    outputs: [
      state_output(params(), new),
      share_output(Junior, 100_000_000),
      share_output(Junior, 50_000_000),
    ],
    mint: assets.from_asset(wiring.own, junior_token_name, 150_000_000)
      |> assets.add(wiring.own, order_token_name, -2),
    extra_signatories: [operator_key],
  }
  fill(params(), wiring, tx)
}

test fill_rejects_share_output_to_someone_else() fail {
  let (old, new) = senior_deposit()
  let tx = deposit_tx(params(), old, new, Senior, 1_000_000_000)
  expect [state, shares] = tx.outputs
  fill(
    params(),
    wiring,
    Transaction { ..tx, outputs: [state, Output { ..shares, address: owner }] },
  )
}

// ## Fill: paying the queue

/// A junior Fill of 100 that also pays seniors a and b, from
/// `funded_state()`: senior 1,000 -> 700, junior 400 -> 500.
fn fill_paying_seniors() -> Transaction {
  let final = VaultState {
    ..seniors_paid(),
    junior_shares: 500_000_000,
    junior_value: 500_000_000,
  }
  let tx = settle_tx(
    funded_state(),
    final,
    senior_root(),
    two_seniors(),
    [200_000_000, 100_000_000],
  )
  Transaction {
    ..tx,
    inputs: list.concat(
      tx.inputs,
      [order_input(order_of(Junior, maturity), 100_000_000, 0)],
    ),
    reference_inputs: [genesis_ref(), ..tx.reference_inputs],
    outputs: list.concat(tx.outputs, [share_output(Junior, 100_000_000)]),
    mint: assets.merge(
      tx.mint,
      assets.from_asset(wiring.own, junior_token_name, 100_000_000)
        |> assets.add(wiring.own, order_token_name, -1),
    ),
    extra_signatories: [operator_key],
  }
}

test fill_pays_payable_seniors() {
  validate(params(), wiring, Fill, fill_paying_seniors())
}

/// Paying only a while b is payable, with `fill_batch` 3, stops early.
test fill_rejects_stopping_before_a_payable_entry() fail {
  expect [a, b] = two_seniors()
  let a_only = relink(a, link_to(b))
  let final = VaultState {
    ..funded_state(),
    senior_shares: 800_000_000,
    senior_value: 800_000_000,
    junior_shares: 500_000_000,
    junior_value: 500_000_000,
  }
  let tx = settle_tx(
    funded_state(),
    final,
    senior_root(),
    [a_only],
    [200_000_000],
  )
  let tx = Transaction {
    ..tx,
    inputs: list.concat(
      tx.inputs,
      [order_input(order_of(Junior, maturity), 100_000_000, 0)],
    ),
    reference_inputs: [genesis_ref(), queue_input(b, 6), ..tx.reference_inputs],
    outputs: list.concat(tx.outputs, [share_output(Junior, 100_000_000)]),
    mint: assets.merge(
      tx.mint,
      assets.from_asset(wiring.own, junior_token_name, 100_000_000)
        |> assets.add(wiring.own, order_token_name, -1),
    ),
    extra_signatories: [operator_key],
  }
  validate(params(), wiring, Fill, tx)
}

/// The same early stop is allowed when `fill_batch` is reached.
test fill_stops_at_fill_batch() {
  expect [a, b] = two_seniors()
  let a_only = relink(a, link_to(b))
  let final = VaultState {
    ..funded_state(),
    senior_shares: 800_000_000,
    senior_value: 800_000_000,
    junior_shares: 500_000_000,
    junior_value: 500_000_000,
  }
  let tx = settle_tx(
    funded_state(),
    final,
    senior_root(),
    [a_only],
    [200_000_000],
  )
  let tx = Transaction {
    ..tx,
    inputs: list.concat(
      tx.inputs,
      [order_input(order_of(Junior, maturity), 100_000_000, 0)],
    ),
    reference_inputs: [genesis_ref(), ..tx.reference_inputs],
    outputs: list.concat(tx.outputs, [share_output(Junior, 100_000_000)]),
    mint: assets.merge(
      tx.mint,
      assets.from_asset(wiring.own, junior_token_name, 100_000_000)
        |> assets.add(wiring.own, order_token_name, -1),
    ),
    extra_signatories: [operator_key],
  }
  validate(VaultParams { ..params(), fill_batch: 1 }, wiring, Fill, tx)
}

/// A Fill paying nothing while the senior head is payable.
fn fill_skipping_senior(from: Int) -> Transaction {
  let (old, new) = senior_deposit()
  let old = VaultState { ..old, sponsor_locked: 100_000_000 }
  let new = VaultState { ..new, sponsor_locked: 100_000_000 }
  expect [a, _] = two_seniors()
  let tx = deposit_tx(params(), old, new, Senior, 1_000_000_000)
  Transaction {
    ..tx,
    validity_range: interval.between(from, from + 60_000),
    reference_inputs: [
      genesis_ref(),
      queue_input(senior_root(), 7),
      queue_input(a, 6),
      queue_input(empty_root(Junior), 8),
    ],
  }
}

test fill_rejects_skipping_payable_senior() fail {
  validate(params(), wiring, Fill, fill_skipping_senior(settle_from))
}

/// a was requested at `t_a`; before `t_a + admit_delay` it is not
/// payable, so the Fill may pay nothing.
test fill_may_skip_too_young_senior() {
  validate(params(), wiring, Fill, fill_skipping_senior(now))
}

/// A senior Fill of 100 that also pays junior c (senior list empty).
fn fill_paying_junior() -> Transaction {
  let (old, _, root, c) = junior_pending()
  let final = VaultState {
    ..old,
    senior_shares: 1_100_000_000,
    senior_value: 1_100_000_000,
    junior_shares: 350_000_000,
    junior_value: 350_000_000,
  }
  let tx = after_notice(settle_tx(old, final, root, [c], [50_000_000]), c)
  Transaction {
    ..tx,
    inputs: list.concat(
      tx.inputs,
      [order_input(order_of(Senior, maturity), 100_000_000, 0)],
    ),
    reference_inputs: [genesis_ref(), ..tx.reference_inputs],
    outputs: list.concat(tx.outputs, [share_output(Senior, 100_000_000)]),
    mint: assets.merge(
      tx.mint,
      assets.from_asset(wiring.own, senior_token_name, 100_000_000)
        |> assets.add(wiring.own, order_token_name, -1),
    ),
    extra_signatories: [operator_key],
  }
}

test fill_pays_payable_junior() {
  validate(params(), wiring, Fill, fill_paying_junior())
}

test fill_rejects_paying_junior_while_senior_pending() fail {
  let tx = fill_paying_junior()
  validate(
    params(),
    wiring,
    Fill,
    Transaction {
      ..tx,
      reference_inputs: [genesis_ref(), queue_input(senior_root(), 9)],
    },
  )
}

// ## PlaceOrder

fn place_order_tx() -> Transaction {
  Transaction {
    ..logic_tx(),
    outputs: [order_output(order_of(Senior, maturity), 100_000_000)],
    mint: assets.from_asset(wiring.own, order_token_name, 1),
  }
}

test place_order_accepted() {
  validate(params(), wiring, PlaceOrder, place_order_tx())
}

test place_order_rejects_spending_vault_utxo() fail {
  validate(
    params(),
    wiring,
    PlaceOrder,
    Transaction {
      ..place_order_tx(),
      inputs: [state_input(params(), funded_state())],
    },
  )
}

test place_order_rejects_zero_amount() fail {
  validate(
    params(),
    wiring,
    PlaceOrder,
    Transaction {
      ..place_order_tx(),
      outputs: [order_output(order_of(Senior, maturity), 0)],
    },
  )
}

test place_order_rejects_extra_token() fail {
  let tx = place_order_tx()
  expect [o] = tx.outputs
  let o = Output { ..o, value: assets.add(o.value, #"0101", "x", 1) }
  validate(params(), wiring, PlaceOrder, Transaction { ..tx, outputs: [o] })
}

test place_order_rejects_unpayable_owner() fail {
  let bad = Address {
    payment_credential: VerificationKey(#"01"),
    stake_credential: None,
  }
  let order = DepositOrder { ..order_of(Senior, maturity), owner: bad }
  validate(
    params(),
    wiring,
    PlaceOrder,
    Transaction {
      ..place_order_tx(),
      outputs: [order_output(order, 100_000_000)],
    },
  )
}

test place_order_rejects_vault_as_owner() fail {
  let order = DepositOrder {
    ..order_of(Senior, maturity),
    owner: vault_address(wiring),
  }
  validate(
    params(),
    wiring,
    PlaceOrder,
    Transaction {
      ..place_order_tx(),
      outputs: [order_output(order, 100_000_000)],
    },
  )
}

test place_order_rejects_two_order_tokens() fail {
  validate(
    params(),
    wiring,
    PlaceOrder,
    Transaction {
      ..place_order_tx(),
      mint: assets.from_asset(wiring.own, order_token_name, 2),
    },
  )
}

// ## Cancel

fn cancel_tx() -> Transaction {
  let input = order_input(order_of(Senior, maturity), 100_000_000, 0)
  Transaction {
    ..logic_tx(),
    inputs: [input],
    outputs: [
      Output {
        address: depositor,
        value: assets.from_lovelace(102_000_000),
        datum: InlineDatum(input.output_reference),
        reference_script: None,
      },
    ],
    mint: assets.from_asset(wiring.own, order_token_name, -1),
    extra_signatories: [depositor_key],
  }
}

test cancel_by_owner() {
  validate(params(), wiring, Cancel, cancel_tx())
}

test cancel_rejects_unsigned_before_expiry() fail {
  validate(
    params(),
    wiring,
    Cancel,
    Transaction { ..cancel_tx(), extra_signatories: [] },
  )
}

test cancel_by_anyone_from_expiry() {
  validate(
    params(),
    wiring,
    Cancel,
    Transaction {
      ..cancel_tx(),
      extra_signatories: [],
      validity_range: interval.between(maturity, maturity + 60_000),
    },
  )
}

test cancel_rejects_short_refund() fail {
  let tx = cancel_tx()
  expect [refund] = tx.outputs
  let refund = Output { ..refund, value: assets.from_lovelace(101_999_999) }
  validate(params(), wiring, Cancel, Transaction { ..tx, outputs: [refund] })
}

test cancel_rejects_refund_elsewhere() fail {
  let tx = cancel_tx()
  expect [refund] = tx.outputs
  let refund = Output { ..refund, address: owner }
  validate(params(), wiring, Cancel, Transaction { ..tx, outputs: [refund] })
}

test cancel_rejects_untagged_refund() fail {
  let tx = cancel_tx()
  expect [refund] = tx.outputs
  let refund = Output { ..refund, datum: NoDatum }
  validate(params(), wiring, Cancel, Transaction { ..tx, outputs: [refund] })
}

/// Two equal expired orders at different vaults, one refund: the
/// other vault's Cancel must not accept it, or the submitter keeps
/// the second deposit.
test cancel_rejects_refund_shared_across_vaults() fail {
  let tx = cancel_tx()
  let other = Wiring {
    ..wiring,
    own: #"0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e",
  }
  expect [ours] = tx.inputs
  let theirs = Input {
    output_reference: OutputReference {
      ..ours.output_reference,
      output_index: 7,
    },
    output: Output {
      ..ours.output,
      address: Address {
        ..ours.output.address,
        payment_credential: Script(other.own),
      },
      value: assets.add(
        assets.add(ours.output.value, wiring.own, order_token_name, -1),
        other.own,
        order_token_name,
        1,
      ),
    },
  }
  let both = Transaction {
    ..tx,
    inputs: [ours, theirs],
    extra_signatories: [],
    validity_range: interval.between(maturity, maturity + 60_000),
    mint: assets.add(tx.mint, other.own, order_token_name, -1),
  }
  and {
    validate(params(), wiring, Cancel, both),
    validate(params(), other, Cancel, both),
  }
}

test cancel_rejects_two_orders() fail {
  let tx = cancel_tx()
  validate(
    params(),
    wiring,
    Cancel,
    Transaction {
      ..tx,
      inputs: list.concat(
        tx.inputs,
        [order_input(order_of(Senior, maturity), 100_000_000, 1)],
      ),
    },
  )
}

// ## No other action spends an order

fn with_order(tx: Transaction) -> Transaction {
  Transaction {
    ..tx,
    inputs: list.concat(
      tx.inputs,
      [order_input(order_of(Senior, maturity), 100_000_000, 5)],
    ),
  }
}

test settle_rejects_spending_order() fail {
  validate_settle(Senior, with_order(settle_seniors()))
}

test admit_rejects_spending_order() fail {
  validate_admit(
    Senior,
    with_order(admit_tx(empty_root(Senior), [unlinked_a()])),
  )
}

test wind_down_rejects_spending_order() fail {
  validate(
    params(),
    wiring,
    WindDown,
    with_order(wind_down_tx(params(), maturity + 1)),
  )
}

test release_rejects_spending_order() fail {
  validate(params(), wiring, Release, with_order(release_tx(wound_down())))
}

test close_rejects_spending_order() fail {
  validate(params(), wiring, Close, with_order(close_tx(closed_book())))
}

test harvest_rejects_spending_order() fail {
  validate_harvest(
    with_order(harvest_tx(funded_state(), 8_000_000, 2_000_000, 10_000_000)),
  )
}

test request_rejects_spending_order() fail {
  validate_request(Senior, with_order(senior_request()))
}

// ## Deploy and Recall
//
// Run alone with `aiken check -m 'vault_logic.test.{deploy}'` or
// `{recall}`.

const adapter_a = #"adadadadadadadadadadadadadadadadadadadadadadadadadadadad"

const receipt_policy =
  #"7272727272727272727272727272727272727272727272727272727272"

fn capital_params() -> VaultParams {
  VaultParams {
    ..params(),
    yield_script,
    adapters: [
      AdapterEntry {
        adapter_hash: adapter_a,
        receipt: VaultAsset(receipt_policy, "receipt"),
        cap: 600_000_000,
      },
    ],
  }
}

fn with_position(state: VaultState, principal: Int, receipts: Int) -> VaultState {
  if receipts == 0 {
    VaultState { ..state, deployed: [] }
  } else {
    VaultState {
      ..state,
      deployed: [Pair(adapter_a, Position { principal, receipts })],
    }
  }
}

fn adapter_call(action: AdapterAction) -> Pair<ScriptPurpose, Data> {
  let call: Data = AdapterCall { vault: wiring.own, action }
  Pair(Withdraw(Script(adapter_a)), call)
}

/// Deploy `amount` for `receipts` from `old`, nothing queued.
fn deploy_tx(old: VaultState, amount: Int, receipts: Int) -> Transaction {
  let held = when old.deployed is {
    [Pair(_, p)] -> p
    _ -> Position { principal: 0, receipts: 0 }
  }
  let new = with_position(
    old,
    held.principal + amount,
    held.receipts + receipts,
  )
  Transaction {
    ..logic_tx(),
    inputs: [state_input(capital_params(), old)],
    reference_inputs: empty_queue_refs(),
    outputs: [state_output(capital_params(), new)],
    redeemers: [adapter_call(Supply { amount, receipts })],
    extra_signatories: [operator_key],
  }
}

fn validate_deploy(p: VaultParams, tx: Transaction) -> Bool {
  validate(p, wiring, Deploy { adapter: adapter_a }, tx)
}

test deploy_moves_reserve() {
  validate_deploy(
    capital_params(),
    deploy_tx(funded_state(), 500_000_000, 500_000_000),
  )
}

test deploy_adds_to_a_position() {
  let old = with_position(funded_state(), 300_000_000, 250_000_000)
  validate_deploy(capital_params(), deploy_tx(old, 200_000_000, 150_000_000))
}

test deploy_rejects_without_operator() fail {
  let tx = deploy_tx(funded_state(), 500_000_000, 500_000_000)
  validate_deploy(capital_params(), Transaction { ..tx, extra_signatories: [] })
}

test deploy_rejects_over_cap() fail {
  validate_deploy(
    capital_params(),
    deploy_tx(funded_state(), 700_000_000, 700_000_000),
  )
}

/// 1,400 total, 30% floor: the reserve must stay at 420 or more.
test deploy_rejects_breaking_the_reserve_floor() fail {
  expect [entry] = capital_params().adapters
  let p = VaultParams {
    ..capital_params(),
    adapters: [AdapterEntry { ..entry, cap: 2_000_000_000 }],
  }
  validate_deploy(p, deploy_tx(funded_state(), 1_000_000_000, 1_000_000_000))
}

test deploy_rejects_an_unknown_adapter() fail {
  let tx = deploy_tx(funded_state(), 500_000_000, 500_000_000)
  validate_deploy(VaultParams { ..capital_params(), adapters: [] }, tx)
}

test deploy_rejects_too_many_positions() fail {
  validate_deploy(
    VaultParams { ..capital_params(), max_deployed_entries: 0 },
    deploy_tx(funded_state(), 500_000_000, 500_000_000),
  )
}

test deploy_rejects_a_call_for_another_vault() fail {
  let tx = deploy_tx(funded_state(), 500_000_000, 500_000_000)
  let call: Data = AdapterCall {
    vault: #"0000000000000000000000000000000000000000000000000000000000",
    action: Supply { amount: 500_000_000, receipts: 500_000_000 },
  }
  validate_deploy(
    capital_params(),
    Transaction { ..tx, redeemers: [Pair(Withdraw(Script(adapter_a)), call)] },
  )
}

/// The adapter vouched for 500 receipts; the state shows 400.
test deploy_rejects_receipts_the_adapter_did_not_check() fail {
  let tx = deploy_tx(funded_state(), 500_000_000, 500_000_000)
  validate_deploy(
    capital_params(),
    Transaction {
      ..tx,
      outputs: [
        state_output(
          capital_params(),
          with_position(funded_state(), 500_000_000, 400_000_000),
        ),
      ],
    },
  )
}

test deploy_rejects_after_maturity() fail {
  let tx = deploy_tx(funded_state(), 500_000_000, 500_000_000)
  validate_deploy(
    capital_params(),
    Transaction {
      ..tx,
      validity_range: interval.between(maturity, maturity + 60_000),
    },
  )
}

test deploy_rejects_an_adapter_settings_did_not_enable() fail {
  let p = VaultParams { ..capital_params(), settings: Some(settings_nft) }
  let tx = deploy_tx(funded_state(), 500_000_000, 500_000_000)
  validate_deploy(
    p,
    Transaction {
      ..tx,
      reference_inputs: [settings_ref(False, False), ..empty_queue_refs()],
    },
  )
}

/// Refs showing senior node `a` (200 shares, requested at `t_a`) at the
/// head of the senior queue.
fn senior_head_refs(shares: Int) -> List<Input> {
  let a = node(key_a, entry_at(Senior, shares, t_a), queue_end)
  [
    genesis_ref(),
    queue_input(relink(empty_root(Senior), link_to(a)), 7),
    queue_input(empty_root(Junior), 8),
    queue_input(a, 9),
  ]
}

/// Deploying would keep a payable exit waiting.
test deploy_rejects_while_an_exit_is_payable() fail {
  let tx = deploy_tx(funded_state(), 500_000_000, 500_000_000)
  validate_deploy(
    capital_params(),
    Transaction {
      ..tx,
      reference_inputs: senior_head_refs(200_000_000),
      validity_range: interval.between(settle_from, settle_from + 60_000),
    },
  )
}

test deploy_allowed_while_the_head_is_too_young() {
  let tx = deploy_tx(funded_state(), 500_000_000, 500_000_000)
  validate_deploy(
    capital_params(),
    Transaction { ..tx, reference_inputs: senior_head_refs(200_000_000) },
  )
}

// ### Recall

/// 500 deployed for 500 receipts; reserve 900 of 1,400.
fn deployed_state() -> VaultState {
  with_position(funded_state(), 500_000_000, 500_000_000)
}

fn deployed_wound_down() -> VaultState {
  VaultState { ..deployed_state(), wound_down: True }
}

/// Recall `receipts` for `amount` from `old` into `new`, paying nothing.
fn recall_tx(
  old: VaultState,
  new: VaultState,
  receipts: Int,
  amount: Int,
) -> Transaction {
  Transaction {
    ..logic_tx(),
    inputs: [state_input(capital_params(), old)],
    reference_inputs: empty_queue_refs(),
    outputs: [state_output(capital_params(), new)],
    redeemers: [adapter_call(Redeem { receipts, amount })],
  }
}

fn validate_recall(tx: Transaction) -> Bool {
  validate(capital_params(), wiring, Recall { adapter: adapter_a }, tx)
}

test recall_returns_principal() {
  let old = deployed_wound_down()
  validate_recall(
    recall_tx(old, with_position(old, 0, 0), 500_000_000, 500_000_000),
  )
}

/// A partial Recall that closes nothing, pays nothing and restores no
/// floor makes no progress.
test recall_rejects_a_partial_recall_that_cures_nothing() fail {
  let old = deployed_wound_down()
  validate_recall(
    recall_tx(
      old,
      with_position(old, 300_000_000, 300_000_000),
      200_000_000,
      200_000_000,
    ),
  )
}

/// Rounding: 1 of 3 receipts on 100 principal retires 33. A 9,300 bps
/// floor (1,302 of 1,400) is broken at reserve 1,300 and restored at
/// 1,333.
test recall_retires_principal_rounded_down() {
  let old = with_position(funded_state(), 100_000_000, 3)
  let p = VaultParams { ..capital_params(), min_reserve_bps: 9_300 }
  validate(
    p,
    wiring,
    Recall { adapter: adapter_a },
    recall_tx(old, with_position(old, 66_666_667, 2), 1, 33_333_333),
  )
}

/// Below the floor before and after: no progress.
test recall_rejects_leaving_the_floor_broken() fail {
  let old = with_position(funded_state(), 100_000_000, 3)
  let p = VaultParams { ..capital_params(), min_reserve_bps: 9_900 }
  validate(
    p,
    wiring,
    Recall { adapter: adapter_a },
    recall_tx(old, with_position(old, 66_666_667, 2), 1, 33_333_333),
  )
}

test recall_books_a_loss_to_junior_first() {
  let old = deployed_wound_down()
  let new = VaultState {
    ..with_position(old, 0, 0),
    junior_value: old.junior_value - 120_000_000,
  }
  validate_recall(recall_tx(old, new, 500_000_000, 380_000_000))
}

test recall_books_a_loss_past_junior_to_senior() {
  let old = deployed_wound_down()
  let new = VaultState {
    ..with_position(old, 0, 0),
    junior_value: 0,
    senior_value: old.senior_value - 50_000_000,
  }
  validate_recall(recall_tx(old, new, 500_000_000, 50_000_000))
}

test recall_rejects_a_loss_to_senior_first() fail {
  let old = deployed_wound_down()
  let new = VaultState {
    ..with_position(old, 0, 0),
    senior_value: old.senior_value - 120_000_000,
  }
  validate_recall(recall_tx(old, new, 500_000_000, 380_000_000))
}

fn gain_tx(senior: Int) -> Transaction {
  let old = deployed_wound_down()
  let new = VaultState {
    ..with_position(old, 0, 0),
    senior_value: old.senior_value + senior,
    junior_value: old.junior_value + 100_000_000 - senior,
  }
  let tx = recall_tx(old, new, 500_000_000, 600_000_000)
  Transaction {
    ..tx,
    redeemers: [
      Pair(
        Withdraw(Script(yield_script)),
        split_of(with_position(old, 0, 0), 100_000_000, senior),
      ),
      ..tx.redeemers
    ],
  }
}

test recall_books_a_gain_through_the_yield_script() {
  validate_recall(gain_tx(70_000_000))
}

test recall_rejects_a_gain_without_the_yield_script() fail {
  validate_recall(Transaction { ..gain_tx(70_000_000), redeemers: [] })
}

test recall_rejects_when_not_needed() fail {
  let old = deployed_state()
  validate_recall(
    recall_tx(old, with_position(old, 0, 0), 500_000_000, 500_000_000),
  )
}

/// 1,000 deployed: reserve 400 is below the 420 floor.
test recall_allowed_below_the_reserve_floor() {
  let old = with_position(funded_state(), 1_000_000_000, 1_000_000_000)
  validate(
    VaultParams {
      ..capital_params(),
      adapters: [
        AdapterEntry {
          adapter_hash: adapter_a,
          receipt: VaultAsset(receipt_policy, "receipt"),
          cap: 2_000_000_000,
        },
      ],
    },
    wiring,
    Recall { adapter: adapter_a },
    Transaction {
      ..logic_tx(),
      inputs: [state_input(capital_params(), old)],
      reference_inputs: empty_queue_refs(),
      outputs: [
        state_output(
          capital_params(),
          with_position(old, 900_000_000, 900_000_000),
        ),
      ],
      redeemers: [
        adapter_call(Redeem { receipts: 100_000_000, amount: 100_000_000 }),
      ],
    },
  )
}

test recall_rejects_more_receipts_than_held() fail {
  let old = deployed_wound_down()
  validate_recall(
    recall_tx(old, with_position(old, 0, 0), 600_000_000, 500_000_000),
  )
}

test recall_rejects_a_call_for_another_vault() fail {
  let old = deployed_wound_down()
  let tx = recall_tx(old, with_position(old, 0, 0), 500_000_000, 500_000_000)
  let call: Data = AdapterCall {
    vault: #"0000000000000000000000000000000000000000000000000000000000",
    action: Redeem { receipts: 500_000_000, amount: 500_000_000 },
  }
  validate_recall(
    Transaction { ..tx, redeemers: [Pair(Withdraw(Script(adapter_a)), call)] },
  )
}

/// The adapter vouched for 500 returned; the state holds 499 more.
test recall_rejects_keeping_part_of_the_return() fail {
  let old = deployed_wound_down()
  let new = with_position(old, 0, 0)
  let tx = recall_tx(old, new, 500_000_000, 500_000_000)
  let short = Output {
    ..state_output(capital_params(), new),
    value: assets.add(
      state_value(capital_params(), wiring, new),
      "",
      "",
      -1_000_000,
    ),
  }
  validate_recall(Transaction { ..tx, outputs: [short] })
}

/// A payable head must be paid in the same Recall.
test recall_rejects_leaving_a_payable_exit() fail {
  let old = deployed_wound_down()
  let tx = recall_tx(old, with_position(old, 0, 0), 500_000_000, 500_000_000)
  validate_recall(
    Transaction {
      ..tx,
      reference_inputs: senior_head_refs(200_000_000),
      validity_range: interval.between(settle_from, settle_from + 60_000),
    },
  )
}

test recall_pays_the_queue() {
  let old = deployed_wound_down()
  let moved = with_position(old, 0, 0)
  let new = VaultState {
    ..moved,
    senior_shares: old.senior_shares - 300_000_000,
    senior_value: old.senior_value - 300_000_000,
  }
  // Only its queue inputs and outputs are used.
  let settled = settle_tx(
    funded_state(),
    seniors_paid(),
    senior_root(),
    two_seniors(),
    [200_000_000, 100_000_000],
  )
  expect [_, ..queue_inputs] = settled.inputs
  expect [_, ..queue_outputs] = settled.outputs
  validate_recall(
    Transaction {
      ..settled,
      inputs: [state_input(capital_params(), old), ..queue_inputs],
      outputs: [state_output(capital_params(), new), ..queue_outputs],
      reference_inputs: [genesis_ref(), queue_input(empty_root(Junior), 8)],
      redeemers: [
        adapter_call(Redeem { receipts: 500_000_000, amount: 500_000_000 }),
      ],
    },
  )
}

/// Reserve 500; the head needs 600. Returning only 50 leaves the head
/// unpayable: such a Recall makes no progress and is refused.
test recall_rejects_a_stalled_recall_that_cures_nothing() fail {
  let old = with_position(funded_state(), 900_000_000, 900_000_000)
  let p = VaultParams {
    ..capital_params(),
    adapters: [
      AdapterEntry {
        adapter_hash: adapter_a,
        receipt: VaultAsset(receipt_policy, "receipt"),
        cap: 2_000_000_000,
      },
    ],
    min_reserve_bps: 0,
  }
  validate(
    p,
    wiring,
    Recall { adapter: adapter_a },
    Transaction {
      ..logic_tx(),
      validity_range: interval.between(settle_from, settle_from + 60_000),
      inputs: [state_input(p, old)],
      reference_inputs: senior_head_refs(600_000_000),
      outputs: [state_output(p, with_position(old, 850_000_000, 850_000_000))],
      redeemers: [
        adapter_call(Redeem { receipts: 50_000_000, amount: 50_000_000 }),
      ],
    },
  )
}

/// With the head short, Fill is refused so a Recall can land.
test fill_rejects_while_the_head_waits_on_a_recall() fail {
  let old = with_position(funded_state(), 900_000_000, 900_000_000)
  let p = VaultParams {
    ..capital_params(),
    adapters: [
      AdapterEntry {
        adapter_hash: adapter_a,
        receipt: VaultAsset(receipt_policy, "receipt"),
        cap: 2_000_000_000,
      },
    ],
  }
  let new = VaultState {
    ..old,
    junior_shares: old.junior_shares + 1_000_000,
    junior_value: old.junior_value + 1_000_000,
  }
  let tx = deposit_tx(p, old, new, Junior, 1_000_000)
  fill(
    p,
    wiring,
    Transaction {
      ..tx,
      reference_inputs: senior_head_refs(600_000_000),
      validity_range: interval.between(settle_from, settle_from + 60_000),
    },
  )
}

/// Refs showing senior queue empty and junior node `a` at the head of
/// the junior queue.
fn junior_head_refs(shares: Int) -> List<Input> {
  let a = node(key_a, entry_at(Junior, shares, t_a), queue_end)
  [
    genesis_ref(),
    queue_input(empty_root(Senior), 7),
    queue_input(relink(empty_root(Junior), link_to(a)), 8),
    queue_input(a, 9),
  ]
}

fn recall_head_params() -> VaultParams {
  VaultParams {
    ..capital_params(),
    adapters: [
      AdapterEntry {
        adapter_hash: adapter_a,
        receipt: VaultAsset(receipt_policy, "receipt"),
        cap: 2_000_000_000,
      },
    ],
    min_reserve_bps: 0,
  }
}

/// Senior head needs 600 > 500 reserve, but is still younger than
/// `admit_delay`, so it cannot trigger a Recall.
test recall_rejects_short_head_still_in_admit_delay() fail {
  let p = recall_head_params()
  let old = with_position(funded_state(), 900_000_000, 900_000_000)
  validate(
    p,
    wiring,
    Recall { adapter: adapter_a },
    Transaction {
      ..logic_tx(),
      inputs: [state_input(p, old)],
      reference_inputs: senior_head_refs(600_000_000),
      outputs: [state_output(p, with_position(old, 0, 0))],
      redeemers: [
        adapter_call(Redeem { receipts: 900_000_000, amount: 900_000_000 }),
      ],
    },
  )
}

/// Junior head needs 100 > 50 reserve (floor holds), but is still in
/// `junior_notice`, so it cannot trigger a Recall.
test recall_rejects_short_junior_head_still_in_notice() fail {
  let p = recall_head_params()
  let old = with_position(funded_state(), 1_350_000_000, 1_350_000_000)
  validate(
    p,
    wiring,
    Recall { adapter: adapter_a },
    Transaction {
      ..logic_tx(),
      validity_range: interval.between(settle_from, settle_from + 60_000),
      inputs: [state_input(p, old)],
      reference_inputs: junior_head_refs(100_000_000),
      outputs: [state_output(p, with_position(old, 0, 0))],
      redeemers: [
        adapter_call(Redeem { receipts: 1_350_000_000, amount: 1_350_000_000 }),
      ],
    },
  )
}

/// Junior head is past `junior_notice` and needs 200 > 50 reserve, but
/// paying it would break `min_junior_bps` (200/1200 < 20%), so it
/// cannot trigger a Recall.
test recall_rejects_short_junior_head_breaking_floor() fail {
  let p = recall_head_params()
  let old = with_position(funded_state(), 1_350_000_000, 1_350_000_000)
  let after_notice = t_a + p.junior_notice
  validate(
    p,
    wiring,
    Recall { adapter: adapter_a },
    Transaction {
      ..logic_tx(),
      validity_range: interval.between(after_notice, after_notice + 60_000),
      inputs: [state_input(p, old)],
      reference_inputs: junior_head_refs(200_000_000),
      outputs: [state_output(p, with_position(old, 0, 0))],
      redeemers: [
        adapter_call(Redeem { receipts: 1_350_000_000, amount: 1_350_000_000 }),
      ],
    },
  )
}

/// Junior head is past `junior_notice`, keeps `min_junior_bps`
/// (300/1300 >= 20%), and needs 100 > 50 reserve: Recall succeeds and
/// pays it.
test recall_allowed_for_payable_short_junior_head() {
  let p = recall_head_params()
  let old = with_position(funded_state(), 1_350_000_000, 1_350_000_000)
  let a = node(key_a, entry_at(Junior, 100_000_000, t_a), queue_end)
  let j_root = relink(empty_root(Junior), link_to(a))
  let after_notice = t_a + p.junior_notice
  let new = VaultState {
    ..with_position(old, 0, 0),
    junior_shares: old.junior_shares - 100_000_000,
    junior_value: old.junior_value - 100_000_000,
  }
  validate(
    p,
    wiring,
    Recall { adapter: adapter_a },
    Transaction {
      ..logic_tx(),
      validity_range: interval.between(after_notice, after_notice + 60_000),
      inputs: [
        state_input(p, old),
        queue_input(j_root, 8),
        queue_input(a, 9),
      ],
      reference_inputs: [genesis_ref(), queue_input(empty_root(Senior), 7)],
      outputs: [
        state_output(p, new),
        queue_output(empty_root(Junior)),
        Output {
          address: owner,
          value: assets.from_lovelace(102_000_000),
          datum: NoDatum,
          reference_script: None,
        },
      ],
      mint: assets.from_asset(wiring.own, junior_token_name, -100_000_000)
        |> assets.add(wiring.own, queue_node_name(key_a), -1),
      redeemers: [
        adapter_call(Redeem { receipts: 1_350_000_000, amount: 1_350_000_000 }),
      ],
    },
  )
}
