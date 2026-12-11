//// Stake credential of the vault address. See `spec/vault.md`,
//// *Staking*.
////
//// Plan step 5 implements delegation and harvest. Until then every
//// certificate and withdrawal is refused. The parameters are final:
//// this script's hash is a parameter of `vault`.

use cardano/address.{Credential}
use cardano/assets.{PolicyId}
use cardano/certificate.{Certificate, StakePoolId}
use cardano/transaction.{Transaction}
use weir/types.{SettingsNft}

validator vault_stake(
  _state_policy: PolicyId,
  _settings: Option<SettingsNft>,
  _stake_pool: StakePoolId,
) {
  publish(_redeemer: Data, _certificate: Certificate, _tx: Transaction) {
    False
  }

  withdraw(_redeemer: Data, _account: Credential, _tx: Transaction) {
    False
  }

  else(_) {
    fail
  }
}
