//// Vault transitions, checked by the four logic scripts
//// (`validators/logic.ak`). The `vault` withdraw handler runs only the
//// shared `guards` and requires the action's logic script.
////
//// Every transition sees the whole transaction. It requires an exact
//// set of `vault` inputs, `vault` outputs and `vault`-policy mints, so
//// nothing rides along unchecked.

use aiken/collection/dict
use aiken/collection/list
use aiken/collection/pairs
use aiken/crypto.{ScriptHash}
use aiken/interval.{Finite, Interval}
use aiken/option
use cardano/address.{Address, Credential, Inline, Script}
use cardano/assets.{Assets, PolicyId}
use cardano/certificate.{
  AlwaysAbstain, DelegateBoth, DelegateCredential, RegisterAndDelegateCredential,
  UnregisterCredential,
}
use cardano/transaction.{
  InlineDatum, Input, NoDatum, Output, OutputReference, Transaction, Withdraw,
}
use contracts_library/authorization
use weir/settings
use weir/types.{
  AdapterAction, AdapterCall, Admit, Cancel, Close, Create, Deploy, DepositOrder,
  Fill, Harvest, Junior, LogicCall, PlaceOrder, Position, QueueElement,
  QueueEntry, QueueLink, QueueNode, QueueRoot, Recall, Redeem, Release, Request,
  Senior, Settle, Supply, Tranche, VaultAction, VaultAsset, VaultParams,
  VaultState, WindDown, YieldSplit, bps_denominator, genesis_token_name,
  is_lovelace, is_payable_address, is_request_time, junior_token_name, lovelace,
  order_token_name, params_are_valid, position, queue_end, queue_node_key,
  queue_node_name, queue_root_name, queue_unlinked, senior_token_name,
  share_token_name, sorts_before, state_token_name,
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

/// The logic scripts: each checks one group of actions. Splitting
/// keeps every script under the ledger's transaction size limit.
pub type LogicScripts {
  /// Request, Admit, Settle.
  queue: ScriptHash,
  /// PlaceOrder, Fill, Cancel.
  orders: ScriptHash,
  /// Create, WindDown, Release, Close, Harvest.
  lifecycle: ScriptHash,
  /// Deploy, Recall.
  capital: ScriptHash,
}

/// The logic script that checks `action`.
pub fn logic_for(logic: LogicScripts, action: VaultAction) -> ScriptHash {
  when action is {
    Request { .. } | Admit { .. } | Settle { .. } -> logic.queue
    PlaceOrder | Fill | Cancel -> logic.orders
    Create | WindDown | Release | Close | Harvest -> logic.lifecycle
    Deploy { .. } | Recall { .. } -> logic.capital
  }
}

/// What the `vault` withdraw handler checks: the guards every action
/// shares, and that `action`'s logic script runs in `tx` with exactly
/// this vault's hash and the same action. Binding the redeemer stops a
/// logic run for another vault, or another action, from counting.
pub fn delegates(
  wiring: Wiring,
  logic: LogicScripts,
  action: VaultAction,
  tx: Transaction,
) -> Bool {
  let call: Data = LogicCall { vault: wiring.own, action }
  and {
    guards(wiring, action, tx),
    pairs.get_first(tx.redeemers, Withdraw(Script(logic_for(logic, action)))) == Some(
      call,
    ),
  }
}

/// Only Create may mint the state NFT and only Close may burn it;
/// every other transition leaves it alone.
///
/// Only Harvest and Close may withdraw `vault_stake` rewards: Harvest
/// books them as yield, Close pays the last of them to the sponsor.
/// Otherwise any transaction builder could take them.
pub fn guards(wiring: Wiring, action: VaultAction, tx: Transaction) -> Bool {
  and {
    when action is {
      Harvest | Close -> True
      _ -> !pairs.has_key(tx.withdrawals, Script(wiring.stake_script))
    },
    mints(tx, wiring.state_policy) == when action is {
      Create -> [Pair(state_token_name, 1)]
      Close -> [Pair(state_token_name, -1)]
      _ -> []
    },
  }
}

/// Queue logic: Request, Admit, Settle. Any other action fails.
pub fn validate_queue(
  params: VaultParams,
  wiring: Wiring,
  action: VaultAction,
  tx: Transaction,
) -> Bool {
  when action is {
    Request { tranche, seed } -> request(params, wiring, tranche, seed, tx)
    Admit { tranche } -> admit(wiring, tranche, tx)
    Settle { tranche } -> settle(params, wiring, tranche, tx)
    _ -> False
  }
}

/// Order logic: PlaceOrder, Fill, Cancel. Any other action fails.
pub fn validate_orders(
  params: VaultParams,
  wiring: Wiring,
  action: VaultAction,
  tx: Transaction,
) -> Bool {
  when action is {
    PlaceOrder -> place_order(params, wiring, tx)
    Fill -> fill(params, wiring, tx)
    Cancel -> cancel(params, wiring, tx)
    _ -> False
  }
}

/// Lifecycle logic: Create, WindDown, Release, Close, Harvest. Any
/// other action fails.
pub fn validate_lifecycle(
  params: VaultParams,
  wiring: Wiring,
  action: VaultAction,
  tx: Transaction,
) -> Bool {
  when action is {
    Create -> create(params, wiring, tx)
    WindDown -> wind_down(params, wiring, tx)
    Release -> release(params, wiring, tx)
    Close -> close(wiring, tx)
    Harvest -> harvest(params, wiring, tx)
    _ -> False
  }
}

/// Capital logic: Deploy, Recall. Any other action fails.
pub fn validate_capital(
  params: VaultParams,
  wiring: Wiring,
  action: VaultAction,
  tx: Transaction,
) -> Bool {
  when action is {
    Deploy { adapter } -> deploy(params, wiring, adapter, tx)
    Recall { adapter } -> recall(params, wiring, adapter, tx)
    _ -> False
  }
}

/// The guards plus the action's logic, as one check (tests).
pub fn validate(
  params: VaultParams,
  wiring: Wiring,
  action: VaultAction,
  tx: Transaction,
) -> Bool {
  and {
    guards(wiring, action, tx),
    validate_queue(params, wiring, action, tx) || validate_orders(
      params,
      wiring,
      action,
      tx,
    ) || validate_lifecycle(params, wiring, action, tx) || validate_capital(
      params,
      wiring,
      action,
      tx,
    ),
  }
}

// ## Create

/// Mint the state NFT into a new state UTxO with initial values, the
/// two queue roots, empty, and the genesis marker. A sponsor commitment
/// is booked as locked junior shares, 1:1. Outputs, in order: state,
/// senior root, junior root, genesis.
pub fn create(params: VaultParams, wiring: Wiring, tx: Transaction) -> Bool {
  expect [output, senior_root, junior_root, genesis] = vault_outputs(tx, wiring)
  let state = state_from_output(output, params, wiring)
  and {
    params_are_valid(params),
    vault_inputs(tx, wiring) == [],
    mints(tx, wiring.state_policy) == [Pair(state_token_name, 1)],
    mints(tx, wiring.own) == [
      Pair(genesis_token_name, 1),
      Pair(queue_root_name(Senior), 1),
      Pair(queue_root_name(Junior), 1),
    ],
    is_genesis_output(genesis, wiring),
    is_empty_root(senior_root, wiring, Senior),
    is_empty_root(junior_root, wiring, Junior),
    state.senior_shares == 0,
    state.senior_value == 0,
    state.sponsor_locked >= 0,
    state.junior_shares == state.sponsor_locked,
    state.junior_value == state.sponsor_locked,
    state.deployed == [],
    !state.wound_down,
    is_valid_recipient(state.sponsor, wiring),
    stakes_vault(tx, wiring, state.stake_deposit),
  }
}

/// Create stakes the vault from the start, voting Always Abstain
/// (`vault_stake` checks the pool). Either it registers `vault_stake`
/// and records the deposit, or, if someone else already registered it
/// (registration needs no witness), it only delegates and records 0:
/// that deposit is not the sponsor's and is never refunded.
fn stakes_vault(tx: Transaction, wiring: Wiring, recorded: Int) -> Bool {
  let own = Script(wiring.stake_script)
  list.any(
    tx.certificates,
    fn(c) {
      when c is {
        RegisterAndDelegateCredential {
          credential,
          delegate: DelegateBoth { delegate_representative, .. },
          deposit,
        } ->
          credential == own && delegate_representative == AlwaysAbstain && deposit > 0 && deposit == recorded
        DelegateCredential {
          credential,
          delegate: DelegateBoth { delegate_representative, .. },
        } ->
          credential == own && delegate_representative == AlwaysAbstain && recorded == 0
        _ -> False
      }
    },
  )
}

/// The genesis UTxO: at the vault address, holding the marker and
/// lovelace only (the sponsor's), with no datum. Only Close spends it.
fn is_genesis_output(output: Output, wiring: Wiring) -> Bool {
  and {
    output.address == vault_address(wiring),
    assets.without_lovelace(output.value) == assets.from_asset(
      wiring.own,
      genesis_token_name,
      1,
    ),
    output.datum == NoDatum,
    output.reference_script == None,
  }
}

/// True when a reference input holds the genesis marker. Only Create
/// mints it, so this proves the vault was created by Create.
fn genesis_is_referenced(tx: Transaction, wiring: Wiring) -> Bool {
  list.any(
    tx.reference_inputs,
    fn(input) {
      assets.quantity_of(input.output.value, wiring.own, genesis_token_name) == 1
    },
  )
}

fn is_empty_root(output: Output, wiring: Wiring, tranche: Tranche) -> Bool {
  when element_from_output(output, wiring) is {
    QueueRoot { tranche: t, next, .. } -> t == tranche && next == queue_end
    _ -> False
  }
}

// ## Deposit orders

/// Fill deposit orders into the state, then pay what is payable in the
/// queue. Operator only. Paying is mandatory so the operator, the only
/// one who can repeat Fill, can never keep Settle out and stall exits.
///
/// Orders are priced in input order, each at the book left by the ones
/// before it. Then the queue is paid on the resulting book, exactly as
/// Settle would, up to `fill_batch` entries of one tranche. Fewer is
/// allowed only when the next entry is not payable, proven from
/// reference inputs.
///
/// Outputs, in order: the state, the paid tranche's root (when paying),
/// one payout per paid entry, then one share output per order.
pub fn fill(params: VaultParams, wiring: Wiring, tx: Transaction) -> Bool {
  let (state_inputs, others) = list.partition(
    vault_inputs(tx, wiring),
    is_state_input(_, wiring),
  )
  expect [state_input] = state_inputs
  let (order_inputs, queue_inputs) = list.partition(
    others,
    fn(i) {
      assets.quantity_of(i.output.value, wiring.own, order_token_name) == 1
    },
  )
  expect [_, ..] = order_inputs
  let old = state_from_input(state_input, wiring)
  expect Some((lower, upper)) = finite_bounds(tx.validity_range)
  let orders = list.map(
    order_inputs,
    fn(input) { order_from_output(input.output, params, wiring) },
  )
  expect [state_output, ..rest] = tx.outputs
  let new = state_from_output(state_output, params, wiring)
  let (paid, root_output, payouts, share_outputs) = split_queue(
    queue_inputs,
    rest,
    wiring,
  )
  let (book, minted) = fill_in_order(wiring.own, orders, share_outputs, old)
  // Strict: a head waiting on a Recall also blocks Fill, so the
  // operator cannot keep the Recall out.
  let (final, burned) = pay_queue(
    params,
    wiring,
    book,
    paid,
    root_output,
    payouts,
    lower,
    False,
    tx,
  )
  and {
    vault_outputs(tx, wiring) == with_root(state_output, root_output),
    new == final,
    mints(tx, wiring.own) == fill_mints(
      wiring.own,
      minted,
      list.length(orders),
      burned,
    ),
    // Bounds how far back the operator can set `lower`, which would
    // make queue heads look too young to pay.
    upper - lower <= params.max_validity_width,
    list.all(
      orders,
      fn(o) { interval.is_entirely_before(tx.validity_range, o.1st.expires_at) },
    ),
    // A forged state (NFT moved here outside Create) has no roots, so
    // deposits into it could never exit.
    genesis_is_referenced(tx, wiring),
    deposits_open(params, old, tx),
    // Senior deposits lower junior's share; checking the final state
    // covers every order.
    minted.1st == 0 || junior_floor_holds(params, new),
    authorization.is_authorized(
      operator_of(params, tx),
      tx.extra_signatories,
      tx.withdrawals,
    ),
  }
}

/// Who may fill and deploy: Settings' operator, or the parameter.
fn operator_of(params: VaultParams, tx: Transaction) -> Credential {
  when params.settings is {
    None -> params.operator
    Some(nft) -> settings.read(tx, nft).operator
  }
}

/// The state output followed by the root output, when there is one.
fn with_root(state_output: Output, root_output: Option<Output>) -> List<Output> {
  when root_output is {
    None -> [state_output]
    Some(root_output) -> [state_output, root_output]
  }
}

/// Split queue inputs into the root and nodes being paid, and the
/// outputs after the state into the root's continuation, one payout
/// per node, and the rest. No queue inputs: nothing is paid.
fn split_queue(
  queue_inputs: List<Input>,
  outputs: List<Output>,
  wiring: Wiring,
) -> (
  Option<(QueueElement, List<QueueElement>)>,
  Option<Output>,
  List<Output>,
  List<Output>,
) {
  when queue_inputs is {
    [] -> (None, None, [], outputs)
    _ -> {
      let elements = list.map(
        queue_inputs,
        fn(input) { element_from_input(input, wiring) },
      )
      expect ([root], nodes) = list.partition(elements, is_root)
      expect [] != nodes
      expect [root_output, ..later] = outputs
      let count = list.length(nodes)
      (
        Some((root, nodes)),
        Some(root_output),
        list.take(later, count),
        list.drop(later, count),
      )
    }
  }
}

/// Pay the queue on `book` exactly as Settle would, up to `fill_batch`
/// entries of one tranche; fewer only when the next entry is not
/// payable, proven from reference inputs. Nothing paid: nothing may be
/// payable. Returns the book after paying and the burns.
///
/// `stalled_ok`: an entry the reserve cannot cover counts as not
/// payable (Recall, when the protocol is short of liquidity). Fill and
/// Deploy pass False, so such an entry blocks them and a Recall can
/// land.
fn pay_queue(
  params: VaultParams,
  wiring: Wiring,
  book: VaultState,
  paid: Option<(QueueElement, List<QueueElement>)>,
  root_output: Option<Output>,
  payouts: List<Output>,
  lower: Int,
  stalled_ok: Bool,
  tx: Transaction,
) -> (VaultState, Assets) {
  when paid is {
    None -> {
      expect nothing_payable(params, wiring, book, lower, stalled_ok, tx)
      (book, assets.zero)
    }
    Some((root, nodes)) -> {
      expect QueueRoot { tranche, next: first, .. } = root
      expect Some(root_output) = root_output
      let (in_order, rest_link) = walk(first, nodes)
      let (shares, value) = tranche_book(book, tranche)
      let notice_applies = tranche == Junior && !book.wound_down
      let (shares, value, burned) = pay_in_order(
        params,
        tranche,
        in_order,
        payouts,
        shares,
        value,
        0,
        notice_applies,
        lower,
      )
      let final = with_tranche(book, tranche, shares, value)
      expect and {
          when tranche is {
            Senior -> True
            Junior -> senior_queue_is_empty(tx, wiring)
          },
          continues(root, root_output, rest_link, wiring),
          list.length(in_order) == params.fill_batch || !payable_at(
            params,
            wiring,
            tranche,
            rest_link,
            final,
            lower,
            stalled_ok,
            tx,
          ),
          !notice_applies || junior_floor_holds(params, final),
        }
      let burns = list.foldl(
        in_order,
        assets.from_asset(wiring.own, share_token_name(tranche), -burned),
        fn(pair, acc) {
          assets.add(acc, wiring.own, queue_node_name(pair.1st), -1)
        },
      )
      (final, burns)
    }
  }
}

/// Price each order at the book left by the ones before it, checking
/// its share output. Returns the book and the (senior, junior) shares
/// minted.
fn fill_in_order(
  own: PolicyId,
  orders: List<(DepositOrder, Int)>,
  outputs: List<Output>,
  book: VaultState,
) -> (VaultState, (Int, Int)) {
  when orders is {
    [] -> (book, (0, 0))
    [(order, amount), ..rest] -> {
      expect [output, ..later] = outputs
      let (shares, value) = tranche_book(book, order.tranche)
      expect Some(minted) = shares_for_deposit(amount, shares, value)
      expect and {
          minted > 0,
          output.address == order.owner,
          // At least the order's lovelace (the operator may add some),
          // and exactly the minted shares.
          assets.lovelace_of(output.value) >= order.min_utxo,
          assets.without_lovelace(output.value) == assets.from_asset(
            own,
            share_token_name(order.tranche),
            minted,
          ),
          output.datum == NoDatum,
          output.reference_script == None,
        }
      let book = with_tranche(
        book,
        order.tranche,
        shares + minted,
        value + amount,
      )
      let (book, (senior, junior)) = fill_in_order(own, rest, later, book)
      when order.tranche is {
        Senior -> (book, (senior + minted, junior))
        Junior -> (book, (senior, junior + minted))
      }
    }
  }
}

/// Exactly what Fill mints under the `vault` policy: the shares, the
/// burned order tokens and what paying the queue burns.
fn fill_mints(
  own: PolicyId,
  minted: (Int, Int),
  orders: Int,
  burned: Assets,
) -> Pairs<ByteArray, Int> {
  let all = burned
    |> assets.add(own, senior_token_name, minted.1st)
    |> assets.add(own, junior_token_name, minted.2nd)
    |> assets.add(own, order_token_name, -orders)
  assets.tokens(all, own) |> dict.to_pairs
}

/// True when nothing in the queue is payable: the senior queue's head
/// is too young, or the senior queue is empty and the junior queue is
/// empty or its head is not payable. Proven from reference inputs.
fn nothing_payable(
  params: VaultParams,
  wiring: Wiring,
  book: VaultState,
  lower: Int,
  stalled_ok: Bool,
  tx: Transaction,
) -> Bool {
  let senior = referenced_root(tx, wiring, Senior)
  if senior != queue_end {
    !payable_at(params, wiring, Senior, senior, book, lower, stalled_ok, tx)
  } else {
    !payable_at(
      params,
      wiring,
      Junior,
      referenced_root(tx, wiring, Junior),
      book,
      lower,
      stalled_ok,
      tx,
    )
  }
}

/// True when `entry` is due on `book` at validity lower bound `lower`
/// (ignoring whether the reserve can cover `amount`).
fn entry_is_due(
  params: VaultParams,
  tranche: Tranche,
  entry: QueueEntry,
  book: VaultState,
  amount: Int,
  lower: Int,
) -> Bool {
  let (shares, value) = tranche_book(book, tranche)
  let after = with_tranche(
    book,
    tranche,
    shares - entry.shares,
    value - amount,
  )
  and {
    lower >= entry.inserted_at + params.admit_delay,
    when tranche is {
      Senior -> True
      // Waived after wind-down, as in Settle.
      Junior -> book.wound_down || and {
          lower >= entry.inserted_at + params.junior_notice,
          junior_floor_holds(params, after),
        }
    },
  }
}

/// Is the entry at `link` payable on `book`, by the rules Settle
/// applies? `queue_end` is never payable. Otherwise the node must be a
/// reference input at exactly that position.
fn payable_at(
  params: VaultParams,
  wiring: Wiring,
  tranche: Tranche,
  link: QueueLink,
  book: VaultState,
  lower: Int,
  stalled_ok: Bool,
  tx: Transaction,
) -> Bool {
  if link == queue_end {
    False
  } else {
    expect Some(input) = list.find(
      tx.reference_inputs,
      fn(i) {
        assets.quantity_of(
          i.output.value,
          wiring.own,
          queue_node_name(link.key),
        ) == 1
      },
    )
    expect QueueNode { key, entry, .. } = element_from_input(input, wiring)
    expect position(key, entry) == link
    let (shares, value) = tranche_book(book, tranche)
    let amount = payout_for(entry.shares, shares, value)
    and {
      entry_is_due(params, tranche, entry, book, amount, lower),
      !stalled_ok || amount <= reserve(book),
    }
  }
}

/// The first link of `tranche`'s root, read from a reference input.
fn referenced_root(
  tx: Transaction,
  wiring: Wiring,
  tranche: Tranche,
) -> QueueLink {
  expect Some(input) = list.find(
    tx.reference_inputs,
    fn(i) {
      assets.quantity_of(i.output.value, wiring.own, queue_root_name(tranche)) == 1
    },
  )
  expect QueueRoot { tranche: t, next, .. } = element_from_input(input, wiring)
  expect t == tranche
  next
}

/// Lock a deposit in an order UTxO. Anyone; touches no other vault
/// UTxO, so it cannot be blocked by vault traffic.
pub fn place_order(params: VaultParams, wiring: Wiring, tx: Transaction) -> Bool {
  expect [output] = vault_outputs(tx, wiring)
  let (order, _) = order_from_output(output, params, wiring)
  and {
    vault_inputs(tx, wiring) == [],
    output.address == vault_address(wiring),
    output.reference_script == None,
    is_valid_recipient(order.owner, wiring),
    mints(tx, wiring.own) == [Pair(order_token_name, 1)],
  }
}

/// Return an unfilled order to its owner: authorized by the owner's
/// payment credential, or by anyone from `expires_at` on. Reads no
/// state, so it works while paused, after wind-down and after Close.
///
/// The refund is tagged with the order's outref, so one output cannot
/// satisfy the Cancel of two equal orders at different vaults (double
/// satisfaction: the submitter would keep the other deposit).
pub fn cancel(params: VaultParams, wiring: Wiring, tx: Transaction) -> Bool {
  expect [input] = vault_inputs(tx, wiring)
  let (order, _) = order_from_output(input.output, params, wiring)
  expect [refund, ..] = tx.outputs
  and {
    vault_outputs(tx, wiring) == [],
    mints(tx, wiring.own) == [Pair(order_token_name, -1)],
    refund.address == order.owner,
    refund.value == assets.add(
      input.output.value,
      wiring.own,
      order_token_name,
      -1,
    ),
    refund.datum == InlineDatum(input.output_reference),
    refund.reference_script == None,
    or {
      interval.is_entirely_after(tx.validity_range, order.expires_at - 1),
      authorization.is_authorized(
        order.owner.payment_credential,
        tx.extra_signatories,
        tx.withdrawals,
      ),
    },
  }
}

/// An order UTxO's datum and amount. Its value must be exactly the
/// order token, `min_utxo` lovelace and a positive amount of the vault
/// asset.
fn order_from_output(
  output: Output,
  params: VaultParams,
  wiring: Wiring,
) -> (DepositOrder, Int) {
  expect InlineDatum(data) = output.datum
  expect order: DepositOrder = data
  let VaultAsset { policy_id, asset_name } = params.asset
  let amount = if is_lovelace(params.asset) {
    assets.lovelace_of(output.value) - order.min_utxo
  } else {
    assets.quantity_of(output.value, policy_id, asset_name)
  }
  expect and {
      amount > 0,
      order.min_utxo > 0,
      output.value == (
        assets.from_lovelace(order.min_utxo)
          |> assets.add(policy_id, asset_name, amount)
          |> assets.add(wiring.own, order_token_name, 1)
      ),
    }
  (order, amount)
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

// ## Wind-down

/// Latch `wound_down`. Permissionless. Allowed once `maturity` has
/// passed, or while Settings signals `wind_down`. The maturity path
/// never reads Settings, so Settings `Close` cannot block it. Only
/// `wound_down` changes; latching twice is rejected, so no one can
/// spend the state UTxO for nothing.
pub fn wind_down(params: VaultParams, wiring: Wiring, tx: Transaction) -> Bool {
  expect [input] = vault_inputs(tx, wiring)
  expect [output] = vault_outputs(tx, wiring)
  let old = state_from_input(input, wiring)
  let new = state_from_output(output, params, wiring)
  and {
    !old.wound_down,
    new == VaultState { ..old, wound_down: True },
    mints(tx, wiring.own) == [],
    or {
      interval.is_entirely_after(tx.validity_range, params.maturity),
      when params.settings is {
        None -> False
        Some(nft) -> settings.read(tx, nft).wind_down
      },
    },
  }
}

/// Mint the sponsor's locked junior shares to `sponsor`. Permissionless.
/// Allowed once wound down with nothing deployed: no further loss is
/// possible, so the lock protects no one. The book does not change
/// (`junior_shares` already counts the lock). The sponsor then exits
/// through the queue like any junior.
///
/// Outputs, in order: state, then the sponsor's shares (exactly those
/// tokens, no datum).
pub fn release(params: VaultParams, wiring: Wiring, tx: Transaction) -> Bool {
  expect [input] = vault_inputs(tx, wiring)
  expect [state_output, paid, ..] = tx.outputs
  let old = state_from_input(input, wiring)
  let new = state_from_output(state_output, params, wiring)
  let shares = assets.from_asset(
    wiring.own,
    junior_token_name,
    old.sponsor_locked,
  )
  and {
    old.wound_down,
    old.deployed == [],
    old.sponsor_locked > 0,
    new == VaultState { ..old, sponsor_locked: 0 },
    vault_outputs(tx, wiring) == [state_output],
    mints(tx, wiring.own) == [Pair(junior_token_name, old.sponsor_locked)],
    paid.address == old.sponsor,
    assets.without_lovelace(paid.value) == shares,
    paid.datum == NoDatum,
    paid.reference_script == None,
  }
}

/// Burn the state NFT, both roots and the genesis marker, and pay all
/// their lovelace to `sponsor`. Permissionless. Allowed only once
/// wound down with the whole book at zero: no shares (so no queue node
/// or wallet holds a claim), no value, nothing deployed.
///
/// Requiring zero value too (not only zero shares) is deliberate: value
/// left with no shares must not go to the sponsor. Such a vault never
/// closes; only the sponsor's lovelace stays locked.
///
/// The sponsor payment is `outputs[0]`, tagged with an inline datum
/// holding the state policy, so one output cannot satisfy the Close of
/// two vaults with the same sponsor (double satisfaction).
pub fn close(wiring: Wiring, tx: Transaction) -> Bool {
  let inputs = vault_inputs(tx, wiring)
  let (state_inputs, others) = list.partition(inputs, is_state_input(_, wiring))
  expect [state_input] = state_inputs
  let (genesis_inputs, root_inputs) = list.partition(
    others,
    fn(i) {
      assets.quantity_of(i.output.value, wiring.own, genesis_token_name) == 1
    },
  )
  expect [genesis_input] = genesis_inputs
  // Each must hold its own root token (`element_from_input`).
  let roots = list.map(root_inputs, element_from_input(_, wiring))
  let is_empty = fn(tranche) {
    list.any(
      roots,
      fn(e) {
        when e is {
          QueueRoot { tranche: t, next, .. } ->
            t == tranche && next == queue_end
          _ -> False
        }
      },
    )
  }
  let state = state_from_input(state_input, wiring)
  let lovelace = list.foldl(
    inputs,
    0,
    fn(i, sum) { sum + assets.lovelace_of(i.output.value) },
  )
  expect [paid, ..] = tx.outputs
  let rewards = pairs.get_first(tx.withdrawals, Script(wiring.stake_script))
    |> option.or_else(0)
  and {
    state.wound_down,
    state.senior_shares == 0,
    state.junior_shares == 0,
    state.senior_value == 0,
    state.junior_value == 0,
    state.sponsor_locked == 0,
    state.deployed == [],
    list.length(roots) == 2,
    is_empty(Senior),
    is_empty(Junior),
    is_genesis_output(genesis_input.output, wiring),
    vault_outputs(tx, wiring) == [],
    mints(tx, wiring.own) == [
      Pair(genesis_token_name, -1),
      Pair(queue_root_name(Senior), -1),
      Pair(queue_root_name(Junior), -1),
    ],
    // The last rewards go to the sponsor: the withdrawal is required
    // (the ledger only accepts the full balance), so no one can close
    // and strand them. A deposit the sponsor paid is refunded too, by
    // deregistering. One they did not pay must stay in place, or the
    // Close builder could take its refund.
    pairs.has_key(tx.withdrawals, Script(wiring.stake_script)),
    list.any(
      tx.certificates,
      fn(c) {
        when c is {
          // The refund field is the ledger's: match the credential.
          UnregisterCredential { credential, .. } ->
            credential == Script(wiring.stake_script)
          _ -> False
        }
      },
    ) == ( state.stake_deposit > 0 ),
    paid.address == state.sponsor,
    assets.without_lovelace(paid.value) == assets.zero,
    assets.lovelace_of(paid.value) >= lovelace + rewards + state.stake_deposit,
    paid.datum == InlineDatum(wiring.state_policy),
    paid.reference_script == None,
  }
}

// ## Harvest

/// Book the `vault_stake` reward balance as yield. Permissionless. The
/// ledger only allows withdrawing the full balance. The reserve grows by
/// exactly that amount; the yield script decides the split, and this
/// checks what every split must respect: nothing but the two values
/// changes, neither falls, a tranche with no shares gets nothing.
///
/// ADA vaults only: rewards are lovelace, not another vault asset.
pub fn harvest(params: VaultParams, wiring: Wiring, tx: Transaction) -> Bool {
  expect [input] = vault_inputs(tx, wiring)
  expect [output] = vault_outputs(tx, wiring)
  let old = state_from_input(input, wiring)
  let new = state_from_output(output, params, wiring)
  expect Some(rewards) = pairs.get_first(
    tx.withdrawals,
    Script(wiring.stake_script),
  )
  and {
    params.asset == lovelace,
    rewards > 0,
    new == book_yield(params, old, rewards, tx),
    mints(tx, wiring.own) == [],
  }
}

/// `book` with yield `y` added, split by the yield script. The script
/// must run with a `YieldSplit` naming this book and `y`; this checks
/// what every split must respect: neither part is negative, and a
/// tranche with no shares gets nothing.
fn book_yield(
  params: VaultParams,
  book: VaultState,
  y: Int,
  tx: Transaction,
) -> VaultState {
  // A redeemer exists only for a script that runs (the ledger rejects
  // extra redeemers), so the split was checked.
  expect Some(data) = pairs.get_first(
    tx.redeemers,
    Withdraw(Script(params.yield_script)),
  )
  expect split: YieldSplit = data
  let senior = split.senior_part
  expect and {
      split == YieldSplit {
        senior_shares: book.senior_shares,
        senior_value: book.senior_value,
        junior_shares: book.junior_shares,
        junior_value: book.junior_value,
        amount: y,
        senior_part: senior,
      },
      senior >= 0,
      senior <= y,
      book.senior_shares + book.junior_shares > 0,
      book.senior_shares > 0 || senior == 0,
      book.junior_shares > 0 || senior == y,
    }
  VaultState {
    ..book,
    senior_value: book.senior_value + senior,
    junior_value: book.junior_value + y - senior,
  }
}

// ## Deploy

/// Move `amount` of reserve into `adapter`'s protocol for receipts.
/// Operator only. Only while deposits are open and nothing in the
/// queue is payable or waiting on a Recall, proven from reference
/// inputs: so the operator cannot repeat Deploy to keep exits out.
/// The adapter must run with `Supply`, checking the receipts are fair.
///
/// Within the adapter's effective cap (the parameter's, lowered by
/// Settings when the vault has one), `max_deployed_entries`, and the
/// reserve floor afterwards. Only `deployed` changes. A new position
/// is appended to `deployed`.
pub fn deploy(
  params: VaultParams,
  wiring: Wiring,
  adapter: ScriptHash,
  tx: Transaction,
) -> Bool {
  expect [input] = vault_inputs(tx, wiring)
  expect [output] = vault_outputs(tx, wiring)
  let old = state_from_input(input, wiring)
  let new = state_from_output(output, params, wiring)
  expect Some((lower, upper)) = finite_bounds(tx.validity_range)
  expect Supply { amount, receipts } = adapter_action(wiring, adapter, tx)
  let position = when pairs.get_first(old.deployed, adapter) is {
    None -> Position { principal: 0, receipts: 0 }
    Some(p) -> p
  }
  let grown = Position {
    principal: position.principal + amount,
    receipts: position.receipts + receipts,
  }
  let deployed = if position.receipts == 0 {
    list.concat(old.deployed, [Pair(adapter, grown)])
  } else {
    with_position(old.deployed, adapter, grown)
  }
  and {
    amount > 0,
    receipts > 0,
    new == VaultState { ..old, deployed },
    grown.principal <= cap_of(params, adapter, tx),
    list.length(deployed) <= params.max_deployed_entries,
    reserve_floor_holds(params, new),
    deposits_open(params, old, tx),
    nothing_payable(params, wiring, new, lower, False, tx),
    upper - lower <= params.max_validity_width,
    mints(tx, wiring.own) == [],
    authorization.is_authorized(
      operator_of(params, tx),
      tx.extra_signatories,
      tx.withdrawals,
    ),
  }
}

/// The adapter's effective cap. Fails for an adapter not in the
/// parameters or, with Settings, not enabled there.
fn cap_of(params: VaultParams, adapter: ScriptHash, tx: Transaction) -> Int {
  expect Some(entry) = list.find(
    params.adapters,
    fn(e) { e.adapter_hash == adapter },
  )
  when params.settings is {
    None -> entry.cap
    Some(nft) -> {
      expect Some(limit) = list.find(
        settings.read(tx, nft).adapters,
        fn(l) { l.adapter_hash == adapter },
      )
      if limit.cap < entry.cap {
        limit.cap
      } else {
        entry.cap
      }
    }
  }
}

/// `reserve * 10_000 >= min_reserve_bps * total`, exactly.
fn reserve_floor_holds(params: VaultParams, state: VaultState) -> Bool {
  let total = state.senior_value + state.junior_value
  reserve(state) * bps_denominator >= params.min_reserve_bps * total
}

/// The action `adapter` runs with, which must name this vault.
fn adapter_action(
  wiring: Wiring,
  adapter: ScriptHash,
  tx: Transaction,
) -> AdapterAction {
  expect Some(data) = pairs.get_first(tx.redeemers, Withdraw(Script(adapter)))
  expect AdapterCall { vault, action }: AdapterCall = data
  expect vault == wiring.own
  action
}

fn with_position(
  deployed: Pairs<ScriptHash, Position>,
  adapter: ScriptHash,
  position: Position,
) -> Pairs<ScriptHash, Position> {
  list.map(
    deployed,
    fn(Pair(hash, p)) {
      if hash == adapter {
        Pair(hash, position)
      } else {
        Pair(hash, p)
      }
    },
  )
}

// ## Recall

/// Redeem receipts at `adapter` back into the reserve, book the gain or
/// loss, then pay the queue as Fill does. Anyone. The adapter must run
/// with `Redeem`, checking the amount returned is fair.
///
/// Allowed after wind-down, or when the reserve is below its floor, or
/// when the queue's head needs more than the reserve holds. Reads no
/// Settings, so it works while paused, after Settings `Close`, and for
/// an adapter the admin has disabled.
///
/// Redeeming `r` of `R` receipts retires `floor(principal * r / R)` of
/// principal, all of it when `r = R`. The amount returned less that is
/// the gain, split by the yield script, or the loss, charged to junior
/// first. Paying is mandatory, so repeating Recall moves exits forward.
/// A head the reserve still cannot cover counts as not payable: the
/// vault is stalled until the protocol has liquidity.
///
/// Outputs, in order: the state, the paid tranche's root (when paying),
/// one payout per paid entry.
pub fn recall(
  params: VaultParams,
  wiring: Wiring,
  adapter: ScriptHash,
  tx: Transaction,
) -> Bool {
  let (state_inputs, queue_inputs) = list.partition(
    vault_inputs(tx, wiring),
    is_state_input(_, wiring),
  )
  expect [state_input] = state_inputs
  let old = state_from_input(state_input, wiring)
  expect Some((lower, upper)) = finite_bounds(tx.validity_range)
  expect [state_output, ..rest] = tx.outputs
  let new = state_from_output(state_output, params, wiring)
  expect Some(position) = pairs.get_first(old.deployed, adapter)
  expect Redeem { receipts, amount } = adapter_action(wiring, adapter, tx)
  expect receipts > 0 && receipts <= position.receipts && amount >= 0
  let retired = if receipts == position.receipts {
    position.principal
  } else {
    position.principal * receipts / position.receipts
  }
  let deployed = if receipts == position.receipts {
    pairs.delete_first(old.deployed, adapter)
  } else {
    with_position(
      old.deployed,
      adapter,
      Position {
        principal: position.principal - retired,
        receipts: position.receipts - receipts,
      },
    )
  }
  let moved = VaultState { ..old, deployed }
  let booked = if amount > retired {
    book_yield(params, moved, amount - retired, tx)
  } else {
    book_loss(moved, retired - amount)
  }
  let (paid, root_output, payouts, _) = split_queue(queue_inputs, rest, wiring)
  let (final, burned) = pay_queue(
    params,
    wiring,
    booked,
    paid,
    root_output,
    payouts,
    lower,
    True,
    tx,
  )
  and {
    old.wound_down || !reserve_floor_holds(params, old) || head_is_short(
      params,
      wiring,
      old,
      lower,
      tx,
    ),
    // Each Recall must make progress, or one redeeming a single receipt
    // every block could hold the state UTxO and keep exits out: close
    // the position, pay an exit, or restore a broken reserve floor.
    receipts == position.receipts || paid != None || !reserve_floor_holds(
      params,
      old,
    ) && reserve_floor_holds(params, final),
    new == final,
    vault_outputs(tx, wiring) == with_root(state_output, root_output),
    mints(tx, wiring.own) == (
      assets.tokens(burned, wiring.own) |> dict.to_pairs
    ),
    upper - lower <= params.max_validity_width,
  }
}

/// Charge `loss` to junior first, then senior.
fn book_loss(book: VaultState, loss: Int) -> VaultState {
  let junior = if loss < book.junior_value {
    loss
  } else {
    book.junior_value
  }
  VaultState {
    ..book,
    junior_value: book.junior_value - junior,
    senior_value: book.senior_value - ( loss - junior ),
  }
}

/// True when the queue's head (senior's, or junior's when the senior
/// queue is empty) is otherwise payable and needs more than the
/// reserve holds. Roots and the head node are read from inputs or
/// reference inputs.
fn head_is_short(
  params: VaultParams,
  wiring: Wiring,
  book: VaultState,
  lower: Int,
  tx: Transaction,
) -> Bool {
  let senior = root_link(tx, wiring, Senior)
  let (tranche, link) = if senior != queue_end {
    (Senior, senior)
  } else {
    (Junior, root_link(tx, wiring, Junior))
  }
  if link == queue_end {
    False
  } else {
    expect Some(element) = find_element(tx, wiring, queue_node_name(link.key))
    expect QueueNode { key, entry, .. } = element
    expect position(key, entry) == link
    let (shares, value) = tranche_book(book, tranche)
    let amount = payout_for(entry.shares, shares, value)
    entry_is_due(params, tranche, entry, book, amount, lower) && amount > reserve(
      book,
    )
  }
}

/// The first link of `tranche`'s root, from an input or reference input.
fn root_link(tx: Transaction, wiring: Wiring, tranche: Tranche) -> QueueLink {
  expect Some(QueueRoot { tranche: t, next, .. }) = find_element(
    tx,
    wiring,
    queue_root_name(tranche),
  )
  expect t == tranche
  next
}

/// The queue element holding `token`, among inputs then reference
/// inputs.
fn find_element(
  tx: Transaction,
  wiring: Wiring,
  token: ByteArray,
) -> Option<QueueElement> {
  let holds = fn(i: Input) {
    assets.quantity_of(i.output.value, wiring.own, token) == 1
  }
  when list.find(tx.inputs, holds) is {
    Some(input) -> Some(element_from_input(input, wiring))
    None ->
      list.find(tx.reference_inputs, holds)
        |> option.map(element_from_input(_, wiring))
  }
}

fn is_state_input(input: Input, wiring: Wiring) -> Bool {
  assets.quantity_of(input.output.value, wiring.state_policy, state_token_name) == 1
}

// ## Request

/// Create an unlinked node of `tranche`, keyed by `seed`. Spends no
/// `vault` UTxO and reads nothing, so no other transaction can block or
/// invalidate it. Allowed while paused, after wind-down and after
/// Settings `Close`.
pub fn request(
  params: VaultParams,
  wiring: Wiring,
  tranche: Tranche,
  seed: OutputReference,
  tx: Transaction,
) -> Bool {
  let key = queue_node_key(seed)
  expect [node_output] = vault_outputs(tx, wiring)
  expect QueueNode { key: node_key, entry, next } = element_from_output(
    node_output,
    wiring,
  )
  expect Some((lower, upper)) = finite_bounds(tx.validity_range)
  and {
    // Spending `seed` makes the key unique.
    list.any(tx.inputs, fn(input) { input.output_reference == seed }),
    vault_inputs(tx, wiring) == [],
    node_key == key,
    next == queue_unlinked,
    entry.tranche == tranche,
    // No minimum: any holder can exit. A zero-share entry would cost
    // nothing in shares and only delay the queue.
    entry.shares > 0,
    // Not backdatable: the upper bound is never before the real time.
    entry.inserted_at == upper,
    is_request_time(upper),
    upper - lower <= params.max_validity_width,
    // An owner Settle cannot pay would block the queue for good: a
    // malformed address fails at the ledger, and a `vault` payout
    // would be a second vault output, which Settle rejects.
    is_valid_recipient(entry.owner, wiring),
    mints(tx, wiring.own) == [Pair(queue_node_name(key), 1)],
  }
}

/// True when `address` can receive a payout, share output, refund, or
/// sponsor payment without failing at the ledger or creating an
/// unexpected `vault` output.
fn is_valid_recipient(address: Address, wiring: Wiring) -> Bool {
  is_payable_address(address) && address.payment_credential != Script(
    wiring.own,
  )
}

// ## Admit

/// Link a run of unlinked nodes of `tranche` into its list right after
/// one anchor: the root or a linked node. Positions must increase
/// strictly from the anchor through the run to the anchor's old link,
/// and every link written holds the exact position it points to, so
/// the list stays sorted and every linked node stays reachable from
/// the root. Reads nothing; allowed in any vault state.
///
/// Outputs, in order: the anchor, then the run in position order. Each
/// continues its input (matched by token), changing only its link and
/// optionally topping up its lovelace.
pub fn admit(wiring: Wiring, tranche: Tranche, tx: Transaction) -> Bool {
  let elements = list.map(
    vault_inputs(tx, wiring),
    fn(input) { element_from_input(input, wiring) },
  )
  // The anchor is the only input already in the list. An unlinked node
  // can never anchor: linking after it would strand the run.
  expect ([anchor], unlinked) = list.partition(
    elements,
    fn(element) { link_of(element) != queue_unlinked },
  )
  expect [anchor_output, ..run_outputs] = vault_outputs(tx, wiring)
  let run = list.map(
    run_outputs,
    fn(output) {
      expect QueueNode { key, .. } = element_from_output(output, wiring)
      expect Some(node) = list.find(
        unlinked,
        fn(element) {
          when element is {
            QueueNode { key: k, .. } -> k == key
            _ -> False
          }
        },
      )
      (node, output)
    },
  )
  let positions = list.map(run, fn(pair) { position_of(pair.1st) })
  expect [first, ..later] = positions
  let old_link = link_of(anchor)
  let new_links = list.concat(later, [old_link])
  let bounded = when anchor is {
    QueueRoot { .. } -> list.concat(positions, [old_link])
    QueueNode { .. } ->
      [position_of(anchor), ..list.concat(positions, [old_link])]
  }
  and {
    tranche_of(anchor) == tranche,
    // Strict order makes the matched inputs distinct; equal counts make
    // the run exactly the unlinked inputs.
    list.length(run) == list.length(unlinked),
    list.all(run, fn(pair) { tranche_of(pair.1st) == tranche }),
    strictly_increasing(bounded),
    continues(anchor, anchor_output, first, wiring),
    list.all(
      list.zip(run, new_links),
      fn(item) {
        let ((node, output), link) = item
        continues(node, output, link, wiring)
      },
    ),
    mints(tx, wiring.own) == [],
  }
}

fn strictly_increasing(links: List<QueueLink>) -> Bool {
  when links is {
    [a, b, ..rest] -> sorts_before(a, b) && strictly_increasing([b, ..rest])
    _ -> True
  }
}

// ## Settle

/// Pay the first nodes of `tranche`'s queue in list order, each in full
/// at the tranche's current price, from the reserve. Seniors first:
/// juniors only while the senior queue is empty, shown by the senior
/// root as a reference input. Every paid node is at least
/// `admit_delay` old. Never reads Settings.
///
/// Inputs: the state, `tranche`'s root and the nodes paid. Outputs are
/// positional: `outputs[0]` is the state, `outputs[1]` the root,
/// `outputs[2 + i]` pays the i-th node, so one payout cannot satisfy
/// two nodes.
pub fn settle(
  params: VaultParams,
  wiring: Wiring,
  tranche: Tranche,
  tx: Transaction,
) -> Bool {
  let (state_inputs, queue_inputs) = list.partition(
    vault_inputs(tx, wiring),
    fn(input) {
      assets.quantity_of(
        input.output.value,
        wiring.state_policy,
        state_token_name,
      ) == 1
    },
  )
  expect [state_input] = state_inputs
  let old = state_from_input(state_input, wiring)
  let elements = list.map(
    queue_inputs,
    fn(input) { element_from_input(input, wiring) },
  )
  expect ([root], nodes) = list.partition(elements, is_root)
  expect QueueRoot { tranche: root_tranche, next: first, .. } = root
  expect [] != nodes
  let (in_order, rest_link) = walk(first, nodes)
  expect [state_output, root_output, ..payouts] = tx.outputs
  let new = state_from_output(state_output, params, wiring)
  let (shares, value) = tranche_book(old, tranche)
  let notice_applies = tranche == Junior && !old.wound_down
  expect Some((lower, _)) = finite_bounds(tx.validity_range)
  let (shares, value, burned) = pay_in_order(
    params,
    tranche,
    in_order,
    payouts,
    shares,
    value,
    0,
    notice_applies,
    lower,
  )
  and {
    root_tranche == tranche,
    when tranche is {
      Senior -> True
      Junior -> senior_queue_is_empty(tx, wiring)
    },
    vault_outputs(tx, wiring) == [state_output, root_output],
    // The root continues, its link skipping the paid nodes.
    continues(root, root_output, rest_link, wiring),
    new == with_tranche(old, tranche, shares, value),
    // Paying juniors only lowers junior's share of the total, so
    // checking the final state covers every payout.
    !notice_applies || junior_floor_holds(params, new),
    mints(tx, wiring.own) == burns(tranche, in_order, burned),
  }
}

/// Follow links from `link` through `nodes`, which must be exactly the
/// next `length(nodes)` nodes of the list. Each link must hold the
/// exact position of the node it reaches. Returns their entries in
/// list order, with keys, and the link after the last one.
fn walk(
  link: QueueLink,
  nodes: List<QueueElement>,
) -> (List<(ByteArray, QueueEntry)>, QueueLink) {
  when nodes is {
    [] -> ([], link)
    _ -> {
      expect ([QueueNode { key, entry, next }], rest) = list.partition(
        nodes,
        fn(node) {
          when node is {
            QueueNode { key: k, .. } -> k == link.key
            _ -> False
          }
        },
      )
      // Holds by construction (Admit writes exact positions); checked
      // so a broken link can never pay the wrong node.
      expect position(key, entry) == link
      expect next != queue_unlinked
      let (later, end) = walk(next, rest)
      ([(key, entry), ..later], end)
    }
  }
}

/// True when a reference input shows the senior root with no nodes.
fn senior_queue_is_empty(tx: Transaction, wiring: Wiring) -> Bool {
  expect Some(input) = list.find(
    tx.reference_inputs,
    fn(input) {
      assets.quantity_of(
        input.output.value,
        wiring.own,
        queue_root_name(Senior),
      ) == 1
    },
  )
  when element_from_input(input, wiring) is {
    QueueRoot { tranche: Senior, next, .. } -> next == queue_end
    _ -> False
  }
}

/// Check each entry's payout, age and junior notice period, updating
/// the tranche's shares and value after each one. Returns the final
/// shares, value and total shares burned.
fn pay_in_order(
  params: VaultParams,
  tranche: Tranche,
  entries: List<(ByteArray, QueueEntry)>,
  payouts: List<Output>,
  shares: Int,
  value: Int,
  burned: Int,
  notice_applies: Bool,
  lower: Int,
) -> (Int, Int, Int) {
  when entries is {
    [] -> (shares, value, burned)
    [(_, entry), ..rest] -> {
      expect [payout, ..later] = payouts
      let amount = payout_for(entry.shares, shares, value)
      let owed = assets.from_lovelace(entry.min_utxo)
        |> assets.add(params.asset.policy_id, params.asset.asset_name, amount)
      expect and {
          entry.tranche == tranche,
          payout.address == entry.owner,
          // At least the owed lovelace (the settler may add some, so a
          // min-UTxO rise cannot make the head unpayable) and exactly
          // the owed tokens.
          assets.lovelace_of(payout.value) >= assets.lovelace_of(owed),
          assets.without_lovelace(payout.value) == assets.without_lovelace(owed),
          payout.datum == NoDatum,
          payout.reference_script == None,
          lower >= entry.inserted_at + params.admit_delay,
          !notice_applies || lower >= entry.inserted_at + params.junior_notice,
        }
      pay_in_order(
        params,
        tranche,
        rest,
        later,
        shares - entry.shares,
        value - amount,
        burned + entry.shares,
        notice_applies,
        lower,
      )
    }
  }
}

/// The value paid for redeeming `redeemed` of a tranche's `shares`
/// holding `value`: `floor(redeemed * value / shares)`.
pub fn payout_for(redeemed: Int, shares: Int, value: Int) -> Int {
  redeemed * value / shares
}

/// The exact burn of a Settle: the paid shares and each node's token,
/// in ledger (ascending name) order.
fn burns(
  tranche: Tranche,
  entries: List<(ByteArray, QueueEntry)>,
  burned: Int,
) -> Pairs<ByteArray, Int> {
  let nodes = list.map(
    entries,
    fn(pair) { Pair(queue_node_name(pair.1st), -1) },
  )
  dict.from_pairs([Pair(share_token_name(tranche), -burned), ..nodes])
    |> dict.to_pairs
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
    fn(Pair(_, position), sum) { sum + position.principal },
  )
  state.senior_value + state.junior_value - deployed
}

/// The exact value of a state UTxO: the sponsor's lovelace, the
/// reserve, the state NFT and each position's receipts.
pub fn state_value(
  params: VaultParams,
  wiring: Wiring,
  state: VaultState,
) -> Assets {
  let base = assets.from_lovelace(state.min_utxo)
    |> assets.add(
        params.asset.policy_id,
        params.asset.asset_name,
        reserve(state),
      )
    |> assets.add(wiring.state_policy, state_token_name, 1)
  list.foldl(
    state.deployed,
    base,
    fn(Pair(adapter, position), value) {
      expect Some(entry) = list.find(
        params.adapters,
        fn(e) { e.adapter_hash == adapter },
      )
      assets.add(
        value,
        entry.receipt.policy_id,
        entry.receipt.asset_name,
        position.receipts,
      )
    },
  )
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

/// Both bounds of a validity range, if finite.
fn finite_bounds(range: Interval) -> Option<(Int, Int)> {
  when (range.lower_bound.bound_type, range.upper_bound.bound_type) is {
    (Finite(lower), Finite(upper)) -> Some((lower, upper))
    _ -> None
  }
}

/// The exact value of a queue UTxO.
fn element_value(wiring: Wiring, element: QueueElement) -> Assets {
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

/// A new queue output's element, after checking its address, value and
/// script exactly.
fn element_from_output(output: Output, wiring: Wiring) -> QueueElement {
  expect InlineDatum(data) = output.datum
  expect element: QueueElement = data
  expect and {
      output.address == vault_address(wiring),
      output.reference_script == None,
      output.value == element_value(wiring, element),
    }
  element
}

/// A queue input's element. It holds its own root or node token, which
/// only Create and Request mint, into outputs checked by
/// `element_from_output`, and every continuation (`continues`) keeps the
/// datum but the link and a raised `min_utxo`. So the datum is
/// authentic.
fn element_from_input(input: Input, wiring: Wiring) -> QueueElement {
  expect InlineDatum(data) = input.output.datum
  expect element: QueueElement = data
  let token = when element is {
    QueueRoot { tranche, .. } -> queue_root_name(tranche)
    QueueNode { key, .. } -> queue_node_name(key)
  }
  expect assets.quantity_of(input.output.value, wiring.own, token) == 1
  element
}

fn is_root(element: QueueElement) -> Bool {
  when element is {
    QueueRoot { .. } -> True
    QueueNode { .. } -> False
  }
}

fn tranche_of(element: QueueElement) -> Tranche {
  when element is {
    QueueRoot { tranche, .. } -> tranche
    QueueNode { entry, .. } -> entry.tranche
  }
}

fn link_of(element: QueueElement) -> QueueLink {
  when element is {
    QueueRoot { next, .. } -> next
    QueueNode { next, .. } -> next
  }
}

fn with_link(element: QueueElement, link: QueueLink) -> QueueElement {
  when element is {
    QueueRoot { tranche, min_utxo, .. } ->
      QueueRoot { tranche, min_utxo, next: link }
    QueueNode { key, entry, .. } -> QueueNode { key, entry, next: link }
  }
}

/// A node's position. The root has none: it sorts before every node.
fn position_of(element: QueueElement) -> QueueLink {
  expect QueueNode { key, entry, .. } = element
  position(key, entry)
}

fn min_utxo_of(element: QueueElement) -> Int {
  when element is {
    QueueRoot { min_utxo, .. } -> min_utxo
    QueueNode { entry, .. } -> entry.min_utxo
  }
}

fn with_min_utxo(element: QueueElement, min_utxo: Int) -> QueueElement {
  when element is {
    QueueRoot { tranche, next, .. } -> QueueRoot { tranche, min_utxo, next }
    QueueNode { key, entry, next } ->
      QueueNode { key, entry: QueueEntry { ..entry, min_utxo }, next }
  }
}

/// True when `output` continues queue element `old` with link `link`:
/// at the vault address, the datum unchanged except the link and
/// `min_utxo`, which may only rise (a lovelace top-up, spec *Queue UTxO
/// top-up*). `element_from_output` checks the value is exact for the
/// new datum, so the top-up is lovelace only and stays the element's.
fn continues(
  old: QueueElement,
  output: Output,
  link: QueueLink,
  wiring: Wiring,
) -> Bool {
  let new = element_from_output(output, wiring)
  let min_utxo = min_utxo_of(new)
  and {
    min_utxo >= min_utxo_of(old),
    new == with_link(with_min_utxo(old, min_utxo), link),
  }
}

fn book_is_sane(state: VaultState) -> Bool {
  and {
    state.senior_shares >= 0,
    state.junior_shares >= state.sponsor_locked,
    state.sponsor_locked >= 0,
    state.senior_value >= 0,
    state.junior_value >= 0,
    state.min_utxo >= 0,
    list.all(
      state.deployed,
      fn(Pair(_, p)) { p.principal > 0 && p.receipts > 0 },
    ),
    reserve(state) >= 0,
  }
}
