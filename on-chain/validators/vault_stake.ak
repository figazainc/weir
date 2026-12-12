//// Stake credential of the vault address. See `spec/vault.md`,
//// *Staking*.
////
//// - publish: registration, delegation to the configured pool, and
////   vote delegation to Always Abstain only. Deregistration only when
////   the state NFT is burned (Close).
//// - withdraw: only when the vault's state NFT is spent, so
////   `vault_logic` runs and decides where the rewards go (Harvest,
////   Close).
////
//// The pool is the Settings value when the vault has Settings, else
//// the `stake_pool` parameter.

use aiken/collection/list
use cardano/address.{Credential, Script, VerificationKey, from_script}
use cardano/assets.{PolicyId}
use cardano/certificate.{
  AlwaysAbstain, AlwaysNoConfidence, Certificate, Delegate,
  DelegateBlockProduction, DelegateBoth, DelegateCredential, DelegateVote,
  RegisterAndDelegateCredential, RegisterCredential, StakePoolId,
  UnregisterCredential,
}
use cardano/transaction.{
  InlineDatum, Input, NoDatum, Output, OutputReference, Transaction, placeholder,
}
use contracts_library/settings/types.{SettingsDatum} as library_types
use weir/settings
use weir/types.{SettingsNft, StoredSettings, VaultSettings, state_token_name}

validator vault_stake(
  state_policy: PolicyId,
  settings_nft: Option<SettingsNft>,
  stake_pool: StakePoolId,
) {
  publish(_redeemer: Data, certificate: Certificate, tx: Transaction) {
    let pool = fn() {
      when settings_nft is {
        None -> stake_pool
        Some(nft) -> settings.read(tx, nft).stake_pool
      }
    }
    when certificate is {
      RegisterCredential { .. } -> True
      DelegateCredential { delegate, .. } -> delegate_ok(delegate, pool())
      RegisterAndDelegateCredential { delegate, .. } ->
        delegate_ok(delegate, pool())
      UnregisterCredential { .. } ->
        assets.quantity_of(tx.mint, state_policy, state_token_name) == -1
      _ -> False
    }
  }

  withdraw(_redeemer: Data, _account: Credential, tx: Transaction) {
    list.any(
      tx.inputs,
      fn(input) {
        assets.quantity_of(input.output.value, state_policy, state_token_name) == 1
      },
    )
  }

  else(_) {
    fail
  }
}

/// Block production only to `pool`; votes only to Always Abstain.
fn delegate_ok(delegate: Delegate, pool: StakePoolId) -> Bool {
  when delegate is {
    DelegateBlockProduction { stake_pool } -> stake_pool == pool
    DelegateVote { delegate_representative } ->
      delegate_representative == AlwaysAbstain
    DelegateBoth { stake_pool, delegate_representative } ->
      stake_pool == pool && delegate_representative == AlwaysAbstain
  }
}

// ## Tests

const test_policy = #"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"

const test_pool = #"33333333333333333333333333333333333333333333333333333333"

const other_pool = #"44444444444444444444444444444444444444444444444444444444"

const own = Script(#"cccccccccccccccccccccccccccccccccccccccccccccccccccccccc")

fn publish(certificate: Certificate, tx: Transaction) -> Bool {
  vault_stake.publish(test_policy, None, test_pool, Void, certificate, tx)
}

test accepts_registration() {
  publish(RegisterCredential { credential: own, deposit: Never }, placeholder)
}

test accepts_register_and_delegate_both() {
  publish(
    RegisterAndDelegateCredential {
      credential: own,
      delegate: DelegateBoth {
        stake_pool: test_pool,
        delegate_representative: AlwaysAbstain,
      },
      deposit: 2_000_000,
    },
    placeholder,
  )
}

test rejects_other_pool() fail {
  expect
    publish(
      DelegateCredential {
        credential: own,
        delegate: DelegateBlockProduction { stake_pool: other_pool },
      },
      placeholder,
    )
}

test rejects_other_drep() fail {
  expect
    publish(
      DelegateCredential {
        credential: own,
        delegate: DelegateVote { delegate_representative: AlwaysNoConfidence },
      },
      placeholder,
    )
}

test rejects_deregistration_without_burn() fail {
  expect
    publish(
      UnregisterCredential { credential: own, refund: Never },
      placeholder,
    )
}

test accepts_deregistration_at_close() {
  publish(
    UnregisterCredential { credential: own, refund: Never },
    Transaction {
      ..placeholder,
      mint: assets.from_asset(test_policy, state_token_name, -1),
    },
  )
}

test rejects_withdrawal_without_state() fail {
  expect
    vault_stake.withdraw(test_policy, None, test_pool, Void, own, placeholder)
}

// ### With Settings: the pool comes from Settings, not the parameter.

const settings_pool =
  #"55555555555555555555555555555555555555555555555555555555"

const test_nft =
  SettingsNft {
    policy_id: #"11111111111111111111111111111111111111111111111111111111",
    asset_name: "settings",
  }

fn with_settings() -> Transaction {
  let stored: Data = StoredSettings {
    vault: VaultSettings {
      deposits_paused: False,
      adapters: [],
      wind_down: False,
      stake_pool: settings_pool,
      operator: VerificationKey(#"44"),
    },
  }
  let input = Input {
    output_reference: OutputReference {
      transaction_id: #"0000000000000000000000000000000000000000000000000000000000000000",
      output_index: 9,
    },
    output: Output {
      address: from_script(test_nft.policy_id),
      value: assets.from_lovelace(2_000_000)
        |> assets.add(test_nft.policy_id, test_nft.asset_name, 1),
      datum: InlineDatum(
        SettingsDatum { current: stored, next: None, next_apply: None },
      ),
      reference_script: None,
    },
  }
  Transaction { ..placeholder, reference_inputs: [input] }
}

fn delegate_to(pool: StakePoolId) -> Certificate {
  DelegateCredential {
    credential: own,
    delegate: DelegateBlockProduction { stake_pool: pool },
  }
}

test settings_pool_accepted() {
  vault_stake.publish(
    test_policy,
    Some(test_nft),
    test_pool,
    Void,
    delegate_to(settings_pool),
    with_settings(),
  )
}

test parameter_pool_rejected_when_settings_differ() fail {
  expect
    vault_stake.publish(
      test_policy,
      Some(test_nft),
      test_pool,
      Void,
      delegate_to(test_pool),
      with_settings(),
    )
}

test settings_delegation_needs_settings_input() fail {
  expect
    vault_stake.publish(
      test_policy,
      Some(test_nft),
      test_pool,
      Void,
      delegate_to(settings_pool),
      placeholder,
    )
}

test withdrawal_with_state_spent() {
  let state_input = Input {
    output_reference: OutputReference {
      transaction_id: #"0000000000000000000000000000000000000000000000000000000000000001",
      output_index: 0,
    },
    output: Output {
      address: from_script(#"cc"),
      value: assets.from_lovelace(2_000_000)
        |> assets.add(test_policy, state_token_name, 1),
      datum: NoDatum,
      reference_script: None,
    },
  }
  vault_stake.withdraw(
    test_policy,
    None,
    test_pool,
    Void,
    own,
    Transaction { ..placeholder, inputs: [state_input] },
  )
}
