//// The vault: one script with four handlers, so its spend address, its
//// share and queue-node policy, and its withdraw-0 logic share one hash.
//// See `spec/vault.md`, *Validators*.
////
//// - spend and mint only require the withdraw handler to run;
//// - withdraw checks the guards every action shares and that the
////   action's logic script (`validators/logic.ak`) runs with this
////   vault's hash, once per transaction (contracts-library
////   `withdraw_zero`, aiken-design-patterns *Stake Validator*);
//// - publish only accepts registering the withdraw-0 credential.

use aiken/crypto.{ScriptHash}
use cardano/address.{Credential, Script}
use cardano/assets.{PolicyId}
use cardano/certificate.{Certificate}
use cardano/transaction.{OutputReference, Transaction}
use contracts_library/withdraw_zero
use weir/types.{VaultAction}
use weir/vault_logic.{LogicScripts, Wiring, logic_runs}

validator vault(
  state_policy: PolicyId,
  stake_script: ScriptHash,
  logic: LogicScripts,
) {
  spend(
    _datum: Option<Data>,
    _redeemer: Data,
    own_ref: OutputReference,
    tx: Transaction,
  ) {
    expect Some(input) = transaction.find_input(tx.inputs, own_ref)
    expect Script(own) = input.output.address.payment_credential
    logic_runs(tx, own)
  }

  mint(_redeemer: Data, own: PolicyId, tx: Transaction) {
    logic_runs(tx, own)
  }

  withdraw(action: VaultAction, account: Credential, tx: Transaction) {
    expect Script(own) = account
    vault_logic.delegates(
      Wiring { own, state_policy, stake_script },
      logic,
      action,
      tx,
    )
  }

  publish(_redeemer: Data, certificate: Certificate, _tx: Transaction) {
    withdraw_zero.accept_registration(certificate)
  }

  else(_) {
    fail
  }
}

// ## Tests

const test_own = #"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"

fn test_logic() -> LogicScripts {
  LogicScripts { queue: #"e1", orders: #"e2", lifecycle: #"e3", capital: #"e4" }
}

fn spend_tx(withdrawals: Pairs<Credential, Int>) -> Transaction {
  Transaction {
    ..transaction.placeholder,
    inputs: [
      transaction.Input {
        output_reference: test_ref,
        output: transaction.Output {
          address: address.from_script(test_own),
          value: assets.from_lovelace(2_000_000),
          datum: transaction.NoDatum,
          reference_script: None,
        },
      },
    ],
    withdrawals,
  }
}

const test_ref =
  OutputReference {
    transaction_id: #"0404040404040404040404040404040404040404040404040404040404040404",
    output_index: 0,
  }

test spend_requires_logic() {
  vault.spend(
    #"bb",
    #"cc",
    test_logic(),
    None,
    Void,
    test_ref,
    spend_tx([Pair(Script(test_own), 0)]),
  )
}

test spend_rejects_without_logic() fail {
  vault.spend(#"bb", #"cc", test_logic(), None, Void, test_ref, spend_tx([]))
}

test spend_rejects_other_logic() fail {
  vault.spend(
    #"bb",
    #"cc",
    test_logic(),
    None,
    Void,
    test_ref,
    spend_tx([Pair(Script(#"dd"), 0)]),
  )
}

test mint_rejects_without_logic() fail {
  vault.mint(#"bb", #"cc", test_logic(), Void, test_own, spend_tx([]))
}

test publish_accepts_only_registration() {
  let register = certificate.RegisterCredential {
    credential: Script(test_own),
    deposit: Never,
  }
  let deregister = certificate.UnregisterCredential {
    credential: Script(test_own),
    refund: Never,
  }
  and {
    vault.publish(
      #"bb",
      #"cc",
      test_logic(),
      Void,
      register,
      transaction.placeholder,
    ),
    !vault.publish(
      #"bb",
      #"cc",
      test_logic(),
      Void,
      deregister,
      transaction.placeholder,
    ),
  }
}

fn withdraw_tx(call: Data) -> Transaction {
  Transaction {
    ..transaction.placeholder,
    withdrawals: [Pair(Script(test_own), 0), Pair(Script(#"e1"), 0)],
    redeemers: [Pair(transaction.Withdraw(Script(#"e1")), call)],
  }
}

fn admit_call(vault_hash: ByteArray) -> Data {
  let call: Data = types.LogicCall {
    vault: vault_hash,
    action: types.Admit(types.Senior),
  }
  call
}

/// Admit's logic is the queue script (`e1`); the lifecycle script
/// (`e3`) running instead does not count.
test withdraw_rejects_another_group_logic() fail {
  vault.withdraw(
    #"bb",
    #"cc",
    LogicScripts {
      queue: #"e3",
      orders: #"e2",
      lifecycle: #"e1",
      capital: #"e4",
    },
    types.Admit(types.Senior),
    Script(test_own),
    withdraw_tx(admit_call(test_own)),
  )
}

test withdraw_requires_the_action_logic() {
  vault.withdraw(
    #"bb",
    #"cc",
    test_logic(),
    types.Admit(types.Senior),
    Script(test_own),
    withdraw_tx(admit_call(test_own)),
  )
}

test withdraw_rejects_logic_for_another_vault() fail {
  vault.withdraw(
    #"bb",
    #"cc",
    test_logic(),
    types.Admit(types.Senior),
    Script(test_own),
    withdraw_tx(admit_call(#"ab")),
  )
}

test withdraw_rejects_logic_for_another_action() fail {
  let call: Data = types.LogicCall {
    vault: test_own,
    action: types.Admit(types.Junior),
  }
  vault.withdraw(
    #"bb",
    #"cc",
    test_logic(),
    types.Admit(types.Senior),
    Script(test_own),
    withdraw_tx(call),
  )
}
