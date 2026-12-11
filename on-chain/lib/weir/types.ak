//// Shared vault types: parameters, state, redeemers and the Settings
//// value. See `spec/vault.md`, *Parameters*, *Settings*, *Vault
//// state* and *Validators*.

use aiken/cbor
use aiken/crypto.{ScriptHash}
use cardano/address.{Address}
use cardano/assets.{AssetName, PolicyId, ada_asset_name, ada_policy_id}
use cardano/certificate.{StakePoolId}
use contracts_library/settings/typed

/// 10,000 basis points = 100%.
pub const bps_denominator = 10_000

/// The single asset a vault holds. Lovelace is `ada_policy_id` /
/// `ada_asset_name` (both empty).
pub type VaultAsset {
  policy_id: PolicyId,
  asset_name: AssetName,
}

pub const lovelace = VaultAsset(ada_policy_id, ada_asset_name)

pub fn is_lovelace(asset: VaultAsset) -> Bool {
  asset == lovelace
}

/// A Settings instance's NFT. Its policy id commits to the instance's
/// admin credentials and `apply_delay`.
pub type SettingsNft {
  policy_id: PolicyId,
  asset_name: AssetName,
}

/// Asset name of the vault state NFT (policy: `vault_state`).
pub const state_token_name: AssetName = "state"

/// Share token asset names (policy: `vault`).
pub const senior_token_name: AssetName = "senior"

pub const junior_token_name: AssetName = "junior"

/// Prefix of queue node token names (policy: `vault`). Reserved here so
/// the policy's name scheme is fixed before the queue exists.
pub const queue_node_prefix: AssetName = "node:"

/// The `vault` script's parameters, fixed at creation. Times are POSIX
/// milliseconds. The state NFT seed and the initial stake pool are
/// parameters of `vault_state` and `vault_stake` instead.
pub type VaultParams {
  asset: VaultAsset,
  /// Junior's minimum share of total tranche value.
  min_junior_bps: Int,
  /// Share of senior yield moved to junior. 0 = plain pro-rata.
  junior_bonus_bps: Int,
  /// Reserve floor as a share of total vault value.
  min_reserve_bps: Int,
  /// Yield-distribution withdraw-0 script.
  yield_script: ScriptHash,
  /// `None`: no admin and no Settings instance.
  settings: Option<SettingsNft>,
  /// After this time, anyone may latch wind-down. Mandatory.
  maturity: Int,
  /// Smallest withdrawal request, in `asset` value.
  min_request: Int,
  /// Time a junior entry waits after insertion before it can be paid.
  junior_notice: Int,
  /// Widest validity range accepted on a request transaction.
  max_validity_width: Int,
}

/// True when every parameter is in range. Checked by the Create
/// transaction; a vault with invalid parameters is never created.
pub fn params_are_valid(params: VaultParams) -> Bool {
  and {
    is_bps(params.min_junior_bps),
    is_bps(params.junior_bonus_bps),
    is_bps(params.min_reserve_bps),
    params.maturity > 0,
    params.min_request > 0,
    params.junior_notice >= 0,
    params.max_validity_width > 0,
  }
}

fn is_bps(value: Int) -> Bool {
  value >= 0 && value <= bps_denominator
}

pub type Tranche {
  Senior
  Junior
}

/// Share token asset name of `tranche`.
pub fn share_token_name(tranche: Tranche) -> AssetName {
  when tranche is {
    Senior -> senior_token_name
    Junior -> junior_token_name
  }
}

/// Inline datum of the vault state UTxO. Values are in `asset`.
///
/// The state UTxO holds exactly: the state NFT, `min_utxo` lovelace,
/// and the reserve, where
/// `reserve = senior_value + junior_value - sum(deployed)`.
/// Checking that value exactly enforces the accounting identity.
pub type VaultState {
  senior_shares: Int,
  /// Includes `sponsor_locked`.
  junior_shares: Int,
  senior_value: Int,
  junior_value: Int,
  /// Principal at each adapter. Empty until deployments exist.
  deployed: Pairs<ScriptHash, Int>,
  /// Receives the sponsor lock and `min_utxo` at the end of wind-down.
  sponsor: Address,
  /// Junior shares booked to the sponsor but not minted until release.
  sponsor_locked: Int,
  /// Lovelace owned by the sponsor; never part of the reserve.
  min_utxo: Int,
  wound_down: Bool,
}

/// Redeemer of the `vault` withdraw handler (`vault_logic`).
pub type VaultAction {
  Create
  Deposit { tranche: Tranche }
}

/// One allow-listed lending adapter.
pub type AdapterEntry {
  /// The adapter's withdraw-0 script.
  adapter_hash: ScriptHash,
  /// Policy of the NFT that authenticates the protocol's state UTxO.
  state_nft_policy: PolicyId,
  /// Most principal the vault may hold at this adapter.
  cap: Int,
}

/// What the admin controls. Every change waits `apply_delay`.
pub type VaultSettings {
  /// Blocks deposits and deployments only. Never blocks exits.
  deposits_paused: Bool,
  adapters: List<AdapterEntry>,
  /// Latched by the vault when first seen. Irreversible.
  wind_down: Bool,
  stake_pool: StakePoolId,
}

/// The value stored in the Settings datum's `current` field.
/// contracts-library `settings_typed` only accepts `Constr(0, [_])`, so
/// `VaultSettings` travels inside this single-field record.
pub type StoredSettings {
  vault: VaultSettings,
}

// ## Tests

fn valid_params() -> VaultParams {
  VaultParams {
    asset: lovelace,
    min_junior_bps: 2_000,
    junior_bonus_bps: 2_000,
    min_reserve_bps: 3_000,
    yield_script: #"00000000000000000000000000000000000000000000000000000000",
    settings: None,
    maturity: 1_800_000_000_000,
    min_request: 10_000_000,
    junior_notice: 604_800_000,
    max_validity_width: 600_000,
  }
}

test valid_params_pass() {
  params_are_valid(valid_params())
}

test bps_bounds_are_inclusive() {
  params_are_valid(
    VaultParams { ..valid_params(), min_junior_bps: 0, min_reserve_bps: 10_000 },
  )
}

test bps_above_100_percent_fails() fail {
  expect
    params_are_valid(VaultParams { ..valid_params(), junior_bonus_bps: 10_001 })
}

test negative_bps_fails() fail {
  expect params_are_valid(VaultParams { ..valid_params(), min_junior_bps: -1 })
}

test missing_maturity_fails() fail {
  expect params_are_valid(VaultParams { ..valid_params(), maturity: 0 })
}

test zero_min_request_fails() fail {
  expect params_are_valid(VaultParams { ..valid_params(), min_request: 0 })
}

test zero_validity_width_fails() fail {
  expect
    params_are_valid(VaultParams { ..valid_params(), max_validity_width: 0 })
}

test lovelace_is_recognised() {
  is_lovelace(lovelace) && !is_lovelace(VaultAsset(#"01", #"02"))
}

test stored_settings_is_single_field_constr() {
  let stored: Data = StoredSettings {
    vault: VaultSettings {
      deposits_paused: False,
      adapters: [],
      wind_down: False,
      stake_pool: #"00",
    },
  }
  typed.validate_datum(stored)
}

/// Shared fixture: off-chain `storedSettingsData` must produce the same
/// bytes (`off-chain/src/settings.test.ts`). Update both together.
test stored_settings_cbor_matches_off_chain() {
  let stored: Data = StoredSettings {
    vault: VaultSettings {
      deposits_paused: True,
      adapters: [
        AdapterEntry {
          adapter_hash: #"11111111111111111111111111111111111111111111111111111111",
          state_nft_policy: #"22222222222222222222222222222222222222222222222222222222",
          cap: 1_000_000_000,
        },
      ],
      wind_down: False,
      stake_pool: #"33333333333333333333333333333333333333333333333333333333",
    },
  }
  cbor.serialise(stored) == #"d8799fd8799fd87a809fd8799f581c11111111111111111111111111111111111111111111111111111111581c222222222222222222222222222222222222222222222222222222221a3b9aca00ffffd87980581c33333333333333333333333333333333333333333333333333333333ffff"
}
