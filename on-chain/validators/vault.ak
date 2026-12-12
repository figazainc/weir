//// The vault: one script with four handlers, so its spend address, its
//// share and queue-node policy, and its withdraw-0 logic share one hash.
//// See `spec/vault.md`, *Validators*.
////
//// - spend and mint only require the withdraw handler to run;
//// - withdraw (`vault_logic`) checks every transition, once per
////   transaction (contracts-library `withdraw_zero`,
////   aiken-design-patterns *Stake Validator*);
//// - publish only accepts registering the withdraw-0 credential.

use aiken/crypto.{ScriptHash}
use cardano/address.{Credential, Script, VerificationKey}
use cardano/assets.{PolicyId}
use cardano/certificate.{Certificate}
use cardano/transaction.{OutputReference, Transaction}
use contracts_library/withdraw_zero
use weir/types.{VaultAction, VaultParams}
use weir/vault_logic.{Wiring, logic_runs}

validator vault(
  params: VaultParams,
  state_policy: PolicyId,
  stake_script: ScriptHash,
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
    vault_logic.validate(
      params,
      Wiring { own, state_policy, stake_script },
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

fn test_params() -> VaultParams {
  VaultParams {
    asset: types.lovelace,
    min_junior_bps: 2_000,
    min_reserve_bps: 3_000,
    yield_script: #"ffffffffffffffffffffffffffffffffffffffffffffffffffffffff",
    adapters: [],
    settings: None,
    maturity: 1_800_000_000_000,
    junior_notice: 0,
    max_validity_width: 600_000,
    admit_delay: 300_000,
    operator: VerificationKey(
      #"44444444444444444444444444444444444444444444444444444444",
    ),
    fill_batch: 3,
  }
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
    test_params(),
    #"bb",
    #"cc",
    None,
    Void,
    test_ref,
    spend_tx([Pair(Script(test_own), 0)]),
  )
}

test spend_rejects_without_logic() fail {
  vault.spend(test_params(), #"bb", #"cc", None, Void, test_ref, spend_tx([]))
}

test spend_rejects_other_logic() fail {
  vault.spend(
    test_params(),
    #"bb",
    #"cc",
    None,
    Void,
    test_ref,
    spend_tx([Pair(Script(#"dd"), 0)]),
  )
}

test mint_rejects_without_logic() fail {
  vault.mint(test_params(), #"bb", #"cc", Void, test_own, spend_tx([]))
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
      test_params(),
      #"bb",
      #"cc",
      Void,
      register,
      transaction.placeholder,
    ),
    !vault.publish(
      test_params(),
      #"bb",
      #"cc",
      Void,
      deregister,
      transaction.placeholder,
    ),
  }
}
