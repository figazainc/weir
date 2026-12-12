//// Pro-rata yield split with a junior bonus. See `spec/vault.md`,
//// *Yield*.
////
//// A withdraw-0 script the vault names by hash (`yield_script`). When
//// a transition books yield (Harvest; Recall gains later), `vault_logic`
//// checks the totals and that this script runs; this script checks only
//// how the booked amount is split. It reads the amount from the state
//// input and output, never from its redeemer.
////
//// Split of booked yield `y`:
//// - weights are the tranches' values before booking; a tranche with
////   no shares weighs 0; if both weights are 0, the share counts are
////   the weights;
//// - senior's pro-rata part is `floor(y * w_senior / (w_senior + w_junior))`;
//// - `junior_bonus_bps` of that part moves to junior, if junior has
////   shares;
//// - junior gets the rest, so the split always adds up to `y`.
////
//// Variants (e.g. a senior target rate) are new scripts and new vault
//// instances, never upgrades.

use aiken/collection/list
use cardano/address.{Credential}
use cardano/assets.{PolicyId}
use cardano/certificate.{Certificate}
use cardano/transaction.{InlineDatum, Input, Output, Transaction}
use contracts_library/withdraw_zero
use weir/types.{VaultState, bps_denominator, is_bps, state_token_name}

validator pro_rata_yield(state_policy: PolicyId, junior_bonus_bps: Int) {
  withdraw(_redeemer: Data, _account: Credential, tx: Transaction) {
    expect [old] = list.filter_map(
      tx.inputs,
      fn(i) { state_of(i.output, state_policy) },
    )
    expect [new] = list.filter_map(
      tx.outputs,
      fn(o) { state_of(o, state_policy) },
    )
    let senior_gain = new.senior_value - old.senior_value
    let junior_gain = new.junior_value - old.junior_value
    and {
      is_bps(junior_bonus_bps),
      senior_gain == senior_share(
        old,
        senior_gain + junior_gain,
        junior_bonus_bps,
      ),
    }
  }

  publish(_redeemer: Data, certificate: Certificate, _tx: Transaction) {
    withdraw_zero.accept_registration(certificate)
  }

  else(_) {
    fail
  }
}

/// The senior part of booked yield `y`; junior gets `y` minus this.
pub fn senior_share(old: VaultState, y: Int, junior_bonus_bps: Int) -> Int {
  let weigh = fn(shares, value) {
    if shares == 0 {
      0
    } else {
      value
    }
  }
  let (w_senior, w_junior) = {
    let by_value = (
      weigh(old.senior_shares, old.senior_value),
      weigh(old.junior_shares, old.junior_value),
    )
    if by_value.1st + by_value.2nd == 0 {
      (old.senior_shares, old.junior_shares)
    } else {
      by_value
    }
  }
  let pro_rata = y * w_senior / ( w_senior + w_junior )
  let bonus = if old.junior_shares == 0 {
    0
  } else {
    pro_rata * junior_bonus_bps / bps_denominator
  }
  pro_rata - bonus
}

fn state_of(output: Output, state_policy: PolicyId) -> Option<VaultState> {
  if assets.quantity_of(output.value, state_policy, state_token_name) == 1 {
    expect InlineDatum(data) = output.datum
    expect state: VaultState = data
    Some(state)
  } else {
    None
  }
}

// ## Tests

fn book(
  senior_shares: Int,
  senior_value: Int,
  junior_shares: Int,
  junior_value: Int,
) -> VaultState {
  VaultState {
    senior_shares,
    junior_shares,
    senior_value,
    junior_value,
    deployed: [],
    sponsor: address.from_verification_key(#"ee"),
    sponsor_locked: 0,
    min_utxo: 2_000_000,
    stake_deposit: 2_000_000,
    wound_down: False,
  }
}

test pro_rata_by_value() {
  // 800 : 200 split of 1_000, no bonus.
  senior_share(book(800, 800, 200, 200), 1_000, 0) == 800
}

test bonus_moves_senior_yield_to_junior() {
  // 20% of senior's 800 moves to junior.
  senior_share(book(800, 800, 200, 200), 1_000, 2_000) == 640
}

test rounding_goes_to_junior() {
  // 1_000 * 1 / 3 = 333.33: senior 333, junior 667.
  senior_share(book(1, 1, 2, 2), 1_000, 0) == 333
}

test tranche_without_shares_gets_nothing() {
  and {
    senior_share(book(0, 0, 200, 200), 1_000, 2_000) == 0,
    // Junior has no shares: all to senior, and no bonus.
    senior_share(book(800, 800, 0, 0), 1_000, 2_000) == 1_000,
  }
}

test tranche_with_shares_but_no_value_gets_nothing() {
  senior_share(book(800, 800, 200, 0), 1_000, 0) == 1_000
}

test no_value_anywhere_splits_by_shares() {
  senior_share(book(300, 0, 100, 0), 1_000, 0) == 750
}
