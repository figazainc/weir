//// The vault's logic scripts, one per group of actions. Each is a
//// withdraw-0 script; `vault` requires the action's script to run
//// with `LogicCall { vault: own hash, action }`. Splitting keeps every
//// script under the ledger's transaction size limit. See
//// `spec/vault.md`, *Script wiring*.
////
//// A logic run on its own authorises nothing: vault UTxOs and the
//// `vault` policy need the `vault` withdraw handler, which binds the
//// call.

use aiken/crypto.{ScriptHash}
use cardano/address.{Credential}
use cardano/assets.{PolicyId}
use cardano/certificate.{Certificate}
use cardano/transaction.{Transaction}
use contracts_library/withdraw_zero
use weir/types.{LogicCall, VaultParams}
use weir/vault_logic.{Wiring}

validator queue_logic(
  params: VaultParams,
  state_policy: PolicyId,
  stake_script: ScriptHash,
) {
  withdraw(call: LogicCall, _account: Credential, tx: Transaction) {
    vault_logic.validate_queue(
      params,
      Wiring { own: call.vault, state_policy, stake_script },
      call.action,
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

validator order_logic(
  params: VaultParams,
  state_policy: PolicyId,
  stake_script: ScriptHash,
) {
  withdraw(call: LogicCall, _account: Credential, tx: Transaction) {
    vault_logic.validate_orders(
      params,
      Wiring { own: call.vault, state_policy, stake_script },
      call.action,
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

validator lifecycle_logic(
  params: VaultParams,
  state_policy: PolicyId,
  stake_script: ScriptHash,
) {
  withdraw(call: LogicCall, _account: Credential, tx: Transaction) {
    vault_logic.validate_lifecycle(
      params,
      Wiring { own: call.vault, state_policy, stake_script },
      call.action,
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

validator capital_logic(
  params: VaultParams,
  state_policy: PolicyId,
  stake_script: ScriptHash,
) {
  withdraw(call: LogicCall, _account: Credential, tx: Transaction) {
    vault_logic.validate_capital(
      params,
      Wiring { own: call.vault, state_policy, stake_script },
      call.action,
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
