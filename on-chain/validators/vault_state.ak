//// One-shot policy for the vault state NFT. See `spec/vault.md`,
//// *Assets* and *Validators*.
////
//// The NFT is minted once, by spending `seed`. Its holder's payment
//// script must run in the same transaction (a withdraw-0 withdrawal of
//// that script), so minting it into a `vault` UTxO forces the vault's
//// Create checks. Sent anywhere else, no vault ever accepts it.
////
//// This policy knows no other script, which breaks the hash cycle:
//// `vault_stake` and `vault` take its policy id as a parameter.

use aiken/collection/dict
use aiken/collection/list
use aiken/collection/pairs
use cardano/address.{Script}
use cardano/assets.{PolicyId}
use cardano/transaction.{OutputReference, Transaction}
use weir/types.{state_token_name}

validator vault_state(seed: OutputReference) {
  mint(_redeemer: Data, policy_id: PolicyId, tx: Transaction) {
    expect [Pair(name, quantity)] = assets.tokens(tx.mint, policy_id)
      |> dict.to_pairs
    // Burning comes with wind-down (plan step 4).
    expect name == state_token_name && quantity == 1
    expect [holder] = list.filter(
      tx.outputs,
      fn(output) {
        assets.quantity_of(output.value, policy_id, state_token_name) > 0
      },
    )
    expect Script(holder_script) = holder.address.payment_credential
    and {
      list.any(tx.inputs, fn(input) { input.output_reference == seed }),
      pairs.has_key(tx.withdrawals, Script(holder_script)),
    }
  }

  else(_) {
    fail
  }
}

// ## Tests

const test_seed =
  OutputReference {
    transaction_id: #"0303030303030303030303030303030303030303030303030303030303030303",
    output_index: 1,
  }

const test_policy = #"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"

const holder_script =
  #"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"

fn mint_tx(quantity: Int, holder: address.Address) -> Transaction {
  Transaction {
    ..transaction.placeholder,
    inputs: [
      transaction.Input {
        output_reference: test_seed,
        output: transaction.Output {
          address: address.from_verification_key(#"01"),
          value: assets.from_lovelace(5_000_000),
          datum: transaction.NoDatum,
          reference_script: None,
        },
      },
    ],
    outputs: [
      transaction.Output {
        address: holder,
        value: assets.from_asset(test_policy, state_token_name, 1),
        datum: transaction.NoDatum,
        reference_script: None,
      },
    ],
    mint: assets.from_asset(test_policy, state_token_name, quantity),
    withdrawals: [Pair(Script(holder_script), 0)],
  }
}

test mints_once_into_a_running_script() {
  vault_state.mint(
    test_seed,
    Void,
    test_policy,
    mint_tx(1, address.from_script(holder_script)),
  )
}

test rejects_without_seed() fail {
  let tx = mint_tx(1, address.from_script(holder_script))
  vault_state.mint(
    test_seed,
    Void,
    test_policy,
    Transaction { ..tx, inputs: [] },
  )
}

test rejects_holder_script_not_running() fail {
  let tx = mint_tx(1, address.from_script(holder_script))
  vault_state.mint(
    test_seed,
    Void,
    test_policy,
    Transaction { ..tx, withdrawals: [] },
  )
}

test rejects_key_holder() fail {
  vault_state.mint(
    test_seed,
    Void,
    test_policy,
    mint_tx(1, address.from_verification_key(#"02")),
  )
}

test rejects_two() fail {
  vault_state.mint(
    test_seed,
    Void,
    test_policy,
    mint_tx(2, address.from_script(holder_script)),
  )
}

test rejects_burn_until_wind_down() fail {
  vault_state.mint(
    test_seed,
    Void,
    test_policy,
    mint_tx(-1, address.from_script(holder_script)),
  )
}
