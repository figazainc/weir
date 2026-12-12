//// Reads the vault's Settings instance (contracts-library, beta).
//// See `spec/vault.md`, *Settings*.
////
//// The Settings validator is not compiled here and is not in
//// `blueprint/plutus.json`: it ships precompiled in
//// `@contracts-library/meshjs`, which the off-chain component uses to
//// launch and update it.
////
//// Only deposits, deployments, wind-down and `vault_stake`
//// delegation read Settings. Exit paths
//// (request, settle, recall, harvest) must never call `read`: after a
//// Settings `Close` the reference input can no longer be supplied.

use cardano/address.{VerificationKey}
use cardano/assets
use cardano/transaction.{
  InlineDatum, Input, Output, OutputReference, Transaction, placeholder,
}
use contracts_library/settings/types.{SettingsDatum} as library_types
use contracts_library/settings/utils.{get_settings_datum}
use weir/types.{SettingsNft, StoredSettings, VaultSettings}

/// The current `VaultSettings`, from the reference input holding
/// `nft`. Fails if that input is missing or its value is malformed.
/// `nft` must come from the vault's parameters, never from a datum or
/// redeemer.
pub fn read(tx: Transaction, nft: SettingsNft) -> VaultSettings {
  let datum = get_settings_datum(tx, nft.policy_id, nft.asset_name)
  expect StoredSettings { vault }: StoredSettings = datum.current
  vault
}

// ## Tests

const test_nft =
  SettingsNft {
    policy_id: #"11111111111111111111111111111111111111111111111111111111",
    asset_name: "settings",
  }

fn test_settings(deposits_paused: Bool) -> VaultSettings {
  VaultSettings {
    deposits_paused,
    adapters: [],
    wind_down: False,
    operator: VerificationKey(#"44"),
    stake_pool: #"22222222222222222222222222222222222222222222222222222222",
  }
}

fn settings_input(nft: SettingsNft, current: Data) -> Input {
  Input {
    output_reference: OutputReference {
      transaction_id: #"0000000000000000000000000000000000000000000000000000000000000000",
      output_index: 9,
    },
    output: Output {
      address: address.from_script(nft.policy_id),
      value: assets.from_lovelace(2_000_000)
        |> assets.add(nft.policy_id, nft.asset_name, 1),
      datum: InlineDatum(
        SettingsDatum { current, next: None, next_apply: None },
      ),
      reference_script: None,
    },
  }
}

fn tx_with(input: Input) -> Transaction {
  Transaction { ..placeholder, reference_inputs: [input] }
}

test reads_current_settings() {
  let stored: Data = StoredSettings { vault: test_settings(True) }
  read(tx_with(settings_input(test_nft, stored)), test_nft) == test_settings(
    True,
  )
}

test missing_reference_input_fails() fail {
  read(placeholder, test_nft).deposits_paused
}

test other_nft_is_ignored() fail {
  let impostor = SettingsNft { ..test_nft, policy_id: #"33" }
  let stored: Data = StoredSettings { vault: test_settings(False) }
  read(tx_with(settings_input(impostor, stored)), test_nft).deposits_paused
}

test unwrapped_value_fails() fail {
  let unwrapped: Data = test_settings(False)
  read(tx_with(settings_input(test_nft, unwrapped)), test_nft).deposits_paused
}
