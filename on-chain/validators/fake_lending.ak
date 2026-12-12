//// TEST ONLY. A fake lending protocol and its adapter, for devnet and
//// testnet. Never allow-list them on mainnet: the admin can mint
//// receipts and set the pool's books at will. See `spec/vault.md`,
//// *Adapters*, *Test protocol*.
////
//// The pool is one UTxO holding the pool NFT and its liquid lovelace.
//// Receipts are fungible tokens under the same policy. A receipt's
//// value is `claim / receipts`: `claim` counts lent-out funds too, so
//// the admin can force
//// - a liquidity shortage: take lovelace, keep `claim`;
//// - a loss: lower `claim`;
//// - a gain: raise `claim` (and add lovelace to pay it).

use aiken/collection/dict
use aiken/collection/list
use aiken/crypto.{ScriptHash, VerificationKeyHash}
use cardano/address.{Credential, Script}
use cardano/assets.{PolicyId}
use cardano/certificate.{Certificate}
use cardano/transaction.{
  InlineDatum, Input, Output, OutputReference, Transaction,
}
use contracts_library/withdraw_zero
use weir/types.{AdapterCall, Redeem, Supply}

pub const pool_token_name = "pool"

pub const receipt_token_name = "receipt"

pub type PoolState {
  /// Receipts outstanding.
  receipts: Int,
  /// Lovelace owed to receipt holders, liquid or lent out.
  claim: Int,
  /// Lovelace in the pool UTxO that is not liquidity.
  min_utxo: Int,
}

pub type PoolAction {
  /// Add lovelace, mint receipts at the pool's rate.
  PoolSupply
  /// Burn receipts, take their value in lovelace.
  PoolRedeem
  /// Admin: set `claim` and the pool's lovelace.
  PoolAdjust
}

/// Receipts minted for supplying `amount`.
pub fn receipts_for(pool: PoolState, amount: Int) -> Int {
  if pool.receipts == 0 {
    amount
  } else {
    amount * pool.receipts / pool.claim
  }
}

/// Lovelace paid for redeeming `receipts`.
pub fn value_of(pool: PoolState, receipts: Int) -> Int {
  receipts * pool.claim / pool.receipts
}

validator fake_lending(admin: VerificationKeyHash) {
  spend(
    datum: Option<PoolState>,
    action: PoolAction,
    own_ref: OutputReference,
    tx: Transaction,
  ) {
    expect Some(old) = datum
    expect Some(input) = list.find(
      tx.inputs,
      fn(i) { i.output_reference == own_ref },
    )
    expect Script(own) = input.output.address.payment_credential
    expect assets.quantity_of(input.output.value, own, pool_token_name) == 1
    expect [output] = list.filter(
      tx.outputs,
      fn(o) { assets.quantity_of(o.value, own, pool_token_name) == 1 },
    )
    expect InlineDatum(data) = output.datum
    expect new: PoolState = data
    let before = assets.lovelace_of(input.output.value)
    let after = assets.lovelace_of(output.value)
    let minted = assets.tokens(tx.mint, own) |> dict.to_pairs
    let shape = and {
      output.address == input.output.address,
      assets.without_lovelace(output.value) == assets.from_asset(
        own,
        pool_token_name,
        1,
      ),
      new.min_utxo == old.min_utxo,
    }
    when action is {
      PoolSupply -> {
        let amount = after - before
        let m = receipts_for(old, amount)
        and {
          shape,
          amount > 0,
          minted == [Pair(receipt_token_name, m)],
          new == PoolState {
            ..old,
            receipts: old.receipts + m,
            claim: old.claim + amount,
          },
        }
      }
      PoolRedeem -> {
        expect [Pair(name, burned)] = minted
        let m = -burned
        let y = value_of(old, m)
        and {
          shape,
          name == receipt_token_name,
          m > 0,
          after == before - y,
          after >= old.min_utxo,
          new == PoolState {
            ..old,
            receipts: old.receipts - m,
            claim: old.claim - y,
          },
        }
      }
      PoolAdjust -> and {
          shape,
          list.has(tx.extra_signatories, admin),
          minted == [],
          new.receipts == old.receipts,
          new.claim >= 0,
        }
    }
  }

  /// The pool NFT and admin mints need the admin; receipts otherwise
  /// need the pool spent (its spend handler checks the amounts).
  mint(_redeemer: Data, policy_id: PolicyId, tx: Transaction) {
    or {
      list.has(tx.extra_signatories, admin),
      list.any(
        tx.inputs,
        fn(i) {
          assets.quantity_of(i.output.value, policy_id, pool_token_name) == 1
        },
      ),
    }
  }

  else(_) {
    fail
  }
}

/// The adapter for `fake_lending`: checks the vault's conversion is
/// fair at the pool's rate before the transaction. The pool's own
/// validator checks what it mints and pays; this stops a transaction
/// builder from taking part of the vault's receipts or lovelace.
validator fake_adapter(pool: ScriptHash) {
  withdraw(call: AdapterCall, _account: Credential, tx: Transaction) {
    expect Some(input) = list.find(
      tx.inputs,
      fn(i: Input) {
        assets.quantity_of(i.output.value, pool, pool_token_name) == 1
      },
    )
    expect InlineDatum(data) = input.output.datum
    expect state: PoolState = data
    when call.action is {
      Supply { amount, receipts } -> receipts >= receipts_for(state, amount)
      Redeem { receipts, amount } -> amount >= value_of(state, receipts)
    }
  }

  publish(_redeemer: Data, certificate: Certificate, _tx: Transaction) {
    withdraw_zero.accept_registration(certificate)
  }

  else(_) {
    fail
  }
}

// ## Tests

test rate_follows_claim() {
  let pool = PoolState { receipts: 100, claim: 200, min_utxo: 2 }
  and {
    receipts_for(pool, 50) == 25,
    value_of(pool, 25) == 50,
    receipts_for(PoolState { ..pool, receipts: 0, claim: 0 }, 7) == 7,
  }
}

fn pool_tx(pool: PoolState) -> Transaction {
  let own = #"0101"
  Transaction {
    ..transaction.placeholder,
    inputs: [
      Input {
        output_reference: OutputReference {
          transaction_id: #"",
          output_index: 0,
        },
        output: Output {
          address: address.from_script(own),
          value: assets.from_lovelace(1_000)
            |> assets.add(own, pool_token_name, 1),
          datum: InlineDatum(pool),
          reference_script: None,
        },
      },
    ],
  }
}

test adapter_accepts_fair_redeem() {
  let pool = PoolState { receipts: 100, claim: 200, min_utxo: 2 }
  let call = AdapterCall {
    vault: #"aa",
    action: Redeem { receipts: 10, amount: 20 },
  }
  fake_adapter.withdraw(#"0101", call, Script(#"00"), pool_tx(pool))
}

test adapter_rejects_short_redeem() fail {
  let pool = PoolState { receipts: 100, claim: 200, min_utxo: 2 }
  let call = AdapterCall {
    vault: #"aa",
    action: Redeem { receipts: 10, amount: 19 },
  }
  fake_adapter.withdraw(#"0101", call, Script(#"00"), pool_tx(pool))
}

test adapter_rejects_short_supply() fail {
  let pool = PoolState { receipts: 100, claim: 200, min_utxo: 2 }
  let call = AdapterCall {
    vault: #"aa",
    action: Supply { amount: 20, receipts: 9 },
  }
  fake_adapter.withdraw(#"0101", call, Script(#"00"), pool_tx(pool))
}
