# Weir vault protocol

> **Status: draft.**

## Overview

Weir is a structured-finance vault on Cardano. It pools depositor
capital, earns yield on that capital, and allocates gains and losses
between two classes of depositor:

- **Senior** depositors are protected by junior capital and are always
  paid out first.
- **Junior** depositors absorb losses first in exchange for a share of
  senior yield.

The vault holds part of its capital on hand as a **reserve** and
deploys the rest into allow-listed on-chain protocols through
**adapters**.

Deposits and withdrawals follow distinct paths:

- **Deposits** begin as deposit orders created by users and filled by
  an operator. Every fill also settles due withdrawals.
- **Withdrawals** enter a deterministic queue. All senior requests are
  paid before any junior request, and requests within each tranche are
  paid in the order they were made (provided they are admitted within
  `admit_delay`; see *Queue ordering*).

Anyone can process the queue, trigger recalls, harvest staking rewards,
or wind down a matured vault. An optional admin, backed by a
contracts-library Settings instance, can tune operational parameters
through a timelock but can never move funds.

### Lifecycle

```
Create
  │
  ├── Deposits:    PlaceOrder ──▶ Fill (or Cancel)
  ├── Capital:     Deploy ──▶ Harvest / Recall
  ├── Withdrawals: Request ──▶ Admit ──▶ Settle (or paid by Fill/Recall)
  │
  └── Exit:        WindDown ──▶ Recall all ──▶ Release ──▶ Settle all ──▶ Close
```

## Design principles

1. **Exits are never blocked.** No admin action, pause, or setting can
   halt the withdrawal queue, recalls, or settlements.
2. **The admin never touches funds.** The admin cannot move assets,
   mint shares, or alter tranche balances. Allowed adapters are fixed
   at creation; the admin can only narrow that set or lower caps.
3. **Variants are new instances, not upgrades.** Yield rules, exit
   rules, and the vault asset are fixed at creation. Migrating to a new
   variant means withdrawing from the old vault and depositing into the
   new one.

## Actors

| Actor | Role |
|---|---|
| Senior depositor | Deposits via orders and withdraws via the queue. Paid before any junior; loses principal only after junior value reaches zero. |
| Junior depositor | Deposits via orders and withdraws via the queue. Absorbs losses first in exchange for a yield bonus. Before wind-down, exits wait a notice period and must keep junior capital above the minimum ratio. |
| Sponsor | Creates the vault and supplies the min-UTxO ADA for its permanent UTxOs. May commit junior capital that stays locked until wind-down. Reclaims the min-UTxO ADA, stake deposit, and final staking rewards at Close. |
| Operator | Fills deposit orders (`Fill`) and deploys reserve into protocols (`Deploy`). Cannot starve exits: every `Fill` pays due withdrawals, and `Deploy` is refused while any withdrawal is due. |
| Admin (optional, M-of-N) | Updates settings through a timelock: pause deposits, narrow adapters, change the stake pool or operator, or initiate wind-down. |
| Keeper (anyone) | Submits permissionless maintenance transactions: `Admit`, `Settle`, `Recall`, `Harvest`, `WindDown`, `Release`, and `Close`. |

## Vault state

A single state UTxO lives at the vault address (payment credential
`vault`, stake credential `vault_stake`). It carries the state NFT and
an inline `VaultState` datum (`on-chain/lib/weir/types.ak`) with these
fields:

- `senior_shares`, `junior_shares`: outstanding shares in each tranche.
  `junior_shares` includes `sponsor_locked`.
- `senior_value`, `junior_value`: accounting value of each tranche in
  `asset`.
- `deployed`: `Pairs<ScriptHash, Position>`, tracking each adapter's
  `{ principal, receipts }`. Principal is recorded at cost, and losses
  are recognized only when realized. New positions are appended.
- `sponsor`: `Address` that receives the unlocked junior shares at
  `Release` and the sponsor's lovelace, `stake_deposit`, and final
  rewards at `Close`.
- `sponsor_locked`: junior shares credited to the sponsor but not yet
  minted, preventing early exit.
- `min_utxo`: sponsor's min-UTxO lovelace held in the state UTxO.
- `stake_deposit`: lovelace paid by the sponsor to register
  `vault_stake` at `Create`, or `0` if another party registered it
  first. The ledger does not expose the deregistration refund amount,
  so `Close` reads it from this field.
- `wound_down`: `Bool` indicating whether wind-down has started.

Each tranche's share price is `value / shares`. Every integer division
in the protocol rounds in the vault's favour.

### Accounting identity

Every transaction preserves:

```
senior_value + junior_value == reserve + sum(deployed)
```

Here `sum(deployed)` is the sum of deployed principals, and `reserve`
is the amount of `asset` in the state UTxO (excluding `min_utxo`).

Validators enforce this identity by checking the exact value of the
state UTxO: it must contain only the state NFT, the recorded receipts
for every deployed position, `min_utxo` lovelace, and
`senior_value + junior_value - sum(deployed)` of `asset`. Checking the
exact value also prevents stray tokens from being attached to the state
UTxO.

## Yield split

Gains and losses are recognized when realized: at `Harvest` (for ADA
staking rewards) or at `Recall` (when protocol receipts are redeemed
for more or less than their recorded principal).

Losses reduce `junior_value` first. `senior_value` is reduced only
after `junior_value` reaches zero.

Gains are split by a dedicated yield script,
`pro_rata_yield(junior_bonus_bps)`. Its redeemer, `YieldSplit`, carries
the pre-event tranche balances, the gain `y`, and senior's share of
`y`. The vault checks that the redeemer matches its own state and `y`,
so the yield script needs no direct access to the state UTxO and cannot
be disturbed by payouts happening in the same `Recall`.

Weights `w_senior` and `w_junior` equal the tranche values before the
gain is added, except that a tranche with zero shares has weight `0`.
If both weights are `0`, share counts are used instead.

1. Senior's pro-rata share is
   `p = floor(y * w_senior / (w_senior + w_junior))`.
2. If junior has shares, `floor(p * junior_bonus_bps / 10_000)` is
   transferred from `p` to junior.
3. Junior receives `y - senior_part`, so rounding favours junior and
   the two parts sum to `y`.

The vault itself checks only that neither part is negative and that an
empty tranche receives nothing. A different split rule requires a
different yield script, which means a new vault.

Because yield raises the share price only when realized and withdrawals
are priced when paid, a depositor can buy in just before `Harvest` or a
gainful `Recall`, request withdrawal right after, and exit at the
higher price once `admit_delay` passes. That captures `D / (V + D)` of
the tranche's share of the event. This yield-capture window is limited
by the junior floor (for senior deposits) and `junior_notice` (for
junior deposits), cannot occur while deposits are closed, and covers at
most one epoch of staking rewards per harvest. It is accepted in v1;
alternatives are listed in [`future-work.md`](future-work.md).

## Junior exits

Because share tokens are fungible, the vault cannot track when a given
share was minted and cannot enforce per-deposit lock-ups. Instead, v1
protects senior depositors during normal operation with three rules:

- **Notice period.** A junior withdrawal cannot be paid until
  `junior_notice` has elapsed since its `Request`.
- **Junior floor.** No junior payout may reduce junior's share of total
  vault value below `min_junior_bps`.
- **No cancellation.** Withdrawal requests cannot be cancelled,
  so a junior holder cannot queue early and keep a running notice
  period as a free option.

A junior holder who anticipates a loss cannot exit immediately. If the
loss is realized within `junior_notice`, the junior still bears it.
Because losses count only when realized on-chain, this protects seniors
only against losses realized before the notice period expires.

## Queue

Each tranche has its own singly linked list of UTxOs at the vault
address, ordered by request time. Submitting a `Request` creates an
unlinked **node** carrying the withdrawal **entry** (owner, shares, and
timestamp) without spending any shared UTxO, so no one can block a user
from joining. A separate, permissionless `Admit` transaction splices
unlinked nodes into the list starting from the tranche's **root**.

A node moves through three states: unlinked (after `Request`), linked
(after `Admit`), and burned (when paid by `Settle`, `Fill`, or
`Recall`).

### Queue ordering

Because `Request` spends no shared vault UTxO and reads no state, no
party can block or invalidate a user's request.

`Admit` inserts a node according to its `(inserted_at, key)` position
rather than the time it is admitted. Competing `Admit` transactions
cannot reorder requests; losing a race only requires retrying against
the updated predecessor.

Those races always terminate. `Admit` spends the node's predecessor `P`,
and other transactions can modify `P` only by inserting nodes that sort
between `P` and `P`'s current successor. Because timestamps cannot be
backdated, once the node's `inserted_at` and the validity windows of
competing requests have passed, `P` can change only finitely many
times.

A keeper can still withhold admission of other users' nodes while
admitting its own. To prevent skipping ahead, no node can be paid until
`admit_delay` has passed since its `inserted_at`, giving its owner time
to admit it directly. A node left unlinked past `admit_delay` (for
example, if its owner is offline and no keeper admits it) can be
overtaken by later requests, and an unlinked senior node will not block
junior payouts. Once linked, it takes its sorted place, so it can be
delayed but not lost. As a result, every exit waits at least
`admit_delay` and requires a second transaction (`Admit`) from either a
keeper or the owner.

Other ordering properties:

- `inserted_at` is taken from the `Request` transaction's validity
  upper bound. A later request with a narrower validity window can sort
  ahead of an earlier request with a wide window; wallets should use
  narrow validity windows.
- Identical timestamps are broken by `key`. A requester can grind keys
  to win a tie, which affects only requests sharing the exact same
  timestamp.
- There is no minimum withdrawal size, so a holder can split shares
  into one-share requests. Unlinked spam has no effect. Linked spam
  delays entries behind it by roughly `entries / batch_size` blocks,
  costing transaction fees plus refundable min-UTxO lovelace; it cannot
  block exits, drop entries, or reorder older entries. Combined with
  withholding, an attacker can admit a burst of earlier-timestamped
  dust ahead of a waiting entry under the same delay bound.
- Increases in the ledger's min-UTxO parameter do not trap nodes,
  because `Admit` can top up any node it continues (see *Queue UTxO
  top-up*). Whoever submits `Admit` pays the top-up; an owner admitting
  their own node gets it back with the payout.

### Elements

Every queue UTxO carries an inline `QueueElement` datum:

- **Root** (`QueueRoot { tranche, min_utxo, next }`): holds only its
  root token and `min_utxo` lovelace. It sorts before every node.
- **Node** (`QueueNode { key, entry, next }`): holds only its node
  token, `entry.shares` of the tranche's share token, and
  `entry.min_utxo` lovelace. `entry` (`QueueEntry`) records the owner's
  full payout address, the tranche, `shares`, `inserted_at`, and
  `min_utxo`.

A node's **position** is the pair `(inserted_at, key)`, compared
lexicographically. Because keys are unique, the ordering is strict.

A node's **key** is `blake2b_224(tx_id ++ output_index)` (with
`output_index` encoded as 2 big-endian bytes) computed over the
`OutputReference` named in the `Request` redeemer's `seed` field.
(This is unrelated to `vault_state`'s `seed` parameter.) The `Request`
transaction must spend that output, guaranteeing uniqueness. Naming the
outref explicitly keeps the key stable even when a wallet's coin
selection adds extra inputs.

Each `next` field is a `QueueLink { at, key }` taking one of three
forms:

- the successor's `(inserted_at, key)` for a linked element followed by
  another node;
- `queue_end = (2^64 - 1, 0xff * 28)` at the tail of the list, sorting
  after every real position;
- `queue_unlinked = (2^32, 0x00 * 28)` on an unlinked node, never used
  in comparisons.

Storing the successor's full position in `next` lets `Admit` verify
ordering without referencing the successor UTxO, which could otherwise
be invalidated by a concurrent spend. `Request` requires `inserted_at`
to fall strictly between `2^32` and `2^64 - 1`, so no real position can
collide with either sentinel.

Every `QueueLink` encodes to the same byte width (`key` is always 28
bytes and `at` is always in `[2^32, 2^64)`). Relinking never grows the
datum, so a node funded at the ledger minimum on creation remains valid
across every subsequent relink and cannot jam the queue.

Queue datums are authenticated by the root or node token each UTxO
carries. Only `Create` and `Request` can mint those tokens, into
outputs whose address, value, and datum are validated, and every
continuation modifies only `next` and `min_utxo`.

## Settings

An optional admin governs operational settings through a
`contracts_library/settings` instance (the precompiled `settings_typed`
validator shipped in `@contracts-library/meshjs`), identified by its
Settings NFT and read as a reference input. Every settings change must
be proposed, wait `apply_delay`, and then be applied.

`VaultSettings` contains five fields:

- `deposits_paused: Bool`: halts new deposits (`Fill`) and deployments
  (`Deploy`) without affecting exits.
- `adapters: List<AdapterLimit>` (`{ adapter_hash, cap }`): narrows the
  immutable `adapters` parameter. An adapter is usable only if it
  appears in both lists, at the lower of the two caps. Entries absent
  from the immutable parameter are ignored, so a compromised admin can
  stop deployments but cannot redirect capital.
- `wind_down: Bool`: enables `WindDown` before `maturity` (see
  *Wind-down*).
- `stake_pool: PoolId`: active delegation target, initialized from the
  `stake_pool` parameter (see *Staking*).
- `operator: Credential`: active operator, initialized from the
  `operator` parameter.

The `apply_delay` timelock is symmetric: pausing deposits waits as long
as unpausing them. Making risk-reducing changes immediate would require
a library feature or custom logic (see
[`future-work.md`](future-work.md)); the practical impact is limited
because pausing never affects exits.

Admin rotation is not supported in v1. The admin credential is a fixed
parameter of the Settings script pinned by the vault's Settings NFT, so
changing admins requires deploying a new vault (unless the admin
credential is an M-of-N script managing its own signer set, which is
out of scope for v1).

The Settings validator provides a `Close` redeemer that burns the
Settings NFT immediately with no timelock, making the Settings
reference input permanently unavailable. To ensure this cannot harm
depositors:

- No exit path (`Request`, `Admit`, `Settle`, `Recall`, `Harvest`,
  `Cancel`) reads Settings.
- `Fill` and `Deploy` require Settings, so closing Settings stops
  deposits and deployments permanently.
- `WindDown` can still be triggered after `maturity` without Settings.

For this reason `maturity` is mandatory in v1: otherwise closing
Settings could strand `sponsor_locked` forever. Open-ended vaults are
deferred to [`future-work.md`](future-work.md).

When `settings` is `None`, the vault has no admin: deposits are never
paused, the creation-time `operator`, `stake_pool`, and `adapters`
apply for the vault's lifetime, and `maturity` is the sole wind-down
trigger.

## Adapters

Each external protocol is integrated through a dedicated withdraw-0
adapter script that knows the NFT authenticating that protocol's state.
Its redeemer is `AdapterCall { vault, action }`, supporting two
actions:

- `Supply { amount, receipts }` (used by `Deploy`): verifies that the
  minted `receipts` are worth at least `amount` at the protocol's rate.
- `Redeem { receipts, amount }` (used by `Recall`): verifies that the
  returned `amount` is at least what `receipts` are worth.

The adapter reads the exchange rate from the protocol's state UTxO as
it existed before the transaction. While the external protocol's own
validators enforce its accounting, the adapter prevents a transaction
builder from skimming the vault's receipts or returned funds (for
example, by supplying alongside the vault in the same transaction and
pocketing the difference).

The vault requires the adapter's withdrawal with a redeemer naming the
vault's own hash and the exact amounts reflected in its state
transition. Because the redeemer binds to a single vault hash, two
vaults cannot share one adapter invocation.

`Deploy` may use an adapter only if it is allow-listed in the
`adapters` parameter (and in Settings `adapters`, when Settings is
configured). `Recall` requires only that the vault currently holds a
position at that adapter.

An external protocol qualifies for an adapter only if:

- Positions are represented by fungible receipt tokens whose value in
  `asset` can be read from an NFT-authenticated state UTxO.
- Receipts can be held by a script address.
- Deposits and withdrawals settle atomically in the transaction that
  submits them.
- The exchange rate is derived from the protocol's own accounting
  rather than a market price. If a third party could move the rate via
  a trade, an attacker could manipulate the price and trigger a
  `Recall` to force a loss on juniors. AMM liquidity tokens do not
  qualify.

Lending pools and accounting-priced yield vaults meet these criteria.
Order- or batcher-based protocols are out of scope for v1: they would
require a "funds in flight" term in the accounting identity and would
introduce a new stall mode if the batcher stopped filling orders.

For devnet and testnet testing, the repository includes `fake_lending`
and `fake_adapter`. Each receipt is worth `claim / receipts`, and the
test pool's admin can arbitrarily lower `claim` (simulating a loss),
remove liquidity (simulating a shortage), raise both (simulating a
gain), or mint receipts. Never allow-list them on mainnet.

## Staking

In an ADA vault, staking rewards earned on the reserve are vault yield.
In non-ADA vaults, only min-UTxO lovelace is staked; `Harvest` is
refused, and all staking rewards go to the sponsor at `Close`.

`vault_stake` is the vault address's stake credential, so both the
reserve and all queue UTxOs are staked under it. Its `publish` handler
accepts only:

- stake credential registration;
- delegation to the configured pool (Settings' `stake_pool` if Settings
  is present, otherwise the `stake_pool` parameter);
- vote delegation to the predefined *Always Abstain* option;
- deregistration, only in a transaction that burns the state NFT
  (`Close`).

Its `withdraw` handler requires the state NFT to be spent in the same
transaction so that vault logic runs. The vault's shared guards then
permit staking withdrawals only during `Harvest` (which credits rewards
to tranche values) and `Close` (which pays them to the sponsor),
preventing anyone from draining rewards alongside an unrelated vault
transaction.

`Create` registers and delegates `vault_stake` in a single certificate
and records the deposit in `stake_deposit`, staking the reserve from
the first deposit. Because `vault_stake`'s hash is known in advance and
stake registration requires no witness, someone may register it before
`Create`. In that case `Create` only delegates and sets
`stake_deposit = 0`, and `Close` refuses to deregister `vault_stake` so
no one can claim another party's registration deposit. Early
registration of the other withdraw-0 script credentials is likewise
harmless.

Anyone may submit a delegation certificate targeting the configured
pool. Changing the pool requires a timelocked Settings update (or is
impossible without Settings). If the configured pool retires, rewards
stop accruing while principal remains unaffected. Vote delegation is
restricted to *Always Abstain* so no party can direct the vault's
governance weight.

`vault_stake` does not use `withdraw_zero.accept_registration` because
it must also authorize delegation and deregistration. ADA deployed into
an external protocol is staked under that protocol's stake credential.

## Parameters

All parameters are fixed at creation. Ratios are expressed as integers
in basis points (`10,000 bps = 100%`), each in `0..=10_000`. On-chain
ratio checks cross-multiply rather than divide so they are exact (for
example, `junior_value * 10_000 >= min_junior_bps * total`).

### Economics

| Parameter | Meaning |
|---|---|
| `asset` | Vault asset. Lovelace is handled as a special case. |
| `min_junior_bps` | Junior's minimum share of total tranche value before wind-down. |
| `junior_bonus_bps` | Share of senior yield redirected to junior (`0` = pure pro-rata). |
| `min_reserve_bps` | Minimum reserve floor as a share of total vault value after `Deploy`. |
| `yield_script` | Hash of the yield script (see *Yield split*). |
| `adapters` | Immutable allow-list of usable adapters: `List<AdapterEntry>`, each `{ adapter_hash, receipt, cap }`. Hashes and receipt tokens must be unique, caps must be positive, and each receipt must be a native token distinct from `asset`. |

### Timing and queue

| Parameter | Meaning |
|---|---|
| `maturity` | Timestamp after which anyone may trigger wind-down. Mandatory. |
| `junior_notice` | Minimum age of a junior withdrawal request before it can be paid (prior to wind-down). |
| `admit_delay` | Minimum age of any withdrawal request before it can be paid (typically a few minutes). |
| `max_validity_width` | Maximum validity-range width accepted on `Request`, `Fill`, `Deploy`, and `Recall`. |
| `fill_batch` | Minimum number of payable queue entries that `Fill` or `Recall` must settle when that many are ready. At least `1`, sized from execution-budget benchmarks so a gainful `Recall` fits this many payouts. |

### Operations and governance

| Parameter | Meaning |
|---|---|
| `settings` | `None` (no admin) or `Some(settings NFT)`. |
| `stake_pool` | Initial stake pool for the vault address. |
| `operator` | Credential authorized to fill orders and deploy capital (superseded by Settings' `operator` when Settings is used). |
| `max_deployed_entries` | Maximum number of adapters holding a position simultaneously; bounds the state datum size. |

### Script wiring parameter

| Parameter | Meaning |
|---|---|
| `seed` | One-shot `OutputReference` spent to mint the state NFT. |

`seed` parameterizes `vault_state`, `stake_pool` parameterizes
`vault_stake`, and `junior_bonus_bps` parameterizes `pro_rata_yield`.
The remaining parameters form `VaultParams` (see *Script wiring*).

`Create` validates `min_junior_bps` and `min_reserve_bps`, but cannot
inspect `junior_bonus_bps` or the body of `yield_script` because
`vault` knows the yield script only by hash. A misconfigured yield
script that rejects every split (such as an out-of-range
`junior_bonus_bps`) would cause every gainful `Recall` to fail and
stall exits waiting on that recall. Off-chain vault verification must
check that `yield_script` is `pro_rata_yield` applied to an in-range
`junior_bonus_bps`; off-chain script derivation refuses anything else.

Although the admin credential and `apply_delay` are parameters of the
Settings script rather than `VaultParams`, the vault still pins them:
`settings` names the Settings NFT whose policy ID is the Settings
script hash, which commits to those parameters. A different admin or
timelock produces a different NFT.

Settings authorizes the admin via
`contracts_library/authorization.is_authorized`: a key credential must
sign the transaction, while a script credential (such as a native
M-of-N multisig) must approve via a withdraw-0 withdrawal, requiring
its stake credential to be registered.

## Assets

- **State NFT.** Policy `vault_state`, asset name `state`. Minted once
  by spending `seed`. Marks the state UTxO and never leaves the vault
  address. `vault_state` permits any burn because burning requires
  spending the state UTxO, which only `Close` allows without
  continuing it.
- **Share tokens.** Policy `vault`, asset names `senior` and `junior`.
  Fungible claims on each tranche.
- **Queue root tokens.** Policy `vault`, asset name `root` followed by
  a tranche byte (`0` for senior, `1` for junior). Minted at `Create`
  to mark each queue's root UTxO.
- **Queue node tokens.** Policy `vault`, asset name `node` followed by
  the node's 28-byte key. At 32 bytes total, no node token name can
  collide with a root or share name. Minted by `Request` and burned
  when paid.
- **Genesis marker.** Policy `vault`, asset name `genesis`. Minted at
  `Create` into its own UTxO at the vault address with no datum and
  the sponsor's lovelace. `Fill` reads it as a reference input to prove
  the vault originated from `Create` (see *Script wiring*). It remains
  unspent until `Close` burns it, so the reference never goes stale.
- **Order tokens.** Policy `vault`, asset name `order`. Fungible; one
  is minted per deposit order in `PlaceOrder` and burned in `Fill` or
  `Cancel`.
- **Settings NFT.** Issued by contracts-library; marks the Settings
  UTxO read as a reference input.
- **Receipt tokens.** External protocols' fungible position tokens,
  held in the state UTxO.

Every mint or burn under the `vault` policy is validated as a whole:
the transaction must mint or burn the exact expected asset names and
quantities, with nothing extra.

## Validators

The `vault` script serves as both the vault's spend address and the
minting policy for shares, queue tokens, and order tokens under a
single script hash. Its spend and mint handlers delegate all checks to
its own withdraw handler via the withdraw-0 ("stake validator") pattern
(`contracts_library/withdraw_zero`).

The `vault` withdraw handler enforces two shared guards: only `Create`
may mint the state NFT and only `Close` may burn it, and only `Harvest`
and `Close` may withdraw from `vault_stake`. It also requires the
action's **logic script** to run with redeemer
`LogicCall { vault: own_hash, action }`:

| Logic script | Actions |
|---|---|
| `queue_logic` | `Request`, `Admit`, `Settle` |
| `order_logic` | `PlaceOrder`, `Fill`, `Cancel` |
| `lifecycle_logic` | `Create`, `WindDown`, `Release`, `Close`, `Harvest` |
| `capital_logic` | `Deploy`, `Recall` |

The transition rules are split across four logic scripts because a
single combined script exceeds Cardano's 16,384-byte transaction size
limit and could not be published on-chain. Binding `LogicCall` to both
`vault`'s hash and the action prevents a logic execution for another
vault or another action from being reused. Running a logic script on
its own authorizes nothing.

| Script / handler | Kind | Responsibility |
|---|---|---|
| `vault` spend | spend | Requires `vault` withdraw handler to run. |
| `vault` mint | mint | Requires `vault` withdraw handler to run. |
| `vault` withdraw | withdraw-0 | Enforces shared guards and invokes the action's logic script. |
| logic scripts (×4) | withdraw-0 | Enforce per-action transition rules. |
| `vault` publish | publish | `withdraw_zero.accept_registration`. |
| `vault_state` | mint | One-shot state NFT policy (see *Script wiring*). |
| `vault_stake` | stake | Vault address stake credential (see *Staking*). |
| `pro_rata_yield` | withdraw-0 | Verifies yield splits (see *Yield split*). |
| adapters | withdraw-0 | Verify protocol supply/redeem rates (see *Adapters*). |
| Settings | library | Precompiled `settings_typed` from `@contracts-library/meshjs`. |

Every transition checks the exact set of `vault` inputs, `vault`
outputs, and `vault`-policy mints so no extra UTxOs or tokens can ride
along unchecked. Script hashes are always fixed parameters, never
sourced from datums or redeemers.

Because `settings_typed` only accepts a `current` value encoded as
`Constr(0, [_])`, `VaultSettings` is wrapped in a single-field record
on-chain.

All scripts are referenced from reference UTxOs. Anyone can publish
copies of them, so no single party controls script availability. Every
withdraw-0 script except `vault_stake` uses
`withdraw_zero.accept_registration` as its `publish` handler, which
refuses deregistration (making those registration deposits permanent).
Off-chain code registers them with legacy certificates that require no
script witness.

### Script wiring

Script parameters are applied in five stages so no script's hash
depends on itself:

1. `vault_state(seed)` mints the state NFT once by spending `seed` into
   an output whose payment credential is a script whose withdraw
   handler runs in the same transaction. When minted into `vault`, this
   forces `vault`'s `Create` rules. Because an attacker could spend
   `seed` into a custom script and later send the NFT to `vault` with a
   forged datum (leaving the vault without queue roots, trapping any
   deposits), `Fill` requires the genesis marker UTxO, which only
   `Create` can mint.
2. `vault_stake(state_policy, settings, stake_pool)` locates the vault
   via the state NFT (see *Staking*).
3. `pro_rata_yield(junior_bonus_bps)` produces the `yield_script` hash.
4. `queue_logic`, `order_logic`, `lifecycle_logic`, and `capital_logic`
   are each applied to `(params, state_policy, stake_script)`.
5. `vault(state_policy, stake_script, logic)` takes the four logic
   script hashes. `Create` checks that the state output sits at exact
   address `(vault, vault_stake)`.

Scripts that `vault` references by hash (logic scripts, yield script,
and adapters) are compiled before `vault`, so they cannot take `vault`'s
hash as a parameter. Instead, they read it from a redeemer validated by
`vault` (`LogicCall`, `YieldSplit`, `AdapterCall`). This also allows a
single yield script or adapter instance to serve multiple vaults.

`vault` itself cannot double as the vault address's stake credential:
Cardano's ledger requires any non-empty reward account to be withdrawn
in full (*Governance validation* in `aiken-design-patterns`), which
would cause `vault`'s withdraw-0 checks to fail as soon as staking
rewards accrue. Hence the separate `vault_stake` script.

### State contention

All reserve funds and protocol receipts live in the single state UTxO.
Every `Fill`, `Settle`, `Deploy`, and `Recall` spends it, so at most
one of those transitions can land per block. Even so, no actor can
monopolize the state UTxO to starve exits:

- Deposits arrive as independent order UTxOs; only the operator turns
  them into state spends via `Fill`, and every `Fill` also pays the
  queue.
- `Deploy` is rejected whenever any request is payable or waiting on a
  `Recall`.
- `Recall` must make concrete progress and also pays the queue.
- `Harvest` requires positive rewards (roughly once per epoch);
  `WindDown`, `Release`, and `Close` each execute once.

A keeper running `Settle` can conflict with a pending `Fill`, forcing
the operator to rebuild it. That delays deposits, not exits.

## Min-UTxO lovelace

Min-UTxO lovelace belongs to the party that created each UTxO and is
returned when that UTxO is spent. It is never counted as reserve or
tranche value.

| UTxO | Funded by | Returned |
|---|---|---|
| Vault state | Sponsor at `Create` | At `Close` |
| Queue root | Sponsor at `Create` | At `Close` |
| Genesis marker | Sponsor at `Create` | At `Close` |
| Queue node | Requester at `Request` | With the payout |
| Deposit order | Owner at `PlaceOrder` | With the shares, or at `Cancel` |

Each UTxO records its `min_utxo` amount in its datum because Cardano's
ledger minimum tracks the changeable `coinsPerUTxOByte` protocol
parameter.

### State UTxO headroom

The state UTxO's `min_utxo` is fixed at `Create` and cannot be topped
up later. If the state UTxO outgrew its `min_utxo`, draining the
reserve could push the UTxO below the ledger minimum and block all
transitions, including exits.

To prevent this, the state UTxO size is bounded:

- `deployed` holds at most `max_deployed_entries` positions (enforced
  by `Deploy`), receipts come solely from `adapters`, and all other
  fields have fixed shapes. Sizing assumes integer values remain below
  `2^64`.
- `Create` funds `min_utxo` for the worst-case state UTxO:
  `max_deployed_entries` positions, each holding a receipt under its
  own policy with the maximum allowed token name length, plus the vault
  asset. Because validators cannot read protocol parameters, off-chain
  verification checks this funding.

Two residual risks remain:

- Any `coinsPerUTxOByte` increase above the creation-time sizing.
- Share counts growing far past `2^64` after deposits into a tranche
  whose share price has collapsed to dust. Each additional datum byte
  costs a few thousand lovelace, and initial slack absorbs small
  overruns. Beyond that, in an ADA vault the payout that would drain
  the reserve toward zero fails (stalling the final exits), while in a
  non-ADA vault the `Fill` that enlarges the datum fails (halting
  further deposits into that tranche).

### Queue UTxO top-up

Queue UTxOs need no upfront headroom. Whenever `Admit` or `Settle`
continues a root or node UTxO, the submitter may add lovelace to the
output and raise its recorded `min_utxo` by the exact same amount:

- Only lovelace may be added (never shares or the vault asset), and the
  value check stays exact against the new `min_utxo`.
- The added lovelace belongs to the UTxO's owner: a node's owner
  receives it at payout, and the sponsor receives a root's at `Close`.
- Because the ledger validates the continued output with its updated
  datum, the top-up also covers any extra bytes from encoding a larger
  `min_utxo`.

An increase in `coinsPerUTxOByte` cannot trap a node or freeze a queue,
since anyone willing to pay the difference can continue it. Off-chain
builders fund queue UTxOs at the exact ledger minimum.

## Transactions

Every transaction that spends the state UTxO must continue it at the
exact vault address `(vault, vault_stake)` with the state NFT.

### Create

Initializes a new vault and its empty queues.

**Caller:** Sponsor (anyone holding `seed`).

**Rules:**
- Spends `seed` and no `vault` input.
- Mints the state NFT, both queue root tokens, and the genesis marker,
  and nothing else under the `vault` policy.
- `VaultParams` passes `params_are_valid`.
- Produces exactly four `vault` outputs, in order: the state UTxO, the
  senior root, the junior root, and the genesis marker UTxO. Each sits
  at the exact vault address with no reference script.
- Both roots start with `next = queue_end`. The genesis UTxO holds only
  the genesis marker and lovelace, with no datum.
- Books the sponsor's initial junior commitment `c >= 0` without
  minting shares: `junior_shares = junior_value = sponsor_locked = c`.
  The state UTxO holds `c` of `asset` plus `min_utxo` lovelace.
- Starts with senior empty (`0` shares and value), `deployed` empty,
  and `wound_down = false`.
- `sponsor` passes the same address validity check as a `Request`
  owner.
- Includes one staking certificate: either registers `vault_stake` and
  delegates it to `stake_pool` and *Always Abstain* with
  `stake_deposit > 0`, or (if `vault_stake` is already registered) only
  delegates it with `stake_deposit = 0`.

### PlaceOrder

Locks a deposit in an order UTxO for the operator to fill.

**Caller:** Anyone.

**Rules:**
- Spends no `vault` input and mints exactly one order token.
- Produces one order UTxO at the exact vault address with no reference
  script and an inline datum
  `DepositOrder { owner, tranche, min_utxo, expires_at }`.
- Order value is exactly the order token, `min_utxo > 0` lovelace, and
  `amount > 0` of `asset` (in an ADA vault, `amount` is the lovelace
  above `min_utxo`).
- `owner` passes the `Request` owner address check and receives either
  the minted shares or the refund.

### Fill

Converts deposit orders into tranche shares and settles due queue
entries.

**Caller:** Operator (via `authorization.is_authorized` against
Settings' `operator`, or the `operator` parameter without Settings).

**Rules:**
- Refused if `deposits_paused` or Settings `wind_down` is set, if
  `wound_down` is true, or unless the validity range ends before
  `maturity`.
- Validity range width is at most `max_validity_width`.
- Reads the genesis marker as a reference input (see *Script wiring*).
- Spends the state UTxO, at least one order UTxO, and (when paying the
  queue) one tranche root plus the paid nodes.
- Every spent order must be unexpired: the validity range ends before
  its `expires_at`.
- Prices orders sequentially in ledger input order, each against the
  tranche balances left by the previous one:
  `shares = floor(amount * shares_T / value_T)`, which must be
  positive. A tranche with zero shares and zero value mints 1:1; a
  tranche where exactly one of the two is zero has no price and rejects
  the order.
- On the resulting balances, settles the withdrawal queue using
  `Settle`'s rules: `fill_batch` entries of a single tranche, or fewer
  only when the list ends or the next entry is not payable. Non-payable
  status must be proved with reference inputs:
  - when paying nothing: the senior root and its head (if any), or an
    empty senior root together with the junior root and its head (if
    any);
  - when stopping early: the next node in the paid tranche.
- Refused if the queue head is unpaid solely because the reserve is too
  small, allowing a `Recall` to run first.
- Produces outputs in order: the state UTxO, the paid tranche's root
  (when paying), one payout per paid entry, then one share output per
  filled order in input order. Each share output goes to the order's
  exact `owner` with no datum or reference script, holding the exact
  minted shares and at least the order's `min_utxo` lovelace.
- Mints the exact shares, burns one order token per filled order, and
  burns the paid shares and node tokens.
- If any senior shares are minted or any junior entries are paid, the
  final state must satisfy `min_junior_bps`.

**Notes:**
- The operator chooses which orders to include, while ledger input
  sorting fixes their pricing order.
- Requiring `Fill` to settle the queue prevents the operator from
  crowding out `Settle`. Bounding the validity range prevents an
  artificially early lower bound from making ready queue heads appear
  too young to pay.
- Because an illiquid protocol stops `Fill` when a head cannot be
  covered from the reserve, liquidity shortages automatically pause new
  deposits.
- Because the operator decides when to run `Fill` and can also submit
  `Harvest`, it can time its own deposits around yield realization
  better than outside users (see *Yield split*). This is a trusted
  operator capability; exits do not depend on it.

### Cancel

Returns an unfilled deposit order to its owner.

**Caller:** The order's owner (payment credential via
`authorization.is_authorized`), or anyone once the validity range
starts at or after `expires_at`.

**Rules:**
- Spends exactly one order UTxO and no other `vault` input; reads no
  vault state.
- Burns the order token.
- Produces no `vault` output. Pays the order's exact value minus the
  order token to `owner` with no reference script and an inline datum
  holding the order's `OutputReference`.

**Notes:**
- Tagging the refund output with the order's outref prevents a single
  output from satisfying simultaneous cancels of two equal orders
  across different vaults. A script `owner` must accept that datum.
- Permissionless post-expiry cancel ensures an order is always
  recoverable, even for a script owner that cannot sign.
- Because `Cancel` reads no state, it works while paused, after
  wind-down, and after `Close`.

### Request

Creates an unlinked withdrawal request node for tranche `T`.

**Caller:** Anyone holding tranche `T` shares.

**Rules:**
- Spends no `vault` input and reads nothing.
- Redeemer is `Request { tranche, seed }`. Spends `seed` to derive the
  node's unique key (see *Queue*).
- Mints the exact node token.
- Produces one `vault` output: an unlinked node of tranche `T` at the
  exact vault address with no reference script, `next = queue_unlinked`,
  and at least one share of tranche `T`.
- `inserted_at` equals the validity range's upper bound, and the
  validity range width is at most `max_validity_width`.
- The owner address must be payable so it cannot permanently jam the
  queue:
  - payment and stake credential hashes are 28 bytes;
  - the stake credential is absent or inline (not a pointer);
  - the payment credential is not `vault` (otherwise payout would
    create a second vault output, which `Settle` rejects).

**Notes:**
- Using the validity upper bound ensures `inserted_at` is never earlier
  than real time, preventing backdating (*Validity Range Normalization*
  in `aiken-design-patterns`).
- There is no minimum share amount beyond 1 share (see *Queue
  ordering* for spam bounds).
- Requests cannot be cancelled in v1.

### Admit

Splices a sorted run of unlinked nodes into tranche `T`'s queue after
an existing anchor.

**Caller:** Anyone.

**Rules:**
- Allowed in any vault state.
- Spends one **anchor** `A` (tranche `T`'s root or a linked node of
  `T`, identified as the sole input with `next != queue_unlinked`) and
  `k >= 1` unlinked nodes of `T`, each carrying its token. Spends no
  other `vault` input and reads nothing.
- Positions must increase strictly:
  `pos(A) < pos(n1) < ... < pos(nk) < A.next` (with the root sorting
  first and `queue_end` sorting last).
- Produces `vault` outputs in order: `A`, then `n1 .. nk`, with no
  other `vault` outputs and no mint or burn. Each output matches its
  input by token (since the ledger sorts inputs) and continues at the
  same address and value, changing only `next` and an optional lovelace
  top-up (see *Queue UTxO top-up*).
- Writes exact position links: `A.next = pos(n1)`,
  `n_i.next = pos(n_{i+1})`, and `nk.next = old A.next`.

**Notes:**
- Rejecting unlinked anchors keeps every linked node reachable from its
  root, an invariant `Settle` relies on.
- Exact links are required so a later `Admit` cannot splice a node out
  of order.
- The maximum batch size `k` is set from execution-budget benchmarks.

### Settle

Pays the first `k >= 1` linked nodes in tranche `T`'s queue from the
reserve.

**Caller:** Anyone.

**Rules:**
- Redeemer is `Settle { tranche }`. Paying junior nodes requires the
  senior queue to be empty, proved by referencing the senior root with
  `next = queue_end`.
- Spends the state UTxO, tranche `T`'s root, and the exact `k` nodes
  reached by following links from the root (verifying each link matches
  the reached node's exact position), with no other `vault` input.
- Each paid node is at least `admit_delay` old: the validity range's
  lower bound is at least `inserted_at + admit_delay`.
- Before wind-down, each paid junior node must also satisfy:
  - validity lower bound is at least `inserted_at + junior_notice`;
  - the final state satisfies
    `junior_value * 10_000 >= min_junior_bps * total`.
- Prices entries sequentially, each at the balances left by the
  previous entry: `amount = floor(shares * value_T / shares_T)`.
  Payouts draw from the reserve only.
- Outputs are positional: `outputs[0]` is the state UTxO, `outputs[1]`
  is the continued root, and `outputs[2 + i]` pays the `i`-th node.
- Each payout goes to the entry's exact `owner` with no datum or
  reference script, holding exact `amount` of `asset` and at least the
  entry's `min_utxo` lovelace.
- The root continues at the same address and value (plus an optional
  top-up), with `next` set to the last paid node's `next`.
- Burns the exact paid shares and node tokens.

**Notes:**
- Because paying juniors can only lower junior's ratio, checking
  `min_junior_bps` on the final state covers the whole batch.
- Before wind-down, a junior head still inside its notice period holds
  up junior entries behind it. Because `inserted_at` is the `Request`
  upper bound, a junior waits at least until that time even when
  `junior_notice = 0`.
- Positional outputs prevent one output from satisfying two entries.
  Allowing the settler to add lovelace to a payout prevents a
  min-UTxO increase from making tiny payouts unpayable.
- Entries are paid in full or not at all; if the reserve cannot cover
  the head, settlement stops until a `Recall` replenishes the reserve.
  Partial payment is omitted in v1 to avoid continuing-node complexity,
  at the cost of letting one large head block entries behind it.
- The maximum batch size `k` is set from execution-budget benchmarks.

### Deploy

Moves reserve capital into an allow-listed adapter's protocol in
exchange for receipt tokens.

**Caller:** Operator (authorized as in `Fill`).

**Rules:**
- Requires deposits to be open: not paused, not wound down, validity
  range ends before `maturity`, and Settings `wind_down` is false.
- Validity range width is at most `max_validity_width`.
- Refused while any withdrawal request is payable or waiting on a
  `Recall`, proved with reference inputs as in `Fill`.
- Uses an adapter listed in the `adapters` parameter (and in Settings
  `adapters`, when Settings is configured) and invokes its `Supply`
  action (see *Adapters*).
- Adds `amount` to the position's principal and the returned receipts
  to its receipt balance; leaves all other state fields unchanged.
- Keeps the position's principal within the effective cap (the
  parameter cap, or the lower of the parameter and Settings caps).
- Keeps the number of entries in `deployed` at or below
  `max_deployed_entries`.
- Leaves the reserve above its floor:
  `reserve * 10_000 >= min_reserve_bps * total`.

### Recall

Redeems `r` of a deployed position's `R` receipts back into the reserve
and settles due queue entries.

**Caller:** Anyone.

**Rules:**
- Allowed when the vault is wound down, when the reserve is below
  `min_reserve_bps`, or when the queue head (senior, or junior if the
  senior queue is empty) is otherwise payable (past `admit_delay`, and
  for a junior head before wind-down, past `junior_notice` and within
  `min_junior_bps`) and requires more than the current reserve.
- Validity range width is at most `max_validity_width`.
- May target any adapter currently in `deployed`, even one removed from
  Settings, in any order. Reads no Settings. Invokes the adapter's
  `Redeem` action (see *Adapters*).
- Must make progress: either redeems the entire position (`r = R`),
  pays at least one queue entry, or restores a broken reserve floor.
- Retires `floor(principal * r / R)` of principal (or the full
  principal when `r = R`). If the returned amount exceeds retired
  principal, the gain is split via the yield script; if it falls short,
  the loss is deducted from `junior_value` first, then `senior_value`.
- After updating tranche balances, pays the queue by `Fill`'s rules.
  Unlike `Fill`, an entry the reserve still cannot cover counts as not
  payable.
- Produces outputs in order: the state UTxO, the paid tranche's root
  (when paying), and one payout per paid entry.

**Notes:**
- Allowing recalls in any order keeps an illiquid protocol from
  blocking recalls from liquid ones.
- Requiring progress prevents someone from redeeming one receipt per
  block to hog the state UTxO.
- If the reserve still cannot cover the queue head after a recall, the
  vault stalls while preserving queue order and resumes once protocol
  liquidity returns.
- Known v1 limits:
  - A recall that neither empties the position, restores the reserve
    floor, nor pays an entry is rejected even if the protocol has no
    more liquidity available. If liquidity trickles in below the head's
    shortfall and outside users claim it first, exits wait.
  - A recall may redeem more than the immediate shortfall, forfeiting
    yield or realizing losses earlier; the operator can redeploy excess
    reserve.
  - Whoever triggers a recall chooses when a loss is realized within
    these rules; juniors cannot avoid that timing.

### Harvest

Credits accrued `vault_stake` rewards to the tranches.

**Caller:** Anyone (ADA vaults only).

**Rules:**
- Spends the state UTxO and produces it as the sole `vault` output.
- Withdraws the full reward balance `R > 0` from `vault_stake` (Cardano
  requires full withdrawal).
- Changes only `senior_value` and `junior_value`: neither decreases,
  and their sum increases by `R`.
- Runs the yield script to determine the split. A tranche with no
  shares receives nothing; if neither tranche has shares, `Harvest` is
  refused and the rewards wait.
- Performs no mint or burn and reads no Settings.

**Notes:** Staking rewards arrive roughly two epochs after they are
earned, so late depositors share in some prior-epoch rewards. Keepers
harvest every epoch to keep that dilution small.

### Wind-down

Once wind-down begins, new deposits and deployments stop permanently.
Keepers recall all deployed positions, release any sponsor lock, settle
all remaining senior and junior requests (without the junior floor or
notice period), and close the vault.

#### WindDown

Permanently switches the vault into wind-down mode.

**Caller:** Anyone.

**Rules:**
- Allowed once the validity range lies entirely after `maturity`
  (reading no Settings), or while Settings has `wind_down` set.
- Requires `wound_down` to be `false`, sets it to `true`, and changes
  no other field.

**Notes:** Because the maturity path does not read Settings, closing
Settings cannot prevent wind-down.

#### Release

Mints the sponsor's locked junior shares once all external risk is
gone.

**Caller:** Anyone.

**Rules:**
- Allowed only when `wound_down` is true, `deployed` is empty, and
  `sponsor_locked > 0`.
- Mints `sponsor_locked` junior shares and sets `sponsor_locked = 0`.
  No other state field changes (`junior_shares` already includes the
  locked amount).
- Produces outputs in order: the state UTxO, then an output sending the
  exact minted shares to `sponsor` with no datum.

**Notes:** Once `deployed` is empty, no further loss can occur, so the
lock is no longer needed. The sponsor exits through the withdrawal
queue like any other junior depositor rather than jumping ahead of
waiting seniors.

#### Close

Tears down an empty, wound-down vault and returns the sponsor's
deposits.

**Caller:** Anyone.

**Rules:**
- Allowed only when `wound_down` is true and every balance is zero:
  `senior_shares`, `junior_shares`, `senior_value`, `junior_value`,
  `sponsor_locked`, and `deployed`.
- Spends the state UTxO, both queue roots (each with
  `next = queue_end`), and the genesis marker UTxO. Produces no `vault`
  output.
- Burns the state NFT, both root tokens, and the genesis marker.
- Withdraws the remaining reward balance `R` (possibly `0`) from
  `vault_stake`.
- Deregisters `vault_stake` if and only if `stake_deposit > 0`.
- `outputs[0]` pays `sponsor` at least the sum of lovelace from the
  spent `vault` inputs plus `R` plus `stake_deposit`, with no native
  tokens and an inline datum holding the state policy ID.

**Notes:**
- Empty queues alone are not enough to close: shares still sitting in
  wallets or unlinked requests remain valid claims.
- Requiring the `vault_stake` withdrawal prevents closing the vault
  with stranded rewards.
- Tagging `outputs[0]` with the state policy ID prevents one output
  from satisfying simultaneous `Close` transactions for two vaults
  sharing a sponsor. A script `sponsor` must accept that datum.
- If any shareholder never redeems, the vault never closes and the
  sponsor's min-UTxO ADA stays locked, while the shareholder's claim
  remains redeemable indefinitely.

## Invariants

1. **Conservation.** The accounting identity holds after every
   transaction, counting reward withdrawals as inflows.
2. **Authenticated state.** Exactly one state UTxO exists, carrying the
   state NFT at the exact vault address.
3. **Queue order.** Among linked entries:
   - a senior entry is paid only after every earlier senior entry;
   - a junior entry is paid only while the senior queue is empty and
     after every earlier junior entry;
   - every paid entry is at least `admit_delay` old.

   Entries left unlinked longer than `admit_delay` can be overtaken.
4. **Exact payout.** Each queue entry pays its owner exactly once and
   burns its exact shares.
5. **Loss order.** Losses reduce `junior_value` to zero before touching
   `senior_value`.
6. **Junior floor.** Before wind-down, no senior deposit or junior
   payout violates `min_junior_bps`.
7. **Admin bound.** Nothing authorized solely by the admin modifies
   tranche values, shares, or `deployed`, nor directs funds outside the
   immutable `adapters` allow-list or above its caps.
8. **Exits never paused.** `Request`, `Admit`, `Settle`, `Recall`,
   `Harvest`, and `Cancel` never read `deposits_paused` and never
   require the Settings reference input. No actor can keep `Settle` off
   the state UTxO.
9. **Capped deployment.** Every adapter's effective cap and
   `min_reserve_bps` hold after every `Deploy`.
10. **Rounding.** Every division rounds in the vault's favour.

## Library usage

| Module | Used | Notes |
|---|---|---|
| `contracts_library/settings` | yes | |
| `contracts_library/authorization` | yes | Settings admin, operator, and `Cancel` owner. |
| `contracts_library/withdraw_zero` | yes | Not used for `vault_stake`, which must accept delegation and deregistration. |
| `contracts_library/upgradeability` | no | Variants are new instances by design. |
| one-shot mint (`vault_state`) | ours | No one-shot policy helper in contracts-library. |
| linked list (`aiken-design-patterns`) | no | Nodes carry shares under `vault` and `Settle` pays in batches. |
| `contracts_library/dao` | no | No governance token or DAO. |

