//// Pro-rata yield split with a junior bonus. See `spec/vault.md`,
//// *Yield split*.
////
//// A withdraw-0 script the vault names by hash (`yield_script`). When a
//// transition books yield (Harvest, a gainful Recall), the vault logic
//// requires this script to run with a `YieldSplit` redeemer holding
//// the book before booking, the amount and senior's part, and checks
//// those match its own state change. This script checks only the
//// split. It reads nothing else, so payouts in the same transaction do
//// not affect it.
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

use cardano/address.{Credential, Script}
use cardano/certificate.{Certificate}
use cardano/transaction.{Transaction, placeholder}
use contracts_library/withdraw_zero
use weir/types.{YieldSplit, bps_denominator, is_bps}

validator pro_rata_yield(junior_bonus_bps: Int) {
  withdraw(split: YieldSplit, _account: Credential, _tx: Transaction) {
    and {
      is_bps(junior_bonus_bps),
      split.senior_part == senior_share(split, junior_bonus_bps),
    }
  }

  publish(_redeemer: Data, certificate: Certificate, _tx: Transaction) {
    withdraw_zero.accept_registration(certificate)
  }

  else(_) {
    fail
  }
}

/// The senior part of `split.amount`; junior gets the rest.
pub fn senior_share(split: YieldSplit, junior_bonus_bps: Int) -> Int {
  let weigh = fn(shares, value) {
    if shares == 0 {
      0
    } else {
      value
    }
  }
  let (w_senior, w_junior) = {
    let by_value = (
      weigh(split.senior_shares, split.senior_value),
      weigh(split.junior_shares, split.junior_value),
    )
    if by_value.1st + by_value.2nd == 0 {
      (split.senior_shares, split.junior_shares)
    } else {
      by_value
    }
  }
  let pro_rata = split.amount * w_senior / ( w_senior + w_junior )
  let bonus = if split.junior_shares == 0 {
    0
  } else {
    pro_rata * junior_bonus_bps / bps_denominator
  }
  pro_rata - bonus
}

// ## Tests

/// `senior_share` of `y` for a book.
fn split_of(
  senior_shares: Int,
  senior_value: Int,
  junior_shares: Int,
  junior_value: Int,
  y: Int,
  bonus: Int,
) -> Int {
  senior_share(
    YieldSplit {
      senior_shares,
      senior_value,
      junior_shares,
      junior_value,
      amount: y,
      senior_part: 0,
    },
    bonus,
  )
}

test pro_rata_by_value() {
  // 800 : 200 split of 1_000, no bonus.
  split_of(800, 800, 200, 200, 1_000, 0) == 800
}

test bonus_moves_senior_yield_to_junior() {
  // 20% of senior's 800 moves to junior.
  split_of(800, 800, 200, 200, 1_000, 2_000) == 640
}

test rounding_goes_to_junior() {
  // 1_000 * 1 / 3 = 333.33: senior 333, junior 667.
  split_of(1, 1, 2, 2, 1_000, 0) == 333
}

test tranche_without_shares_gets_nothing() {
  and {
    split_of(0, 0, 200, 200, 1_000, 2_000) == 0,
    // Junior has no shares: all to senior, and no bonus.
    split_of(800, 800, 0, 0, 1_000, 2_000) == 1_000,
  }
}

test tranche_with_shares_but_no_value_gets_nothing() {
  split_of(800, 800, 200, 0, 1_000, 0) == 1_000
}

test no_value_anywhere_splits_by_shares() {
  split_of(300, 0, 100, 0, 1_000, 0) == 750
}

test withdraw_checks_the_split() {
  pro_rata_yield.withdraw(
    2_000,
    YieldSplit {
      senior_shares: 800,
      senior_value: 800,
      junior_shares: 200,
      junior_value: 200,
      amount: 1_000,
      senior_part: 640,
    },
    Script(#"00"),
    placeholder,
  )
}

test withdraw_rejects_a_wrong_split() fail {
  pro_rata_yield.withdraw(
    2_000,
    YieldSplit {
      senior_shares: 800,
      senior_value: 800,
      junior_shares: 200,
      junior_value: 200,
      amount: 1_000,
      senior_part: 800,
    },
    Script(#"00"),
    placeholder,
  )
}
