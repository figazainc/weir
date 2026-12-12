# Weir vault protocol

> **Status: draft.**

## Overview

Weir is a structured-finance vault on Cardano. It pools depositors'
funds, earns yield on them, and splits yield and losses between two
classes of depositor. Junior capital absorbs losses first, protecting
senior capital, and withdrawals are paid in a fixed order that no
admin can change.

Depositors choose a tranche:

- **senior**: protected by junior capital;
- **junior**: absorbs losses first, in exchange for a yield bonus.

Part of the capital stays in the vault as a **reserve**. The rest is
deployed into allow-listed on-chain protocols through **adapters**.

Withdrawals go through a queue:

- all senior requests are paid before any junior request;
- within a tranche, requests are paid in the order they were made.

Both rules assume each request is linked into the queue within
`admit_delay` of being made. A request linked later can be overtaken;
see *Queue ordering*.

Anyone can process the queue. An optional admin, through a
contracts-library Settings instance, can tune the vault but never move
funds.

## Design principles

1. **Exits are never blocked.** No admin action, pause or setting
   stops the queue, recalls or withdrawals.
2. **The admin never touches funds.** The admin cannot move assets,
   mint shares or change tranche balances. The adapters funds can go
   to are fixed at creation; the admin can only narrow that set.
3. **Variants are new instances, not upgrades.** Yield rules, exit
   rules and the asset are fixed at creation. Users move to a new
   variant by withdrawing and depositing again.

## Actors

| Actor | Role |
|---|---|
| Senior depositor | Deposits through an order, withdraws through the queue. Paid before any junior; loses money only once junior value is gone. |
| Junior depositor | As senior, but absorbs losses first and earns `junior_bonus_bps` of senior's yield. Before wind-down, a withdrawal waits `junior_notice` and must keep junior above `min_junior_bps` of the vault. |
| Sponsor | Creates the vault and funds its UTxOs' minimum ADA. May commit junior capital, locked until wind-down. Gets the minimum ADA, stake deposit and last rewards back at Close. |
| Operator | Fills deposit orders (Fill) and moves reserve into protocols (Deploy). Cannot hold up exits: every Fill also pays due withdrawals, and Deploy is refused while any are due. |
| Admin (optional, M-of-N) | Changes settings through a timelock: pause deposits, narrow adapters, change the stake pool or operator, start wind-down. |
| Keeper (anyone) | Runs the permissionless transactions: Admit, Settle, Recall, Harvest, WindDown, Release and Close. |

## Parameters

Fixed at creation.

| Parameter            | Meaning                                             |
|----------------------|-----------------------------------------------------|
| `asset`              | Vault asset. Lovelace is a special case.            |
| `min_junior_bps`     | Junior's minimum share of total tranche value.      |
| `junior_bonus_bps`   | Share of senior yield moved to junior. 0 = pro-rata. |
| `min_reserve_bps`    | Reserve floor as a share of total vault value.      |
| `yield_script`       | Hash of the yield script. See *Yield split*.        |
| `adapters`           | The only adapters ever usable: `List<AdapterEntry>`, each `{ adapter_hash, receipt, cap }`. Hashes and receipt tokens are unique, caps > 0, and a receipt is a native token other than `asset`. |
| `settings`           | `None` (no admin) or `Some(settings NFT)`.          |
| `stake_pool`         | Initial pool for the reserve's stake.               |
| `maturity`           | Time after which anyone can start wind-down. Mandatory. |
| `junior_notice`      | How long a junior request waits before it can be paid. |
| `max_validity_width` | Widest validity range accepted on Request, Fill, Deploy and Recall. |
| `admit_delay`        | Minimum age of a request before it can be paid. A few minutes. |
| `max_deployed_entries` | Most adapters holding a position at once. Bounds the state datum. |
| `operator`           | Credential that fills orders. Replaced by Settings' `operator` when there is a Settings instance. |
| `fill_batch`         | Requests a Fill or Recall must pay when that many are payable. At least 1. Set from execution-budget benchmarks: a Recall with a gain must fit this many payouts. |
| `seed`               | One-shot `OutputReference` for the state NFT.       |

`seed` is a parameter of `vault_state`, `stake_pool` of
`vault_stake`, and `junior_bonus_bps` of the yield script. The rest
form `vault`'s `VaultParams` (see *Script wiring*).

Ratios are integers in basis points (10,000 bps = 100%), each in
`0..=10_000`. Checks cross-multiply instead of dividing, so they are
exact: `junior_value * 10_000 >= min_junior_bps * total`.

Create checks `min_junior_bps` and `min_reserve_bps`. It cannot check
`junior_bonus_bps` or `yield_script`, since `vault` knows the yield
script only by hash. A yield script that rejects every split (for
instance, `junior_bonus_bps` out of range) makes every gainful Recall
fail, and exits waiting on a Recall stall. So both are checked when
the vault is verified: `yield_script` must be `pro_rata_yield`
applied to an in-range `junior_bonus_bps`. Off-chain script
derivation refuses anything else.

The admin credential and the timelock (`apply_delay`) are parameters
of the Settings instance, not of the vault, but the vault still pins
them. Its `settings` parameter names the Settings NFT, whose policy
id is the Settings script's hash, which covers that script's
parameters. A different admin or timelock means a different NFT.

Settings authorises the admin with
`contracts_library/authorization.is_authorized`: a key credential
must sign; a script credential (native M-of-N multisig) must approve
through a withdraw-0 withdrawal, so its stake credential must be
registered.

## Assets

- **State NFT.** Policy `vault_state`, name `state`. Minted once, from
  `seed`; marks the state UTxO. Never leaves the vault address.
  `vault_state` accepts any burn of it, since burning needs its UTxO
  spent and only Close allows that.
- **Share tokens.** Policy `vault`, names `senior` and `junior`.
  Fungible.
- **Queue root tokens.** Policy `vault`, name `root` plus a tranche
  byte (0 senior, 1 junior). One per tranche, minted by Create. Mark
  each queue's root.
- **Queue node tokens.** Policy `vault`, name `node` plus the node's
  28-byte key. At 32 bytes, no node name can equal a root or share
  name. One per pending request, minted by Request, burned when paid.
- **Genesis marker.** Policy `vault`, name `genesis`. Minted by Create
  into its own UTxO at the vault address, with no datum and the
  sponsor's lovelace. Fill reads it to prove the vault came from
  Create (see *Script wiring*). It does not move until Close burns it,
  so the reference never goes stale.
- **Order tokens.** Policy `vault`, name `order`. Fungible, one per
  deposit order. Minted by PlaceOrder, burned by Fill or Cancel.
- **Settings NFT.** From contracts-library. Marks the Settings UTxO,
  which the vault reads as a reference input.
- **Receipt tokens.** A protocol's fungible claim on its pool. The
  vault keeps each position as receipts in the state UTxO.

Every mint or burn under the `vault` policy is checked as a whole:
the exact set of names and quantities.

## Settings

The vault reads a `contracts_library/settings` instance (the
precompiled `settings_typed` from `@contracts-library/meshjs`) by its
NFT. Every change is proposed, waits `apply_delay`, then applies.

`settings_typed` only accepts a `current` value shaped
`Constr(0, [_])`, so `VaultSettings` is wrapped in a single-field
record. Its fields:

- `deposits_paused: Bool`. Blocks deposits and deployments only.
- `adapters: List<AdapterLimit>`, each `{ adapter_hash, cap }`.
  Narrows the `adapters` parameter: an adapter is usable only if it is
  in both lists, at the lower cap. Entries not in the parameter are
  ignored, so a compromised admin can stop deployments but not
  redirect funds.
- `wind_down: Bool`. Read by WindDown; see *Wind-down*.
- `stake_pool: PoolId`. Starts as the `stake_pool` parameter. See
  *Staking*.
- `operator: Credential`. Starts as the `operator` parameter.

The delay is symmetric: pausing waits as long as unpausing. Making
risk-reducing changes immediate needs a library feature or logic of
our own; see [`future-work.md`](future-work.md). The cost is limited
because a pause never blocks exits.

Admin rotation is not supported in v1. The admin credentials are
parameters of the Settings instance, which the vault pins, so rotating
means a new vault. An M-of-N script that manages its own signer set
could rotate within the credential; that is out of scope for v1.

**Settings `Close`.** Settings has a `Close` redeemer that burns the
NFT immediately, with no delay. The Settings reference input can then
never be supplied again, so:

- no exit path (Request, Admit, Settle, Recall, Harvest, Cancel)
  requires it;
- Fill and Deploy require it, so `Close` stops them for good;
- wind-down can no longer be triggered through Settings, only at
  `maturity`. Until then the vault takes no deposits, and exits keep
  working.

`maturity` is mandatory so that `Close` cannot strand the sponsor
lock. Open-ended vaults are future work.

When `settings` is `None` there is no admin: deposits are never
paused, the `operator` and `adapters` parameters apply for the
vault's life, and `maturity` is the only wind-down trigger.

## Vault state

The state UTxO sits at the exact vault address (payment `vault`,
stake `vault_stake`) with the state NFT and an inline `VaultState`
datum (`on-chain/lib/weir/types.ak`):

- `senior_shares`, `junior_shares`: shares outstanding per tranche.
  `junior_shares` includes `sponsor_locked`.
- `senior_value`, `junior_value`: book value per tranche, in `asset`.
- `deployed: Pairs<ScriptHash, Position>`: each adapter's position,
  `{ principal, receipts }`. Principal is at cost; losses count when
  realised. New positions are appended.
- `sponsor: Address`: receives the sponsor lock at Release, and the
  sponsor's lovelace, `stake_deposit` and last rewards at Close.
- `sponsor_locked: Int`: junior shares booked to the sponsor but not
  yet minted, so none can leave early.
- `min_utxo: Int`: the sponsor's lovelace in the state UTxO.
- `stake_deposit: Int`: what the sponsor paid to register
  `vault_stake` at Create, or 0 if someone else registered it. The
  ledger does not expose the refund amount, so Close reads it here.
- `wound_down: Bool`.

Share price per tranche is `value / shares`. Every division rounds in
the vault's favour.

### Accounting identity

Every transaction keeps:

```
senior_value + junior_value == reserve + sum(deployed)
```

`sum(deployed)` sums principal. `reserve` is the vault asset in the
state UTxO, excluding `min_utxo`. The state UTxO's value must be
exactly: the state NFT, each position's receipts, `min_utxo` lovelace,
and `senior_value + junior_value - sum(deployed)` of `asset`. Checking
that value enforces the identity and rejects stray tokens.

### State contention

The reserve and receipts live only in the state UTxO, so every Fill,
payout, Deploy and Recall spends it, and only one can land per block.
No actor can use that to keep exits out:

- deposits go through orders, which touch no shared UTxO; only the
  operator turns them into state spends, and every Fill also pays the
  queue;
- Deploy is refused while any request is payable or waiting on a
  Recall;
- Recall must make progress and also pays the queue;
- Harvest needs rewards above zero, about once an epoch; WindDown,
  Release and Close happen once.

A keeper running Settle can make a pending Fill fail and need
rebuilding. That delays deposits, not exits.

## Min-UTxO lovelace

Min-UTxO lovelace belongs to whoever created the UTxO and goes back to
them when it is spent. It is never part of the reserve or of tranche
values.

| UTxO             | Funded by              | Returned                      |
|------------------|------------------------|-------------------------------|
| Vault state      | Sponsor, at Create     | At Close                      |
| Queue root       | Sponsor, at Create     | At Close                      |
| Genesis marker   | Sponsor, at Create     | At Close                      |
| Queue node       | Requester              | With the payout               |
| Deposit order    | Owner                  | With the shares, or on Cancel |

Each UTxO records its amount in its datum, because the ledger minimum
follows a protocol parameter that can change.

### State UTxO headroom

The state's `min_utxo` is fixed at Create and cannot be topped up. If
the state UTxO outgrew it, it could fall below the ledger minimum as
the reserve drains, and every transition, exits included, would fail.
The datum and value grow with positions, so:

- the state UTxO is bounded: `deployed` holds at most
  `max_deployed_entries` entries (enforced by Deploy), receipts come
  only from the `adapters` parameter, and every other field has a
  fixed shape. Sizing assumes integers stay below 2^64;
- Create funds `min_utxo` for the largest state UTxO, plus a margin
  chosen at creation (default 0): `max_deployed_entries` positions,
  each a receipt under its own policy with the longest allowed name,
  plus the vault asset. Scripts cannot read protocol parameters, so
  this is checked when the vault is verified.

Residual risk:

- a rise in `coinsPerUTxOByte` larger than the margin;
- share totals far above 2^64, possible after deposits into a tranche
  whose price has collapsed to dust. Each extra datum byte costs a few
  thousand lovelace, and the sizing's slack absorbs small overruns.
  Past that, in an ADA vault the payout that would leave the reserve
  near zero fails, so the last exits wait; in other vaults the Fill
  that grows the datum fails, so deposits into that tranche stop.

### Queue UTxO top-up

Queue UTxOs need no margin. Whenever Admit or Settle continues a root
or node, the submitter may add lovelace to it and raise its recorded
`min_utxo` by the same amount:

- lovelace only, never shares or the vault asset; the value check
  stays exact against the new `min_utxo`;
- the lovelace belongs to the element: a node's owner gets it with the
  payout, the sponsor gets a root's at Close;
- the ledger checks the continued output with its datum, so the
  top-up also covers a datum grown by a wider `min_utxo`.

A rise in `coinsPerUTxOByte` therefore never traps a node or freezes a
queue: anyone willing to pay can continue it. Off-chain code funds
queue UTxOs at the exact minimum.

## Queue

Each tranche has a linked list of UTxOs at the exact vault address,
sorted by request time. A Request creates a node without touching any
shared UTxO, so no one can block it. A separate, permissionless Admit
links the node into the list at the place its timestamp fixes.

Terms: a **node** is the queue UTxO; its **entry** is the request it
carries (owner, shares, time). Each queue starts at a **root**.

### Elements

Each queue UTxO has an inline `QueueElement` datum:

- **Root** (`QueueRoot { tranche, min_utxo, next }`): holds exactly its
  root token and `min_utxo` lovelace. Sorts before every node.
- **Node** (`QueueNode { key, entry, next }`): holds exactly its node
  token, `entry.shares` shares of the tranche and `entry.min_utxo`
  lovelace. `entry` (`QueueEntry`) holds the owner's full payout
  address, the tranche, the shares, `inserted_at` and `min_utxo`.

A node is **unlinked** from Request until Admit links it, then
**linked** until it is paid.

**Position.** A node's position is `(inserted_at, key)`, compared
lexicographically. Keys are unique, so the order is strict.

**Key.** `blake2b_224(tx_id ++ output_index as 2 big-endian bytes)` of
the outref named in the Request redeemer's `seed` field, which the
Request must spend. (This is unrelated to the `seed` parameter of
`vault_state`.) An outref is spent once, so keys are unique. Naming
it, rather than using the first input, keeps the key stable when a
wallet's coin selection adds inputs.

**Link.** `next` is a `QueueLink { at, key }`:

- the next node's position, for a linked node with a successor;
- `queue_end = (2^64 - 1, 0xff * 28)` at the tail; it sorts after
  every position;
- `queue_unlinked = (2^32, 0x00 * 28)` on a node not yet admitted; it
  is never compared.

The link holds the successor's position, not just its key, so Admit
can check order without reading the successor (a read could be
invalidated by a concurrent spend). A Request's time must be strictly
between `2^32` and `2^64 - 1`, so no real position equals a marker.

**Link width.** Every link encodes to the same size: `key` is 28
bytes and `at` is in `[2^32, 2^64)`, which real timestamps and both
markers satisfy. Relinking keeps a UTxO's value, so if it could grow
the datum, a node funded for a short link could not be continued, and
one cheap Request could block the queue. With a fixed width, the
ledger's min-UTxO check at creation covers every later relink.

**Authenticity.** A queue UTxO's datum is trusted because the UTxO
holds its own root or node token. Only Create and Request mint them,
into outputs whose address, value and datum are checked, and every
continuation changes only the link and `min_utxo`.

### Queue ordering

- **Joining cannot be blocked.** Request spends no vault UTxO and
  reads nothing.
- **Races cannot reorder.** Admit places a node by its position, not
  by when it is linked. Losing a race only delays the link.
- **Races end.** Admit spends the node's predecessor P. Others can
  keep changing P only by linking nodes that sort between P and its
  successor. Timestamps cannot be backdated, so once the node's own
  `inserted_at` and the validity width of competing requests have
  passed, P changes only finitely often.
- **Withholding.** Whoever links can leave other nodes unlinked and
  link their own. So a node is paid only once it is `admit_delay` old,
  giving its owner time to link it. A node left unlinked longer (owner
  offline, no keeper) can be overtaken by later requests, and an
  unlinked senior node can let juniors be paid first. Once linked it
  takes its sorted place, so it is delayed, never lost.
- **Narrow windows sort earlier.** `inserted_at` is the Request's
  validity upper bound, so a later request with a narrower window can
  sort first. Wallets should use narrow windows.
- **Ties** within a timestamp are broken by key. A requester can grind
  keys to win a tie; this only reorders requests with the same
  timestamp.
- **Spam.** There is no minimum request, so holdings can be split into
  one-share entries. Unlinked spam does nothing. Linked spam delays
  the requests behind it by about (entries / batch size) blocks; it
  cannot block an exit, lose an entry or reorder older entries. Each
  entry costs fees plus min-UTxO lovelace, returned at payout. Combined
  with withholding, an attacker can link a burst of earlier-timestamped
  dust ahead of a waiting entry; the delay bound is the same.
- **Min-UTxO rises** do not trap nodes: Admit can top up the nodes it
  continues (see *Queue UTxO top-up*). Whoever links pays; an owner
  linking their own node gets it back at payout.

Every exit therefore waits at least `admit_delay` and needs a second
transaction, Admit, from a keeper or the owner.

The aiken-design-patterns linked list is not used: its elements hold
only lovelace and one list token, so a node could not hold shares
under the same `vault` policy, and it removes one node per
transaction, which rules out batch settlement.

## Validators

The `vault` script is the spend address and the policy for shares,
queue tokens and order tokens, all under one hash. Its spend and mint
handlers only require its withdraw handler to run (contracts-library
`withdraw_zero`, aiken-design-patterns *Stake Validator*). The
withdraw handler checks the shared guards and requires the action's
**logic script** to run with redeemer
`LogicCall { vault: own hash, action }`:

| Logic script      | Actions                                   |
|-------------------|-------------------------------------------|
| `queue_logic`     | Request, Admit, Settle                    |
| `order_logic`     | PlaceOrder, Fill, Cancel                  |
| `lifecycle_logic` | Create, WindDown, Release, Close, Harvest |
| `capital_logic`   | Deploy, Recall                            |

The rules are split into four scripts because one script holding all
of them exceeds the ledger's 16,384-byte transaction size limit, so it
could not be published. Binding the redeemer to `vault`'s hash and the
action stops a logic run for another vault or action from counting. A
logic run alone authorises nothing.

The shared guards: only Create mints the state NFT and only Close
burns it; only Harvest and Close may withdraw from `vault_stake`.

| Script / handler     | Kind       | Rule                                     |
|----------------------|------------|------------------------------------------|
| `vault` spend        | spend      | Own withdraw handler runs.               |
| `vault` mint         | mint       | Own withdraw handler runs.               |
| `vault` withdraw     | withdraw-0 | Guards; the action's logic script runs.  |
| logic scripts        | withdraw-0 | The transitions below, by group.         |
| `vault` publish      | publish    | `withdraw_zero.accept_registration`.     |
| `vault_state`        | mint       | One-shot state NFT. See *Script wiring*. |
| `vault_stake`        | stake      | Vault address stake credential. See *Staking*. |
| `pro_rata_yield`     | withdraw-0 | Splits booked yield. See *Yield split*.  |
| adapters             | withdraw-0 | Check a conversion is fair. See *Adapters*. |
| Settings             | library    | Precompiled in `@contracts-library/meshjs`. |

Each transition requires an exact set of `vault` inputs, `vault`
outputs and `vault`-policy mints, so nothing rides along unchecked.
Script hashes are always fixed parameters, never read from a datum or
redeemer.

Scripts are used from reference UTxOs. Anyone can publish them again,
so no party controls their availability.

Every withdraw-0 script except `vault_stake` uses
`withdraw_zero.accept_registration` as its `publish` handler, which
refuses deregistration, so those deposits are never refunded.
Off-chain code registers them with the legacy certificate, which needs
no witness.

### Script wiring

Parameters are applied in this order, so no script needs a hash that
depends on its own:

1. `vault_state(seed)`. Mints the state NFT once, by spending `seed`,
   into an output whose payment credential is a script whose withdraw
   handler runs in the same transaction. Minted into a `vault` UTxO,
   this forces `vault`'s Create checks. It does not prevent forgery on
   its own: whoever spends `seed` can mint the NFT into a script of
   their own and later send it to the vault address with any datum,
   since creating an output runs no script. Such a state has no queue
   roots, so deposits into it could never exit. Fill therefore
   requires the genesis marker, which only Create mints.
2. `vault_stake(state_policy, settings, stake_pool)`. Finds the vault
   through the state NFT (see *Staking*).
3. `pro_rata_yield(junior_bonus_bps)`. Its hash is the `yield_script`
   parameter.
4. `queue_logic`, `order_logic`, `lifecycle_logic`, `capital_logic`,
   each `(params, state_policy, stake_script)`.
5. `vault(state_policy, stake_script, logic)`, where `logic` holds the
   four logic hashes. Create checks that the state output is at
   exactly (`vault`, `vault_stake`).

Scripts that `vault` names by hash (logic scripts, yield script,
adapters) are applied before it, so they cannot take its hash as a
parameter. They learn it from a redeemer the vault checks:
`LogicCall`, `YieldSplit`, `AdapterCall`. The yield script and
adapters can therefore serve many vaults.

`vault` cannot also be the address's stake credential: a non-empty
reward account must be withdrawn in full (aiken-design-patterns
README, *Governance validation*), so its withdraw-0 would fail once
rewards accrue. Hence the separate `vault_stake`.

### Staking

In an ADA vault, staking rewards on the reserve are vault yield. In
other vaults only min-UTxO lovelace is staked; Harvest is refused and
all rewards go to the sponsor at Close.

`vault_stake` is the vault address's stake credential, so the reserve
and queue UTxOs are staked. Its `publish` handler accepts only:

- registration;
- delegation to the configured pool (the Settings `stake_pool` if
  there is a Settings instance, else the parameter);
- vote delegation to the predefined *Always Abstain* option;
- deregistration, only in a transaction that burns the state NFT
  (Close).

Its `withdraw` handler requires the state NFT to be spent in the same
transaction, so the vault logic runs. The shared guards then allow
the withdrawal only in Harvest, which books it as yield, and Close,
which pays it to the sponsor. Otherwise anyone building a vault
transaction could take the rewards.

Create registers `vault_stake` and delegates it in one certificate,
recording the deposit in `stake_deposit`, so the reserve is staked
from the first deposit. Registration needs no witness, so someone may
have registered `vault_stake` before Create (its hash is known in
advance). Create then only delegates and records 0. That deposit is
not the sponsor's: Close refuses to deregister in that case, so no one
can take its refund. Registering the other withdraw-0 credentials
early is likewise harmless.

Delegation can only target the configured pool, so letting anyone
submit it is harmless. Changing the pool is a Settings change, so it
is timelocked, and without an admin the pool is fixed for life. If the
pool retires, rewards stop; principal is unaffected. Vote delegation
is fixed to Always Abstain, so no one directs the vault's governance
weight.

`withdraw_zero.accept_registration` is not used here because this
credential must also accept delegation and deregistration.

ADA deployed to a protocol is staked under that protocol's
credential.

### Adapters

An adapter is a withdraw-0 script for one protocol. It knows the NFT
that authenticates the protocol's state. Its redeemer is
`AdapterCall { vault, action }`:

- `Supply { amount, receipts }` (Deploy): the receipts are worth at
  least `amount` at the protocol's rate;
- `Redeem { receipts, amount }` (Recall): `amount` is at least what
  the receipts are worth.

The adapter reads the rate from the protocol's state as it was before
the transaction. The protocol's own scripts check what they mint and
pay; the adapter stops a transaction builder from skimming the
vault's receipts or returned funds, for instance by supplying
alongside the vault and keeping the difference.

The vault logic requires that redeemer under the adapter's
withdrawal, with its own hash and the amounts its state change shows.
A redeemer names one vault, so two vaults cannot share one adapter
run.

Deploy may use an adapter only if it is in the `adapters` parameter
and, with Settings, in Settings `adapters` too. Recall needs only a
position at it.

A protocol qualifies only if:

- positions are fungible receipt tokens whose value in `asset` can be
  read from an NFT-authenticated state UTxO;
- it accepts receipts held by a script;
- deposits and withdrawals take effect in the transaction that makes
  them;
- the rate is set by the protocol's books, not a market, so no third
  party's trade can move it. Otherwise an attacker could move the
  rate, trigger a Recall at it and realise a loss for juniors. AMM
  liquidity tokens fail this.

Lending pools qualify, as can yield vaults whose share price comes
from their own books. Protocols whose orders are filled later by a
batcher are out of scope for v1: they would need a "funds in flight"
term in the accounting identity and a new stall mode (a batcher that
never fills).

**Test protocol.** `fake_lending` and `fake_adapter` meet these rules
and exist for devnet and testnet only. A receipt is worth
`claim / receipts`; the pool's admin can lower `claim` (a loss), take
liquidity (a shortage), raise both (a gain) and mint receipts. Never
allow-list them on mainnet.

## Transactions

Every transaction that spends the state UTxO continues it at the
exact vault address with the state NFT.

### Create

- Spends `seed`. Mints the state NFT, both root tokens and the genesis
  marker, and nothing else under the `vault` policy. Spends no `vault`
  input.
- `VaultParams` passes `params_are_valid`.
- Exactly four `vault` outputs, in order: the state, the senior root,
  the junior root and the genesis UTxO, each at the exact vault
  address with no reference script. Both roots start with
  `next = queue_end`. The genesis UTxO holds only the marker and
  lovelace, with no datum.
- The sponsor's commitment `c >= 0` is booked but not minted:
  `junior_shares = junior_value = sponsor_locked = c`. The state UTxO
  holds `c` of `asset` plus `min_utxo` lovelace.
- Senior starts empty, `deployed` empty, `wound_down` false.
- `sponsor` passes the same address check as a Request owner.
- One certificate stakes the vault: it either registers `vault_stake`
  and delegates it to the pool and Always Abstain, with
  `stake_deposit > 0`, or, if `vault_stake` is already registered,
  only delegates, with `stake_deposit = 0`.

### Request

Asks to withdraw from tranche T.

- Spends no `vault` input and reads nothing, so no other transaction
  can block or invalidate it.
- Redeemer `Request { tranche, seed }`. The transaction spends `seed`,
  from which the node's key is derived (see *Queue*). Mints exactly
  the node token.
- Exactly one `vault` output: a new unlinked node of T at the exact
  vault address, with no reference script and
  `next = queue_unlinked`.
- The owner must be an address a payout can reach, or the queue would
  block for good:
  - payment and stake credential hashes are 28 bytes, and the stake
    part is absent or inline, not a pointer; otherwise the payout
    fails at the ledger;
  - the payment credential is not `vault`; such a payout would be a
    second vault output, which Settle rejects.
- The node holds at least one share. There is no minimum beyond that;
  spam is bounded by cost (see *Queue ordering*).
- `inserted_at` is the upper bound of the validity range, whose width
  is at most `max_validity_width`. The upper bound is never earlier
  than the real time, so an entry cannot be backdated
  (aiken-design-patterns *Validity Range Normalization*).
- Requests cannot be cancelled in v1.

### Admit

Permissionless. Links a run of unlinked nodes into T's list after one
**anchor**: T's root, or a linked node of T.

- Spends the anchor A and `k >= 1` unlinked nodes of T, each holding
  its token. No other `vault` input; reads nothing.
- A is the one input whose link is not `queue_unlinked`. An unlinked
  node cannot anchor: the run would be unreachable from the root.
- Positions increase strictly:
  `pos(A) < pos(n1) < ... < pos(nk) < A.next`. The root sorts first
  and `queue_end` last.
- Outputs, in order: A, then `n1 .. nk`. Each is matched to its input
  by token, since the ledger sorts inputs, and continues with the same
  address and value, changing only its link and, optionally, a
  top-up. Each link written holds the exact position it points to:
  - A's new link is the position of `n1`;
  - each `n_i` links to `n_(i+1)`;
  - `nk` takes A's old link.

  An inexact link would let a later Admit insert out of order.
- No other `vault` output. No mint or burn.
- Allowed in any vault state.
- The batch limit `k` comes from execution-budget benchmarks.

Create starts each list empty, Admit splices a sorted run after a
reachable anchor, and payouts remove a prefix. So every linked node is
reachable from its root, which Settle relies on.

### Settle

Permissionless. Pays the first `k >= 1` nodes of tranche T.

- Redeemer `Settle { tranche }`. Junior nodes are paid only while the
  senior queue is empty, shown by the senior root as a reference input
  with `next = queue_end`.
- Spends the state UTxO, T's root and exactly the `k` nodes reached by
  following links from the root; no other `vault` input. Each link
  must hold the exact position of the node it reaches.
- Each paid node is at least `admit_delay` old: the validity range's
  lower bound is at least `inserted_at + admit_delay`.
- Before wind-down, a junior node is payable only once that lower
  bound is at least `inserted_at + junior_notice`. A junior still in
  its notice period holds up the juniors behind it. Since
  `inserted_at` is the Request's upper bound, a junior waits at least
  until then even with `junior_notice = 0`.
- Before wind-down, a junior payout must leave
  `junior_value * 10_000 >= min_junior_bps * total`; otherwise juniors
  wait. Paying juniors only lowers junior's share, so checking the
  final state covers the whole batch.
- Entries are priced in order, each at the price left by the ones
  before it: `amount = floor(shares * value_T / shares_T)`. Payouts
  come from the reserve only.
- Outputs are positional: `outputs[0]` is the state, `outputs[1]` the
  root, `outputs[2 + i]` pays the i-th node, so one output cannot pay
  two entries. Each payout goes to the entry's exact owner, with no
  datum or reference script, and holds `amount` of `asset` plus the
  entry's `min_utxo` lovelace: tokens exactly, lovelace at least. The
  settler may add lovelace, so a min-UTxO rise cannot make a payout
  (mostly min-UTxO for a one-share entry) unpayable.
- The root continues with the same address and value, its link set to
  the last paid node's `next`, plus an optional top-up.
- Burns exactly the paid shares and node tokens.
- Each entry is paid in full or not at all. If the reserve cannot
  cover the head, settlement stops there until a Recall funds it.
  Partial payment would need a continuing node output and the checks
  that go with it, so v1 leaves it out; the cost is that one large
  entry holds up everyone behind it.
- The batch limit `k` comes from execution-budget benchmarks.

### PlaceOrder

Anyone. Locks a deposit for the operator to fill.

- Creates one order UTxO at the exact vault address, with no reference
  script and an inline `DepositOrder { owner, tranche, min_utxo,
  expires_at }`. Its value is exactly the order token, `min_utxo > 0`
  lovelace and `amount > 0` of `asset` (in an ADA vault, `amount` is
  the lovelace above `min_utxo`).
- Mints exactly one order token; spends no `vault` input, so vault
  traffic cannot block it.
- `owner` passes the Request owner address check. It receives the
  shares, or the refund.

### Fill

Operator only. Turns orders into shares, and pays the queue.

- Authorised by the operator through `authorization.is_authorized`:
  Settings' `operator`, or the parameter without Settings.
- Refused when Settings has `deposits_paused` or `wind_down` set, when
  `wound_down`, or unless the validity range ends before `maturity`.
- Spends the state UTxO and at least one order, plus, when paying, one
  root and the nodes it pays. Reads the genesis marker (see *Script
  wiring*).
- Each order is unexpired: the validity range ends before its
  `expires_at`.
- Orders are priced in ledger input order, each at the book left by
  the ones before it: `floor(amount * shares_T / value_T)` shares,
  which must be positive. A tranche with zero shares and zero value
  mints 1:1; one with exactly one of them zero has no price and
  rejects the order. The operator picks which orders go in, not their
  order.
- Then, on the resulting book, Fill must pay the queue by Settle's
  rules: `fill_batch` entries of one tranche, or fewer only when the
  next entry is not payable or the list ends. "Not payable" is shown
  with reference inputs:
  - paying nothing: the senior root and its head, if any; or, with
    the senior queue empty, the junior root and its head, if any;
  - stopping early: the next node of the tranche.

  Since the operator is the only one who can repeat Fill at will,
  this keeps Fill from crowding out Settle.
- If the head is unpaid only because the reserve cannot cover it,
  Fill is refused so a Recall can land. A protocol without liquidity
  therefore stops deposits too.
- The validity range is at most `max_validity_width` wide. An early
  lower bound would make heads look too young to pay, so this bounds
  how long the operator can delay a payable entry.
- Outputs, in order: the state, the root (when paying), one payout per
  paid entry, then one share output per order in input order. Each
  share output goes to the order's exact `owner`, with no datum or
  reference script, holding exactly the minted shares and at least the
  order's `min_utxo` lovelace.
- Mints exactly the shares, burns one order token per order, plus the
  payouts' burns.
- If senior shares are minted or juniors paid, the final state keeps
  the junior floor.
- The operator picks when to Fill and can run Harvest itself, so it
  can time its own deposits around a yield booking better than others
  (see *Yield capture*). This is trust in the operator; exits do not
  depend on it.

### Cancel

The owner, or anyone after expiry. Returns an unfilled order.

- Spends exactly one order and pays its exact value, less the order
  token, to `owner`, with no reference script and an inline datum
  holding the order's outref. Burns the order token. No other `vault`
  input or output.
- The datum stops one refund from satisfying the Cancels of two equal
  orders at different vaults, which would let the submitter keep the
  second deposit. A script `owner` must accept it.
- Authorised by the owner's payment credential, or by anyone once the
  validity range starts at or after `expires_at`, so an order is
  always returned, even to a script owner that cannot sign.
- Reads no state, so it works while paused, after wind-down and after
  Close.

### Deploy

Operator only, authorised as Fill.

- Refused unless deposits are open: not paused, not wound down, before
  `maturity`, and no Settings `wind_down`.
- Refused while any request is payable or waiting on a Recall, shown
  as in Fill.
- Moves `amount` of reserve into a usable adapter's protocol for
  receipts (see *Adapters*). The position's principal grows by
  `amount` and its receipts by those received; nothing else changes.
- The position's principal stays within the adapter's cap: the
  parameter's, or the lower of the parameter's and Settings'.
- `deployed` holds at most `max_deployed_entries` entries.
- Afterwards `reserve * 10_000 >= min_reserve_bps * total`.
- The validity range is at most `max_validity_width` wide.

### Recall

Permissionless. Redeems `r` of a position's `R` receipts back into
the reserve, then pays the queue.

- Allowed when the vault is wound down, when the reserve is below its
  floor, or when the queue head (senior, or junior if the senior queue
  is empty) needs more than the reserve holds.
- Allowed for any adapter with a position, including one removed from
  Settings. Reads no Settings. Positions can be recalled in any order,
  so a protocol without liquidity never blocks one that has it.
- Must make progress: it redeems the whole position, pays at least one
  entry, or restores a broken reserve floor. Otherwise redeeming one
  receipt per block could hold the state UTxO.
- Retires `floor(principal * r / R)` of principal, or all of it when
  `r = R`. The amount returned minus that is a gain, split by the
  yield script, or a loss, charged to junior first, then senior.
- Then pays the queue on the new book as Fill does. An entry the
  reserve still cannot cover counts as not payable: the vault is
  stalled, order is kept, and payments resume when the protocol has
  liquidity.
- Outputs, in order: the state, the paid tranche's root (when
  paying), one payout per paid entry.
- The validity range is at most `max_validity_width` wide.

Known limits in v1:

- A Recall that cures nothing is refused even when the protocol cannot
  pay more. If liquidity arrives only in amounts smaller than the
  head's shortfall, and others take it first, exits wait.
- A Recall may redeem more than the shortfall. That costs yield and
  realises losses earlier; the operator can deploy again.
- Whoever triggers a Recall chooses, within these rules, when a loss
  is realised. Juniors cannot avoid that timing.

### Harvest

Permissionless; ADA vaults only.

- Spends the state UTxO; its only `vault` output is the state.
- Withdraws the full reward balance `R > 0` of `vault_stake`; the
  ledger allows nothing less.
- Only `senior_value` and `junior_value` change. Neither falls, and
  together they grow by exactly `R`.
- The yield script must run and decides the split. A tranche with no
  shares gets nothing; with no shares in either, Harvest is refused
  and the rewards wait.
- No mint, no Settings read.

Rewards arrive about two epochs after they are earned, so a late
depositor shares in some earlier rewards. Keepers harvest every epoch
to keep that small.

### Yield split

`pro_rata_yield(junior_bonus_bps)` checks one split. Its redeemer,
`YieldSplit`, holds the book before booking, the amount `y` and
senior's part. The vault requires its own book and `y` there, so the
script needs no access to the state, and payouts in the same Recall
cannot disturb it.

Weights are the tranche values before booking; a tranche with no
shares weighs 0; if both weigh 0, share counts are used.

- Senior's pro-rata part is
  `p = floor(y * w_senior / (w_senior + w_junior))`.
- If junior has shares, `floor(p * junior_bonus_bps / 10_000)` of `p`
  moves to junior.
- Junior gets the rest, so rounding favours junior and the parts add
  up to `y`.

The vault itself checks only that neither part is negative and that a
tranche with no shares gets nothing. A different split is a different
script, and so a new vault.

**Yield capture.** Yield raises the share price only when booked, at
Harvest or a gainful Recall, and payouts are priced when paid. A
depositor can buy in just before a booking, request after it and be
paid at the higher price once `admit_delay` passes, taking
`D / (V + D)` of the tranche's part of that yield. This is bounded by
the junior floor (senior deposits) and `junior_notice` (junior
deposits), impossible while deposits are closed, and each harvest is
one epoch of rewards. Accepted for v1; alternatives are in
[`future-work.md`](future-work.md).

### Wind-down

**WindDown.** Permissionless. Sets `wound_down`, permanently. Allowed
once the validity range lies entirely after `maturity`, or while
Settings has `wind_down` set. The maturity path reads no Settings, so
Settings `Close` cannot block it. Only `wound_down` changes, and it
must not already be set.

After wind-down, deposits are closed, keepers recall every position,
and the queue drains seniors then juniors, with no junior floor or
notice period.

**Release.** Permissionless. Allowed once wound down with `deployed`
empty and `sponsor_locked > 0`: no further loss is possible, so the
lock protects no one.

- Mints exactly `sponsor_locked` junior shares and sets
  `sponsor_locked = 0`. Nothing else changes, since `junior_shares`
  already counts the lock.
- Outputs, in order: the state, then the shares to `sponsor`, exactly
  those tokens and no datum.

The sponsor then exits through the queue like any junior. Paying the
sponsor directly would let them jump ahead of waiting seniors.

**Close.** Permissionless. Allowed only once wound down with the whole
book at zero: shares and values of both tranches, `sponsor_locked`
and `deployed`. Empty queues are not enough, since shares held in
wallets and unlinked requests are still claims.

- Spends exactly the state, both roots (each with `next = queue_end`)
  and the genesis UTxO. No `vault` output.
- Burns exactly the state NFT, both root tokens and the genesis
  marker.
- Withdraws `vault_stake`'s remaining rewards `R`, possibly 0. The
  withdrawal is required, so no one can close and strand them.
- Deregisters `vault_stake` if and only if `stake_deposit > 0`.
- `outputs[0]` pays `sponsor` at least the lovelace of the spent
  `vault` inputs plus `R` plus `stake_deposit`, with no tokens and an
  inline datum holding the state policy. The datum stops one output
  from satisfying the Close of two vaults with the same sponsor. A
  script `sponsor` must accept it.

If a holder never redeems, the vault never closes and the sponsor's
few ADA in the state, roots and genesis UTxO stay locked. The
holder's claim stays redeemable; no holder's funds are at risk.

## Junior exits

Shares are fungible, so the vault cannot tell when a share was
deposited, and a per-deposit lock-up cannot be enforced. Instead, v1
has:

- a notice period: a junior entry is paid no earlier than
  `junior_notice` after its Request;
- the `min_junior_bps` floor, which no junior payout may break.

A junior who sees a loss coming therefore cannot leave at once. If
the loss is realised within `junior_notice`, the junior still bears
it. Losses count only when realised, so this protects seniors only
from losses realised within the notice period.

Requests cannot be cancelled, so a junior cannot queue early and hold
a running notice period as a free option.

## Invariants

1. **Conservation.** The accounting identity holds after every
   transaction, counting reward withdrawals as inflow.
2. **Authenticated state.** Exactly one state UTxO, holding the state
   NFT, at the exact vault address.
3. **Order.** Among linked entries:
   - a senior entry is paid only after every earlier senior entry;
   - a junior entry is paid only while the senior queue is empty, and
     after every earlier junior entry;
   - every paid entry is at least `admit_delay` old.

   An entry left unlinked longer than `admit_delay` can be overtaken.
4. **Exact payout.** Each entry pays its owner exactly once and burns
   exactly its shares.
5. **Loss order.** Losses reduce `junior_value` to zero before
   `senior_value`.
6. **Junior floor.** No senior deposit or junior payout breaks
   `min_junior_bps`, except after wind-down.
7. **Admin bound.** Nothing the admin alone authorises changes values,
   shares or `deployed`, and no setting sends funds outside the
   `adapters` parameter or above its caps.
8. **Exits never paused.** Request, Admit, Settle, Recall, Harvest and
   Cancel neither read `deposits_paused` nor require the Settings
   reference input. No actor can keep Settle from the state UTxO.
9. **Capped deployment.** Each adapter's cap and `min_reserve_bps`
   hold after every Deploy.
10. **Rounding.** Every division rounds in the vault's favour.

## Attack classes

To be answered for each transaction:

- Double satisfaction: one output counted for two entries, orders or
  vaults.
- Datum hijacking: a continuing state or queue output sent elsewhere.
- Unexpected assets: dust or extra tokens added to vault outputs.
- Withdraw-0 bypass: an unpinned script hash.
- Reward theft: a `vault_stake` withdrawal riding along on any
  transaction but Harvest or Close.
- Unpayable payee: an owner or sponsor address the ledger cannot pay,
  which would block its queue.
- Queue insertion: skipping ahead, withholding others' links, or
  racing the insertion point.
- State contention: repeated state spends that keep Settle out.
- Order theft: an order spent by anything but its Fill or Cancel.
- Third-party risk: an adapter's protocol upgraded by its admin.

## Library usage

| Module                                  | Used | Notes                  |
|-----------------------------------------|------|------------------------|
| `contracts_library/settings`            | yes  |                        |
| `contracts_library/authorization`       | yes  | Settings admin, operator, Cancel owner. |
| `contracts_library/withdraw_zero`       | yes  | Not for `vault_stake`, which must accept delegation and deregistration. |
| `contracts_library/upgradeability`      | no   | Variants are new instances by design. |
| one-shot mint (`vault_state`)           | ours | The library has no one-shot policy helper. |
| linked list (aiken-design-patterns)     | no   | Nodes hold shares; Settle pays in batches. See *Queue*. |
| `contracts_library/dao`                 | no   | No governance token or DAO. |

contracts-library is pre-release and not audited (v0.1.0). It is in
scope for our audit.
