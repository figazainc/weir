//// Shared vault types: parameters, state, redeemers and the Settings
//// value. See `spec/vault.md`, *Parameters*, *Settings*, *Vault
//// state* and *Validators*.

use aiken/cbor
use aiken/collection/list
use aiken/crypto.{ScriptHash}
use aiken/primitive/bytearray
use cardano/address.{
  Address, Credential, Inline, Pointer, Script, VerificationKey,
  from_verification_key,
}
use cardano/assets.{AssetName, PolicyId, ada_asset_name, ada_policy_id}
use cardano/certificate.{StakePoolId}
use cardano/transaction.{OutputReference}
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

/// Genesis marker (policy: `vault`). Minted once by Create into a UTxO
/// only Close spends. Fill reads it, proving Create ran: a state NFT
/// minted elsewhere and moved to the vault address has no genesis
/// marker.
pub const genesis_token_name: AssetName = "genesis"

/// Token on each deposit order UTxO (policy: `vault`). Fungible: orders
/// are not ordered, so they need no identity.
pub const order_token_name: AssetName = "order"

/// Prefix of queue root token names (policy: `vault`): `root` and a
/// tranche byte (0 senior, 1 junior). 5 bytes.
pub const queue_root_prefix: AssetName = "root"

/// Prefix of queue node token names (policy: `vault`): `node` and a
/// 28-byte key. 32 bytes, so node names cannot equal a root or share
/// name.
pub const queue_node_prefix: AssetName = "node"

/// The `vault` script's parameters, fixed at creation. Times are POSIX
/// milliseconds. The state NFT seed and the initial stake pool are
/// parameters of `vault_state` and `vault_stake` instead.
pub type VaultParams {
  asset: VaultAsset,
  /// Junior's minimum share of total tranche value.
  min_junior_bps: Int,
  /// Reserve floor as a share of total vault value.
  min_reserve_bps: Int,
  /// Yield-distribution withdraw-0 script. It decides how booked yield
  /// is split between tranches (`validators/yield.ak`).
  yield_script: ScriptHash,
  /// The only adapters this vault may ever use. Settings can narrow
  /// this set and lower caps, never widen or raise them.
  adapters: List<AdapterEntry>,
  /// `None`: no admin and no Settings instance.
  settings: Option<SettingsNft>,
  /// After this time, anyone may latch wind-down. Mandatory.
  maturity: Int,
  /// Time a junior entry waits after insertion before it can be paid.
  junior_notice: Int,
  /// Minimum age of a node before Settle may pay it, so owners and
  /// keepers can link older nodes first.
  admit_delay: Int,
  /// Widest validity range accepted on Request, Fill, Deploy and
  /// Recall.
  max_validity_width: Int,
  /// Who may fill deposit orders. Settings' `operator` replaces it when
  /// the vault has Settings.
  operator: Credential,
  /// Queue entries a Fill or Recall must pay, when that many are
  /// payable.
  fill_batch: Int,
  /// Most entries `deployed` may hold, so the state datum's size is
  /// bounded (spec *State UTxO headroom*).
  max_deployed_entries: Int,
}

/// True when every parameter is in range. Checked by the Create
/// transaction; a vault with invalid parameters is never created.
pub fn params_are_valid(params: VaultParams) -> Bool {
  and {
    is_bps(params.min_junior_bps),
    is_bps(params.min_reserve_bps),
    params.maturity > 0,
    params.junior_notice >= 0,
    params.admit_delay >= 0,
    params.max_validity_width > 0,
    params.fill_batch > 0,
    params.max_deployed_entries >= 0,
    is_hash28_credential(params.operator),
    adapters_are_valid(params.asset, params.adapters),
  }
}

/// Each adapter appears once, with a positive cap and its own receipt
/// token: a native token, not the vault asset, so the state UTxO's
/// exact value tells every position apart.
fn adapters_are_valid(asset: VaultAsset, adapters: List<AdapterEntry>) -> Bool {
  when adapters is {
    [] -> True
    [entry, ..rest] -> and {
        entry.cap > 0,
        bytearray.length(entry.adapter_hash) == 28,
        bytearray.length(entry.receipt.policy_id) == 28,
        entry.receipt != asset,
        !list.any(
          rest,
          fn(other) {
            other.adapter_hash == entry.adapter_hash || other.receipt == entry.receipt
          },
        ),
        adapters_are_valid(asset, rest),
      }
  }
}

/// True when the ledger can pay `address`: 28-byte credential hashes
/// and no pointer. A payout to anything else fails at the ledger, so a
/// queue entry owning it could never be paid and would block its
/// queue for good.
pub fn is_payable_address(address: Address) -> Bool {
  and {
    is_hash28_credential(address.payment_credential),
    when address.stake_credential is {
      None -> True
      Some(Inline(credential)) -> is_hash28_credential(credential)
      Some(Pointer { .. }) -> False
    },
  }
}

fn is_hash28_credential(credential: Credential) -> Bool {
  when credential is {
    VerificationKey(hash) -> bytearray.length(hash) == 28
    Script(hash) -> bytearray.length(hash) == 28
  }
}

pub fn is_bps(value: Int) -> Bool {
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

/// Root token name of `tranche`'s queue.
pub fn queue_root_name(tranche: Tranche) -> AssetName {
  let tranche_byte = when tranche is {
    Senior -> 0
    Junior -> 1
  }
  bytearray.concat(
    queue_root_prefix,
    bytearray.from_int_big_endian(tranche_byte, 1),
  )
}

/// Node token name of the node keyed `key`.
pub fn queue_node_name(key: ByteArray) -> AssetName {
  bytearray.concat(queue_node_prefix, key)
}

/// Key of a node created by a Request that spends `seed`:
/// `blake2b_224(tx_id ++ output_index as 2 big-endian bytes)`. An
/// outref is spent once, so keys are unique.
pub fn queue_node_key(seed: OutputReference) -> ByteArray {
  bytearray.concat(
    seed.transaction_id,
    bytearray.from_int_big_endian(seed.output_index, 2),
  )
    |> crypto.blake2b_224
}

/// A node's position, `(at, key)` = `(inserted_at, key)`, compared
/// lexicographically. As a link, the position of the next node.
///
/// Fixed width on purpose: `key` is 28 bytes and `at` is in
/// `[2^32, 2^64)`, so every link encodes to the same size. Relinking
/// then never grows a datum, and a UTxO funded for one link can always
/// be continued with another.
pub type QueueLink {
  at: Int,
  key: ByteArray,
}

/// Smallest `at` of any link, and the `at` of `queue_unlinked`.
pub const link_at_min = 4_294_967_296

/// Largest `at` of any link (2^64 - 1), and the `at` of `queue_end`.
pub const link_at_max = 18_446_744_073_709_551_615

/// The tail's link.
pub const queue_end =
  QueueLink {
    at: link_at_max,
    key: #"ffffffffffffffffffffffffffffffffffffffffffffffffffffffff",
  }

/// The link of a node not yet admitted to the list.
pub const queue_unlinked =
  QueueLink {
    at: link_at_min,
    key: #"00000000000000000000000000000000000000000000000000000000",
  }

/// True when `at` can be a real request time: strictly between the two
/// markers' times, so no real position equals a marker.
pub fn is_request_time(at: Int) -> Bool {
  at > link_at_min && at < link_at_max
}

/// The position of node `key` holding `entry`.
pub fn position(key: ByteArray, entry: QueueEntry) -> QueueLink {
  QueueLink { at: entry.inserted_at, key }
}

/// `a < b` by `(at, key)`. Only for real positions and `queue_end`;
/// callers never compare `queue_unlinked`.
pub fn sorts_before(a: QueueLink, b: QueueLink) -> Bool {
  if a.at == b.at {
    bytearray.compare(a.key, b.key) == Less
  } else {
    a.at < b.at
  }
}

/// A withdrawal request: what a node pays out.
pub type QueueEntry {
  /// Receives the payout. Never the `vault` script itself.
  owner: Address,
  tranche: Tranche,
  shares: Int,
  /// Upper bound of the Request transaction's validity range.
  inserted_at: Int,
  /// Lovelace owned by the requester; returned with the payout.
  min_utxo: Int,
}

/// Inline datum of a queue UTxO. Each tranche has one linked list, a
/// root then nodes sorted by position, plus unlinked nodes awaiting
/// Admit (`next == queue_unlinked`).
pub type QueueElement {
  /// Holds exactly its root token and `min_utxo` lovelace (the
  /// sponsor's). Sorts before every node.
  QueueRoot { tranche: Tranche, min_utxo: Int, next: QueueLink }
  /// Holds exactly its node token, `entry.shares` share tokens and
  /// `entry.min_utxo` lovelace.
  QueueNode { key: ByteArray, entry: QueueEntry, next: QueueLink }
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
  /// The position at each adapter, by adapter hash.
  deployed: Pairs<ScriptHash, Position>,
  /// Receives the sponsor lock at Release, and `min_utxo`,
  /// `stake_deposit` and the last rewards at Close.
  sponsor: Address,
  /// Junior shares booked to the sponsor but not minted until release.
  sponsor_locked: Int,
  /// Lovelace owned by the sponsor; never part of the reserve.
  min_utxo: Int,
  /// Deposit paid to register `vault_stake` at Create. Refunded to the
  /// sponsor at Close.
  stake_deposit: Int,
  wound_down: Bool,
}

/// Redeemer of the `vault` withdraw handler, passed on to the logic
/// script in `LogicCall`.
pub type VaultAction {
  Create
  /// The operator fills deposit orders into the state: mints shares to
  /// each order's owner and burns its order token.
  Fill
  /// Creates an unlinked node keyed by `seed`, which the transaction
  /// must spend.
  Request { tranche: Tranche, seed: OutputReference }
  /// Links unlinked nodes of `tranche` into its list after one anchor.
  Admit { tranche: Tranche }
  /// Pays the first nodes of `tranche`'s queue. Junior only while the
  /// senior queue is empty.
  Settle { tranche: Tranche }
  /// Latches `wound_down`: at `maturity`, or on the Settings signal.
  WindDown
  /// Mints the sponsor's locked junior shares to `sponsor`, once wound
  /// down with nothing deployed.
  Release
  /// Burns the state NFT, both roots and the genesis marker once every
  /// claim is paid; their lovelace goes to `sponsor`.
  Close
  /// Withdraws the `vault_stake` reward balance into the reserve; the
  /// yield script splits it between tranches.
  Harvest
  /// Locks a deposit in an order UTxO for the operator to fill.
  PlaceOrder
  /// Returns an unfilled order to its owner. The owner authorizes it,
  /// or anyone may once the order has expired.
  Cancel
  /// The operator moves reserve into `adapter`'s protocol. Only while
  /// no queue entry is payable or waiting on a Recall.
  Deploy { adapter: ScriptHash }
  /// Anyone moves funds back from `adapter`'s protocol, booking the
  /// gain or loss, and pays the queue as Fill does.
  Recall { adapter: ScriptHash }
}

/// Redeemer of a logic script. `vault` checks it carries its own hash
/// and the action it was given.
pub type LogicCall {
  vault: ScriptHash,
  action: VaultAction,
}

/// Datum of a deposit order UTxO at the vault address. The amount is
/// the order's value of the vault asset, less `min_utxo` in an ADA
/// vault.
pub type DepositOrder {
  /// Receives the shares (or the refund) and authorizes Cancel with
  /// its payment credential.
  owner: Address,
  tranche: Tranche,
  /// The owner's lovelace in the order UTxO, returned with the shares.
  min_utxo: Int,
  /// Fill only before this time. From it on, anyone may cancel, so an
  /// order the operator never fills is always returned.
  expires_at: Int,
}

/// One lending adapter a vault may use. Fixed in `VaultParams`.
pub type AdapterEntry {
  /// The adapter's withdraw-0 script. It knows its protocol, including
  /// the NFT that authenticates the protocol's state.
  adapter_hash: ScriptHash,
  /// The protocol's receipt token. The vault holds its position as
  /// these tokens, in the state UTxO.
  receipt: VaultAsset,
  /// Most principal the vault may hold at this adapter.
  cap: Int,
}

/// The vault's position at one adapter: principal at cost (losses
/// count when realised, at Recall) and the receipt tokens held.
pub type Position {
  principal: Int,
  receipts: Int,
}

/// The redeemer the vault requires of an adapter, binding it to this
/// vault and the amounts the vault's state change shows. The adapter
/// checks the conversion is fair at the protocol's authenticated rate.
pub type AdapterCall {
  vault: ScriptHash,
  action: AdapterAction,
}

pub type AdapterAction {
  /// `amount` of the vault asset in, at least fair value in receipts.
  Supply { amount: Int, receipts: Int }
  /// `receipts` out, at least their fair value in the vault asset.
  Redeem { receipts: Int, amount: Int }
}

/// The redeemer the vault requires of the yield script: the book
/// before booking, the amount booked and senior's part of it. The
/// yield script checks the split; the vault checks the rest.
pub type YieldSplit {
  senior_shares: Int,
  senior_value: Int,
  junior_shares: Int,
  junior_value: Int,
  amount: Int,
  senior_part: Int,
}

/// An adapter the admin has enabled, with the admin's cap. It is
/// usable only if it is also in `VaultParams.adapters`, at the lower of
/// the two caps.
pub type AdapterLimit {
  adapter_hash: ScriptHash,
  cap: Int,
}

/// What the admin controls. Every change waits `apply_delay`.
pub type VaultSettings {
  /// Blocks deposits and deployments only. Never blocks exits.
  deposits_paused: Bool,
  /// Narrows `VaultParams.adapters`; never widens it.
  adapters: List<AdapterLimit>,
  /// Latched by the vault when first seen. Irreversible.
  wind_down: Bool,
  stake_pool: StakePoolId,
  /// Who may fill deposit orders.
  operator: Credential,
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
    min_reserve_bps: 3_000,
    yield_script: #"00000000000000000000000000000000000000000000000000000000",
    adapters: [
      AdapterEntry {
        adapter_hash: #"11111111111111111111111111111111111111111111111111111111",
        receipt: VaultAsset(
          #"22222222222222222222222222222222222222222222222222222222",
          "receipt",
        ),
        cap: 1_000_000_000,
      },
    ],
    settings: None,
    maturity: 1_800_000_000_000,
    junior_notice: 604_800_000,
    max_validity_width: 600_000,
    admit_delay: 300_000,
    operator: VerificationKey(
      #"44444444444444444444444444444444444444444444444444444444",
    ),
    fill_batch: 3,
    max_deployed_entries: 2,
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
    params_are_valid(VaultParams { ..valid_params(), min_reserve_bps: 10_001 })
}

test negative_bps_fails() fail {
  expect params_are_valid(VaultParams { ..valid_params(), min_junior_bps: -1 })
}

test missing_maturity_fails() fail {
  expect params_are_valid(VaultParams { ..valid_params(), maturity: 0 })
}

test negative_admit_delay_fails() fail {
  expect params_are_valid(VaultParams { ..valid_params(), admit_delay: -1 })
}

test zero_validity_width_fails() fail {
  expect
    params_are_valid(VaultParams { ..valid_params(), max_validity_width: 0 })
}

test duplicate_adapter_fails() fail {
  let params = valid_params()
  expect
    params_are_valid(
      VaultParams {
        ..params,
        adapters: list.concat(params.adapters, params.adapters),
      },
    )
}

test zero_adapter_cap_fails() fail {
  let params = valid_params()
  expect [entry] = params.adapters
  expect
    params_are_valid(
      VaultParams { ..params, adapters: [AdapterEntry { ..entry, cap: 0 }] },
    )
}

test short_adapter_hash_fails() fail {
  let params = valid_params()
  expect [entry] = params.adapters
  expect
    params_are_valid(
      VaultParams {
        ..params,
        adapters: [AdapterEntry { ..entry, adapter_hash: #"11" }],
      },
    )
}

test well_formed_addresses_are_payable() {
  let key = #"99999999999999999999999999999999999999999999999999999999"
  and {
    is_payable_address(from_verification_key(key)),
    is_payable_address(
      Address {
        payment_credential: Script(key),
        stake_credential: Some(Inline(VerificationKey(key))),
      },
    ),
  }
}

test short_payment_hash_is_unpayable() {
  !is_payable_address(from_verification_key(#"99"))
}

test short_stake_hash_is_unpayable() {
  !is_payable_address(
    Address {
      payment_credential: VerificationKey(
        #"99999999999999999999999999999999999999999999999999999999",
      ),
      stake_credential: Some(Inline(Script(#"99"))),
    },
  )
}

test pointer_stake_is_unpayable() {
  !is_payable_address(
    Address {
      payment_credential: VerificationKey(
        #"99999999999999999999999999999999999999999999999999999999",
      ),
      stake_credential: Some(
        Pointer { slot_number: 1, transaction_index: 0, certificate_index: 0 },
      ),
    },
  )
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
      operator: VerificationKey(#"00"),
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
        AdapterLimit {
          adapter_hash: #"11111111111111111111111111111111111111111111111111111111",
          cap: 1_000_000_000,
        },
      ],
      wind_down: False,
      stake_pool: #"33333333333333333333333333333333333333333333333333333333",
      operator: VerificationKey(
        #"44444444444444444444444444444444444444444444444444444444",
      ),
    },
  }
  cbor.serialise(stored) == #"d8799fd8799fd87a809fd8799f581c111111111111111111111111111111111111111111111111111111111a3b9aca00ffffd87980581c33333333333333333333333333333333333333333333333333333333d8799f581c44444444444444444444444444444444444444444444444444444444ffffff"
}

/// Shared fixture: off-chain `*Action` redeemers must encode the same
/// (`off-chain/src/vault.test.ts`). Catches constructor-order drift.
test vault_action_cbor_matches_off_chain() {
  let encode = fn(a: VaultAction) { cbor.serialise(a) }
  and {
    encode(Create) == #"d87980",
    encode(Fill) == #"d87a80",
    encode(Admit { tranche: Senior }) == #"d87c9fd87980ff",
    encode(Settle { tranche: Junior }) == #"d87d9fd87a80ff",
    encode(WindDown) == #"d87e80",
    encode(Release) == #"d87f80",
    encode(Close) == #"d9050080",
    encode(Harvest) == #"d9050180",
    encode(PlaceOrder) == #"d9050280",
    encode(Cancel) == #"d9050380",
    encode(Deploy { adapter: #"aa" }) == #"d905049f41aaff",
    encode(Recall { adapter: #"aa" }) == #"d905059f41aaff",
  }
}

/// Shared fixture: off-chain `vaultParamsData` must produce the same
/// bytes (`off-chain/src/vault.test.ts`). Catches field-order drift.
test vault_params_cbor_matches_off_chain() {
  let p: Data = valid_params()
  cbor.serialise(p) == #"d8799fd8799f4040ff1907d0190bb8581c000000000000000000000000000000000000000000000000000000009fd8799f581c11111111111111111111111111111111111111111111111111111111d8799f581c222222222222222222222222222222222222222222222222222222224772656365697074ff1a3b9aca00ffffd87a801b000001a3185c50001a240c84001a000493e01a000927c0d8799f581c44444444444444444444444444444444444444444444444444444444ff0302ff"
}

/// Shared fixture: off-chain `queueNodeKey` and `queueRootName` must
/// produce the same bytes (`off-chain/src/vault.test.ts`).
test queue_names_match_off_chain() {
  let tail = OutputReference {
    transaction_id: #"0000000000000000000000000000000000000000000000000000000000000001",
    output_index: 258,
  }
  and {
    queue_root_name(Junior) == #"726f6f7401",
    queue_node_key(tail) == #"f3ec419886a5f7fe3cfd7ccf5c334bdb464a11d57b559ae14922e590",
  }
}

/// Shared fixture: off-chain `queueElementData` must produce the same
/// bytes (`off-chain/src/vault.test.ts`).
test queue_node_cbor_matches_off_chain() {
  let node: Data = QueueNode {
    key: #"f3ec419886a5f7fe3cfd7ccf5c334bdb464a11d57b559ae14922e590",
    entry: QueueEntry {
      owner: from_verification_key(
        #"99999999999999999999999999999999999999999999999999999999",
      ),
      tranche: Senior,
      shares: 200_000_000,
      inserted_at: 1_700_000_060_000,
      min_utxo: 2_000_000,
    },
    next: QueueLink {
      at: 1_700_000_120_000,
      key: #"a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1",
    },
  }
  cbor.serialise(node) == #"d87a9f581cf3ec419886a5f7fe3cfd7ccf5c334bdb464a11d57b559ae14922e590d8799fd8799fd8799f581c99999999999999999999999999999999999999999999999999999999ffd87a80ffd879801a0bebc2001b0000018bcfe652601a001e8480ffd8799f1b0000018bcfe73cc0581ca1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1ffff"
}

/// Every link encodes to the same size, so relinking never changes a
/// queue datum's size and the ledger's min-UTxO check at creation
/// covers every later relink.
test links_have_one_size() {
  let size = fn(link: QueueLink) { bytearray.length(cbor.serialise(link)) }
  let real = QueueLink {
    at: 1_700_000_000_000,
    key: #"a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1",
  }
  and {
    size(queue_end) == size(real),
    size(queue_unlinked) == size(real),
    size(QueueLink { ..real, at: link_at_min + 1 }) == size(real),
    size(QueueLink { ..real, at: link_at_max - 1 }) == size(real),
  }
}

test request_times_exclude_the_markers() {
  and {
    !is_request_time(queue_end.at),
    !is_request_time(queue_unlinked.at),
    is_request_time(1_700_000_000_000),
  }
}

test end_sorts_after_every_real_position() {
  let real = QueueLink {
    at: link_at_max - 1,
    key: #"ffffffffffffffffffffffffffffffffffffffffffffffffffffffff",
  }
  sorts_before(real, queue_end) && !sorts_before(queue_end, real)
}

test positions_tie_break_by_key() {
  let a = QueueLink { at: 1_700_000_000_000, key: #"01" }
  let b = QueueLink { at: 1_700_000_000_000, key: #"02" }
  sorts_before(a, b) && !sorts_before(b, a) && !sorts_before(a, a)
}

test queue_node_names_are_32_bytes() {
  let tail = OutputReference {
    transaction_id: #"0000000000000000000000000000000000000000000000000000000000000001",
    output_index: 0,
  }
  bytearray.length(queue_node_name(queue_node_key(tail))) == 32
}

test params_reject_a_shared_receipt() fail {
  let p = valid_params()
  expect [entry] = p.adapters
  params_are_valid(
    VaultParams {
      ..p,
      adapters: [
        entry,
        AdapterEntry {
          ..entry,
          adapter_hash: #"33333333333333333333333333333333333333333333333333333333",
        },
      ],
    },
  )
}

test params_reject_the_vault_asset_as_receipt() fail {
  let p = valid_params()
  expect [entry] = p.adapters
  params_are_valid(
    VaultParams { ..p, adapters: [AdapterEntry { ..entry, receipt: p.asset }] },
  )
}
