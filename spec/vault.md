# Weir vault protocol

> **Status: draft.** Unresolved points are listed under *Open
> questions*.

## Overview

A vault holds a single asset (ADA in the first instance). Depositors
choose one of two tranches:

- **senior**: protected;
- **junior**: absorbs losses first, in exchange for a yield bonus.

Part of the capital stays in the vault as a **reserve**. The rest is
deployed into allow-listed on-chain ADA lending protocols through
**adapters**.

Withdrawals go through a **deterministic queue**:
- all linked senior requests are paid before any junior request;
- within a tranche, requests are paid in request-time order.

Both hold for requests linked within `admit_delay` of being made;
see *Queue*, *Ordering guarantees and their limits*.

Anyone can process the queue.

The vault is optionally administered through a contracts-library
Settings instance. The admin can never move funds.

## Design principles

1. **The deterministic withdrawal promise is never broken.** No
   admin action, pause or setting blocks the queue, recalls or
   withdrawals.
2. **The admin never touches funds.** The admin cannot move assets,
   mint shares or change tranche balances. The set of adapters funds
   can go to is fixed at creation; the admin can only narrow it.
3. **Variants are new instances, not upgrades.** Yield rules, exit
   rules and the asset are fixed at creation. A new variant is a new
   vault, and users migrate by withdrawing and re-depositing.
4. **Prefer contracts-library.** Where a library module is not used,
   this spec says why (see *Library usage*).

## Actors

| Actor   | Role                                                     |
|---------|----------------------------------------------------------|
| Senior  | Places senior deposit orders; queues withdrawals.        |
| Junior  | Places junior deposit orders; queues withdrawals.        |
| Operator | Fills deposit orders. Cannot stall exits (see *Fill*).  |
| Sponsor | Creates the vault; may lock a junior commitment.         |
| Admin   | Optional M-of-N multisig. Changes settings via timelock. |
| Keeper  | Anyone. Builds settle, admit, deploy, recall and harvest txs; cancels expired orders. |

## Parameters (fixed at creation)

| Parameter            | Meaning                                             |
|----------------------|-----------------------------------------------------|
| `asset`              | Vault asset. Lovelace is a special case.            |
| `min_junior_bps`     | Junior's minimum share of total tranche value.      |
| `junior_bonus_bps`   | Share of senior yield moved to junior. 0 = pro-rata. |
| `min_reserve_bps`    | Reserve floor as a share of total vault value.      |
| `yield_script`       | Hash of the yield script. See *Yield split*.        |
| `adapters`           | The only adapters ever usable: `List<AdapterEntry>`, each `{ adapter_hash, receipt, cap }`. Unique hashes and receipt tokens, caps > 0; a receipt is a native token other than `asset`. |
| `settings`           | `None` (no admin) or `Some(settings NFT)`.          |
| `stake_pool`         | Initial pool for the reserve's stake.               |
| `maturity`           | Time. After it, anyone latches wind-down. Mandatory. |
| `junior_notice`      | Time a junior entry waits after insertion before it can be paid. |
| `max_validity_width` | Widest validity range accepted on Request, Fill, Deploy and Recall. |
| `admit_delay`        | Minimum age of a node before Settle may pay it. A few minutes. |
| `max_deployed_entries` | Most adapters holding a position at once (bounds the state datum). |
| `operator`           | Credential that may fill deposit orders. With Settings, Settings' `operator` replaces it. |
| `fill_batch`         | Queue entries a Fill must pay when that many are payable. At least 1. |
| `seed`               | One-shot `OutputReference` for the vault state NFT. |

`seed` is a parameter of `vault_state`, `stake_pool` of
`vault_stake` and `junior_bonus_bps` of the yield script; the rest
are `vault`'s `VaultParams` (see *Script wiring*).

Ratios are integers in basis points: 10,000 bps = 100%. Checks
cross-multiply instead of dividing, so they are exact, e.g.
`junior_value * 10_000 >= min_junior_bps * total`. Each `*_bps` is
in `0..=10_000`, checked at creation.

The admin credential and the timelock (`apply_delay`) are parameters
of the Settings instance, not of the vault. The Settings script is
one validator for both spend and mint, so the settings NFT's policy
id is that script's hash and commits to them. Pinning `settings` is
enough.

Settings checks the admin with
`contracts_library/authorization.is_authorized`:
- a key credential needs its signature;
- a script credential (native M-of-N multisig) must approve through a
  withdraw-0 withdrawal. Its stake credential must be registered.

## Assets

- **Vault state NFT.** Policy `vault_state`, asset name `state`.
  One-shot, minted from `seed`. Authenticates the vault state UTxO.
  Never leaves the vault address; burned by Close. `vault_state`
  accepts any burn of it: burning needs its UTxO spent, and only
  Close allows that.
- **Share tokens.** Policy `vault`, asset names `senior` and `junior`.
  Fungible. Every mint or burn under the `vault` policy is checked as
  a whole: the exact set of names and quantities.
- **Queue root tokens.** Policy `vault`, asset name `root` and a
  tranche byte (0 senior, 1 junior). One per tranche, minted by
  Create. Authenticate the root of each tranche's queue.
- **Queue node tokens.** Policy `vault`, asset name `node` and the
  node's 28-byte key (32 bytes, so no node name equals a root or
  share name). One per pending request, minted by Request and burned
  by Settle. Authenticate queue node UTxOs.
- **Genesis marker.** Policy `vault`, asset name `genesis`. Minted
  once, by Create, into its own UTxO at the vault address (no datum,
  lovelace from the sponsor). Only Close spends it, burning it. Fill
  reads it as a reference input: proof that Create ran (see *Script
  wiring*, step 1). It never moves before Close, so the reference
  never goes stale.
- **Order tokens.** Policy `vault`, asset name `order`. Fungible: one
  per deposit order UTxO, minted by PlaceOrder and burned by Fill or
  Cancel. Authenticate order UTxOs.
- **Settings NFT.** From contracts-library. Authenticates the Settings
  UTxO. Read as a reference input.
- **Receipt tokens.** A protocol's fungible claim on its pool. The
  vault holds each position as receipts in the state UTxO, so the
  state's exact value covers them.

## Settings (contracts-library)

The vault reads a `contracts_library/settings` instance, the
precompiled `settings_typed` from `@contracts-library/meshjs`, by its
NFT. Every change goes through propose → wait `apply_delay` → apply.

`settings_typed` only accepts a `current` value shaped
`Constr(0, [_])`, so `VaultSettings` is wrapped in a single-field
record. Proposed `VaultSettings`:

- `deposits_paused: Bool`. Blocks deposits and deployments only.
- `adapters: List<AdapterLimit>`. Each entry is
  `{ adapter_hash, cap }`. It **narrows** the `adapters` parameter:
  an adapter is usable only if it is in both lists, at the lower of
  the two caps. Entries not in the parameter are ignored. So a
  compromised admin can stop deployments, never redirect funds.
- `wind_down: Bool`. Latched by the vault; see *Wind-down*.
- `stake_pool: PoolId`. Starts equal to the `stake_pool` parameter.
  See *Staking*.
- `operator: Credential`. Who may fill deposit orders. Starts equal
  to the `operator` parameter. A change is timelocked like any other.

**Admin rotation is unsupported in v1.** The propose and apply
credentials are parameters of the Settings instance, and the vault
pins that instance, so they cannot change. Rotating means a new vault
instance. Rotation *within* the credential (an M-of-N script that
manages its own signer set) is possible but out of scope for v1.

**Close.** Settings has a `Close` redeemer: `apply_auth` burns the NFT
**immediately**, with no delay. After that the Settings reference
input can never be supplied again. Therefore:
- exit paths (request, settle, recall) never require the Settings
  reference input;
- Fill and deployments require it, so `Close` permanently stops them.
  That only reduces risk. Unfilled orders expire and are cancelled.
- wind-down can no longer latch *through Settings* after `Close`; it
  still latches at `maturity`. The vault takes no new deposits or
  deployments until then, and exits keep working.

`maturity` is mandatory for every vault, so `Close` cannot strand the
sponsor lock. This is a scope simplification for v1: open-ended vaults
are future work.

The delay is **symmetric**: pausing waits as long as unpausing.

**Future work:** asymmetric timing, where risk-reducing changes
(pause, remove an adapter) take effect immediately and risk-adding
changes are delayed. One Settings instance cannot express this, and
two instances would let the immediate one also unpause immediately.
This needs a library feature or our own logic. The risk is limited
because a pause never blocks exits.

When `settings` is `None` there is no admin and no Settings instance:
- deposits are never paused;
- the `operator` parameter fills orders, for the vault's life;
- the `adapters` parameter is the allow-list, with its caps;
- `maturity` is the only wind-down trigger.

## Vault state

The state UTxO sits at the exact vault address (payment `vault`,
stake `vault_stake`) with the state NFT and an inline `VaultState`
datum (`on-chain/lib/weir/types.ak`):

- `senior_shares`, `junior_shares`: shares per tranche.
  `junior_shares` includes `sponsor_locked`.
- `senior_value`, `junior_value`: book value per tranche, in `asset`.
- `deployed: Pairs<ScriptHash, Position>`: each adapter's position,
  `{ principal, receipts }`. Principal is at cost (losses count when
  realised); receipts are the tokens held. A new position goes last.
- `sponsor: Address`: receives the sponsor lock at Release, and
  `min_utxo` and `stake_deposit` at Close.
- `sponsor_locked: Int`: junior shares booked to the sponsor. They
  are not minted until release, so no token can leave early.
- `min_utxo: Int`: the sponsor's lovelace in the state UTxO.
- `stake_deposit: Int`: the deposit the sponsor paid to register
  `vault_stake` at Create, or 0 if someone else had registered it.
  The refund is not visible on-chain, so it is recorded here for
  Close.
- `wound_down: Bool`.

The reserve and the receipts are held in the state UTxO only. Every
fill, payout, deploy and recall therefore touches that one UTxO, so
they run one at a time.

**State contention.** Only one transaction per block can spend the
state UTxO. No actor can use that to keep exits out:
- deposits go through orders, which touch no shared UTxO; only the
  operator can turn them into state spends (Fill);
- every Fill must also pay the queue as Settle would (see *Fill*), so
  the only actor who can repeat a state spend at will moves exits
  forward each time;
- Deploy is the operator's and is refused while any queue entry is
  payable, or waiting only on a Recall;
- Recall is anyone's, and must also pay the queue as Fill does, so
  repeating it moves exits forward;
- Harvest needs rewards above zero (about once an epoch); WindDown,
  Release and Close happen once.
Anyone running Settle can make a Fill fail and be rebuilt. That
delays deposits, never exits.

**Accounting identity**, kept by every transaction:

```
senior_value + junior_value == reserve + sum(deployed)
```

`sum(deployed)` sums principal. `reserve` is the vault asset in the
state UTxO, excluding `min_utxo`. The state UTxO's value must be
**exactly** the state NFT, each position's receipts, `min_utxo`
lovelace and
`reserve = senior_value + junior_value - sum(deployed)` of `asset`.
Checking that value enforces the identity and rejects stray tokens
or dust.

**Min-UTxO lovelace** belongs to whoever created the UTxO, and goes
back to them when it is consumed. It is never counted in `reserve`
or in tranche values:

| UTxO             | Funded by                 | Returned                     |
|------------------|---------------------------|------------------------------|
| Vault state      | Sponsor, at creation      | At Close                     |
| Queue root       | Sponsor, at creation      | At Close                     |
| Genesis marker   | Sponsor, at creation      | At Close                     |
| Queue node       | Requester                 | Added to the payout          |
| Deposit order    | Owner                     | With the shares, or on Cancel |
| Receipts         | Held in the state UTxO    | (no lovelace of their own)   |

Each UTxO records its min-UTxO amount in its datum, because the
required minimum follows a protocol parameter that can change.

**State UTxO headroom.** `min_utxo` is fixed at Create, and nothing can
top it up later. If the state UTxO grew past what it covers, it could
fall below the ledger minimum as the reserve drains, and every
transition, exits included, would fail. Its datum and value both grow
with positions: each holds an entry in `deployed` and a receipt token.
So:
- the state UTxO is **bounded**: `deployed` holds at most
  `max_deployed_entries` entries (enforced by Deploy), receipts come
  only from the `adapters` parameter, and every other field has a
  fixed shape. Integer widths still need a bound (see *Open
  questions*); sizing assumes every integer stays below 2^64;
- Create funds `min_utxo` for the **largest** state UTxO, plus a
  margin, computed off-chain: `max_deployed_entries` positions, each
  with a receipt under its own policy and the longest allowed asset
  names, and the vault asset held. A script cannot read protocol
  parameters, so this is checked when the vault is verified, not
  on-chain.

Residual risk: a rise in `coinsPerUTxOByte` larger than the margin.

**Queue UTxO top-up.** Queue UTxOs need no margin: Admit and Settle
may top them up. Whenever either continues a root or node, the
submitter may add lovelace to it and raise its recorded `min_utxo`
by exactly that amount:
- lovelace only, never shares or the vault asset; the value check
  stays exact against the new `min_utxo`;
- the lovelace belongs to the element: a node's owner gets it at
  payout, the sponsor a root's at wind-down. Topping up someone
  else's node only gifts them lovelace;
- the ledger checks the continued output, datum included, so the
  top-up also covers a datum that grows because `min_utxo` widened.
So a rise in `coinsPerUTxOByte` never traps a node or freezes a
queue: anyone willing to pay can continue it. Off-chain code funds
queue UTxOs at the exact minimum.

Share price per tranche is `value / shares`. Rounding always favours
the vault.

## Queue

Each tranche has a **linked list** of UTxOs at the exact vault
address, **sorted by request time**. A request joins the queue when
its own transaction lands; it never touches a shared UTxO, so no one
can block or invalidate it. A separate, permissionless Admit links it
into the list at the place its timestamp fixes.

### Elements

Each queue UTxO has an inline `QueueElement` datum:

- **Root** (`QueueRoot { tranche, min_utxo, next }`): holds exactly
  its root token and `min_utxo` lovelace. Sorts before every node.
- **Node** (`QueueNode { key, entry, next }`): one request. Holds
  exactly its node token, `entry.shares` T shares and
  `entry.min_utxo` lovelace. `entry` (`QueueEntry`) holds the owner's
  payout address (full address), the tranche, the shares,
  `inserted_at` and `min_utxo`.

A node is **unlinked** from Request until Admit links it, then
**linked** until Settle pays it.

**Position.** A node's position is `(inserted_at, key)`, compared
lexicographically. Keys are unique, so the order is total and strict.

**Key.** `blake2b_224(tx_id ++ output_index as 2 big-endian bytes)`
of a `seed` outref named in the Request redeemer, which the Request
must spend. An outref is spent once, so keys are unique. (Naming the
seed, rather than using the first input, keeps the key stable when a
wallet's coin selection adds inputs.)

**Link.** `next` is a `QueueLink { at, key }`:
- the next node's position, for a linked node with a successor;
- `queue_end` at the tail of the list;
- `queue_unlinked` on a node not yet admitted.

The link carries the successor's position, not just its key, so Admit
can check order without reading the successor (a read could be
invalidated). The two markers have the same encoded width as a real
link:
- `queue_end = (2^64 - 1, 0xff * 28)`: sorts after every position;
- `queue_unlinked = (2^32, 0x00 * 28)`: never compared; a node or
  anchor carrying it is not in the list.

A Request's time must be strictly between `2^32` and `2^64 - 1`, so
no real position equals a marker.

**Link width.** A queue UTxO keeps its value when relinked. If
relinking grew its datum, a UTxO funded only for the shorter datum
could not be continued, and anyone could block the queue with one
cheap Request. So every link has the same encoded size: `key` is 28
bytes and `at` is in `[2^32, 2^64)`, which every real timestamp and
both constants satisfy. Relinking then never changes the datum's
size, and the ledger's min-UTxO check when the UTxO is created
covers every later relink.

**Authenticity.** A queue UTxO's datum is authentic because it holds
its own root or node token. Only Create and Request mint them, into
outputs whose address, value and datum are checked, and every
continuation keeps value and datum except the link.

### Ordering guarantees and their limits

- **Joining cannot be blocked.** Request spends no vault UTxO and
  reads nothing.
- **Contention cannot reorder.** Admit places a node by its
  position, not by when it is linked. Losing a race to link only
  delays the link.
- **Contention on linking ends.** Admit spends the node's
  predecessor P. Others can keep changing P only by linking nodes
  that sort right after P, which needs timestamps below P's current
  successor. Timestamps cannot be backdated, so once the node's own
  `inserted_at` and the validity width of any competing request have
  passed, P changes only through finitely many legitimate links and
  settlements.
- **A min-UTxO rise does not trap nodes.** If `coinsPerUTxOByte`
  rises past what a node or anchor holds, Admit tops it up (see
  *Vault state*, *Queue UTxO top-up*). Cost: whoever links pays;
  an owner linking their own node gets it back at payout, a keeper
  linking someone else's does not.
- **Withholding.** Whoever links can leave other nodes unlinked and
  link their own. Settle therefore pays a node only once it is
  `admit_delay` old, and the owner can always link their own node.
  **Residual:** a node left unlinked for longer than `admit_delay`
  (owner offline, no keeper) can be overtaken by later requests, and
  a senior node left unlinked can let juniors be paid first. Once
  linked it takes its sorted place, at the head if older than
  everything left, so it is delayed, never lost.
- **Earlier timestamps by narrower windows.** `inserted_at` is the
  request's validity upper bound, so a later request with a narrower
  window can sort first. Wallets should use narrow windows.
- **Ties within a slot** are broken by key. A requester can grind
  keys (by choosing inputs) to win a tie; this only reorders
  requests with the same timestamp.
- **Spam.** There is no minimum request, so holdings can be split
  into any number of one-share entries. Unlinked spam does nothing
  until linked. Linked spam delays the requests behind it by about
  (entries / Settle batch size) blocks; it cannot block an exit,
  lose an entry or reorder older entries. Each entry costs fees plus
  min-UTxO lovelace, locked until payout and then returned.
  **Targeted delay:** with withholding (below), an attacker can link
  a burst of earlier-timestamped dust ahead of an entry already
  waiting. Same delay bound; accepted.

**Cost.** Every exit waits at least `admit_delay`, and needs a second
transaction (Admit) from a keeper or the owner.

The aiken-design-patterns linked list is not used: its elements hold
only lovelace and one list token, so a node could not hold its shares
under the same `vault` policy, and it removes one node per
transaction, which rules out batch settlement.

## Validators

The `vault` script holds the spend address and the share, queue and
order token policy, so they share one hash. Its spend and mint
handlers only require that its withdraw handler runs
(contracts-library `withdraw_zero`, aiken-design-patterns *Stake
Validator*). The withdraw handler checks the guards every action
shares, and that the action's **logic script** runs with redeemer
`LogicCall { vault: own hash, action }`:

| Logic script      | Actions                                   |
|-------------------|-------------------------------------------|
| `queue_logic`     | Request, Admit, Settle                    |
| `order_logic`     | PlaceOrder, Fill, Cancel                  |
| `lifecycle_logic` | Create, WindDown, Release, Close, Harvest |
| `capital_logic`   | Deploy, Recall                            |

The rules are split across four withdraw-0 scripts because one
script holding them all exceeds the ledger's maximum transaction size
(16,384 bytes), so it could not be published or attached. Binding the
logic redeemer to `vault`'s own hash and the action stops a logic run
for another vault, or another action, from counting. A logic run on
its own authorises nothing. Each logic script accepts only its own
actions.

The shared guards: only Create mints the state NFT and only Close
burns it; only Harvest and Close may withdraw `vault_stake`.

Scripts are used from reference UTxOs, so transactions carry no
script inline. Anyone can publish the same scripts again, so no party
controls their availability.

| Script / handler     | Kind       | Rule                                     |
|----------------------|------------|------------------------------------------|
| `vault` spend        | spend      | Own withdraw handler runs.               |
| `vault` mint         | mint       | Own withdraw handler runs.               |
| `vault` withdraw     | withdraw-0 | Guards; the action's logic script runs.  |
| logic scripts        | withdraw-0 | The transitions below, by group.         |
| `vault` publish      | publish    | `withdraw_zero.accept_registration`.     |
| `vault_state`        | mint       | One-shot state NFT. See below.           |
| `vault_stake`        | stake      | Vault address stake credential. See *Staking*. |
| `pro_rata_yield`     | withdraw-0 | Splits booked yield. See *Yield split*.  |
| adapters             | withdraw-0 | Check a conversion's fairness. See *Adapters*. |
| Settings             | library    | Precompiled in `@contracts-library/meshjs`. |

Each transition requires an exact set of `vault` inputs, `vault`
outputs and `vault`-policy mints, so nothing rides along unchecked.

Each withdraw-0 script's `publish` handler is
`withdraw_zero.accept_registration`, except `vault_stake` (see
*Staking*). Deregistration is refused, so their registration
deposits are never refunded. `vault_stake`'s is refunded at Close.
Off-chain code registers them with the legacy certificate, which
needs no witness, so registration carries no script.

Script hashes are fixed parameters, never taken from a datum or
redeemer.

### Script wiring

Parameters are applied in this order, so no script needs a hash that
depends on its own:

1. `vault_state(seed)`. Mints the state NFT once, by spending `seed`.
   The output holding it must have a script payment credential, and
   that script's withdraw handler must run in the same transaction.
   Minted into a `vault` UTxO, this forces `vault`'s Create checks.
   **It does not stop forgery on its own:** whoever spends `seed` can
   mint the NFT into a script of their own, then send it to the vault
   address with any datum, since creating an output runs no script.
   Such a state has no queue roots, so deposits into it could never
   exit. Fill therefore requires the genesis marker, which only
   Create mints. Only Close burns it.
2. `vault_stake(state_policy, settings, stake_pool)`. Finds the vault
   through the state NFT (see *Staking*).
3. `pro_rata_yield(junior_bonus_bps)`. Its hash is the
   `yield_script` parameter.
4. `queue_logic`, `order_logic`, `lifecycle_logic`, `capital_logic`,
   each `(params, state_policy, stake_script)`. They learn `vault`'s
   hash from their redeemer, which `vault` checks.
5. `vault(state_policy, stake_script, logic)`, where `logic` holds
   the four logic hashes. Create checks that the state output is at
   exactly (`vault`, `vault_stake`).

The `vault` script cannot be the vault address's reward account: a
non-empty reward account must be withdrawn in full
(aiken-design-patterns README, *Governance validation*), so a
withdraw-0 would fail once rewards accrue. Hence the separate
`vault_stake`.

Scripts `vault` names by hash (logic scripts, yield script,
adapters) are applied before it, so they cannot take `vault`'s hash
as a parameter. They learn it, and anything else about the vault,
only through a redeemer the vault checks: `LogicCall`, `YieldSplit`,
`AdapterCall`. So the yield script and adapters can serve many
vaults.

### Staking

In an ADA vault, staking rewards on the reserve are vault yield. In
any other vault the only staked lovelace is min-UTxO lovelace;
Harvest is refused, and all rewards go to the sponsor at Close.

The `vault` address uses `vault_stake` as its stake credential, so
the reserve and queue-entry UTxOs are staked. Its handlers:

- **`publish`** accepts only:
  - registration;
  - delegation to `stake_pool` (the Settings value if there is a
    Settings instance, else the parameter);
  - vote delegation to the predefined *Always Abstain* option;
  - deregistration, only in a transaction that burns the state NFT
    (Close).

  It refuses every other certificate.
- **`withdraw`** requires the state NFT to be spent in the same
  transaction, and so the vault logic to run.

Create registers `vault_stake` and delegates it to the pool and
Always Abstain in one certificate, and records its deposit in
`stake_deposit`. So the reserve is staked from the first deposit.

Registration needs no witness, so anyone can register `vault_stake`
(its hash is known before Create) and no script can refuse it. Create
then only delegates, with `stake_deposit = 0`. That deposit is not
the sponsor's, and Close leaves it in place. The same holds for the
other withdraw-0 credentials: registering them early does no harm.

Only Harvest and Close accept a withdrawal from `vault_stake`:
Harvest books it as yield, Close pays it to the sponsor. Every other
transition rejects one. Without that, whoever builds any vault
transaction could withdraw the rewards to themselves.

Since delegation can only target the configured pool, anyone may
submit it; doing so is not a griefing vector. Changing the pool is a
Settings change, so with an admin it is timelocked, and with no admin
the pool is fixed for life. If that pool retires, rewards stop.
Principal is unaffected: delegating never moves ADA.

Vote delegation is fixed to Always Abstain, so no one directs the
vault's governance weight.

`withdraw_zero.accept_registration` is not used here, because this
credential must also accept delegation and deregistration
certificates.

Conway rejects reward withdrawals from credentials with no DRep
delegation (`cips/CIP-0181`); Always Abstain is assumed to satisfy
that (see *Open questions*).

ADA deployed to a lending protocol is staked under that protocol's
credential, not ours.

### Adapters

An adapter is a withdraw-0 script for one lending protocol. It knows
its protocol, including the NFT that authenticates the protocol's
state. Its redeemer is `AdapterCall { vault, action }`:
- `Supply { amount, receipts }` (Deploy): the receipts are at least
  fair for `amount` at the protocol's authenticated rate;
- `Redeem { receipts, amount }` (Recall): `amount` is at least fair
  for the receipts.

The adapter reads the rate from the protocol's state before the
transaction. The protocol's own scripts check what they mint and
pay; the adapter stops a transaction builder from taking part of the
vault's receipts or returned funds, for instance by supplying
alongside the vault and keeping the difference.

The vault logic requires that redeemer under the adapter's
withdrawal, naming its own hash, and the amounts its state change
shows. Two vaults cannot share one adapter run: a purpose has one
redeemer, and each vault requires its own hash in it.

An adapter is usable for Deploy only if it is in the `adapters`
parameter and, with a Settings instance, in Settings `adapters` too.
Recall needs only a position at it.

Admission rule. A protocol qualifies only if:
- positions are fungible receipt tokens, whose value in `asset` can
  be read from an NFT-authenticated state UTxO;
- it accepts receipts held by a script;
- it is **direct-interaction**: a deposit or withdrawal takes effect
  in the transaction that makes it.

Protocols that use orders filled later by an off-chain batcher are
excluded. Supporting them would need a "funds in flight" state in the
accounting identity, plus a new stall mode (a batcher that never
fills).

**Fake protocol.** `fake_lending` and `fake_adapter`, test-only, meet
the rules above. A receipt is worth `claim / receipts`; the pool's
admin can lower `claim` (a loss), take liquidity (a shortage) or
raise both (a gain), and can mint receipts. They are in the blueprint
for devnet and testnet. Never allow-list them on mainnet.

The first real protocol is an open question.

## Transactions

All of them are checked by the vault logic, and all continue the state
UTxO to the exact `vault` address with the state NFT.

### Create

- Spend `seed`. Mint the state NFT, both root tokens and the genesis
  marker; nothing else under the `vault` policy.
- `VaultParams` must pass `params_are_valid`.
- No `vault` input is spent.
- Exactly four `vault` outputs, in order: the state UTxO, the senior
  root, the junior root and the genesis UTxO, each at the exact vault
  address with no reference script. Both roots start with
  `next = queue_end`. The genesis UTxO holds the marker and lovelace
  only, with no datum.
- A sponsor commitment `c >= 0` is booked, not minted:
  `junior_shares = junior_value = sponsor_locked = c`. The state
  UTxO holds `c` of `asset` plus `min_utxo` lovelace.
- Senior starts empty, `deployed` empty, `wound_down` false.
- `sponsor` passes the same payable-address check as a Request owner.
- A single certificate stakes the vault: either it registers
  `vault_stake` and delegates it to the pool and Always Abstain, with
  deposit `stake_deposit > 0`; or, if `vault_stake` is already
  registered, it only delegates the same way, with
  `stake_deposit = 0`.

### PlaceOrder (anyone)

- Creates one order UTxO at the exact vault address, with no
  reference script and an inline `DepositOrder`:
  `{ owner, tranche, min_utxo, expires_at }`. Its value is exactly
  the order token, `min_utxo > 0` lovelace and `amount > 0` of
  `asset` (in an ADA vault, `amount` is the lovelace above
  `min_utxo`).
- Mints exactly one order token; spends no `vault` input.
- `owner` passes the payable-address check (see *Request*). It
  receives the shares or the refund.
- Touches no shared UTxO, so vault traffic cannot block it.

### Fill (operator)

- Authorised by the operator (`authorization.is_authorized`): the
  Settings `operator` when the vault has Settings, else the
  `operator` parameter.
- Blocked if `deposits_paused` or `wind_down` is set in Settings, if
  `wound_down`, or unless the validity range ends before `maturity`.
- Spends the state UTxO, at least one order, and, when paying, one
  root and the nodes it pays. Reads the genesis marker as a
  reference input. Without it the state may be forged (see *Script
  wiring*, step 1).
- Each order must not have expired: the validity range ends before
  its `expires_at`.
- **Orders.** Priced in ledger input order, each at the book left by
  the ones before it: `floor(amount * shares_T / value_T)` T shares,
  which must be positive. A tranche with both shares and value at
  zero is empty and mints 1:1; one with exactly one of them at zero
  has no price and rejects the order. The operator chooses which
  orders go in, not their order.
- **Paying the queue (mandatory).** On the book after the orders, the
  Fill pays T's head entries by Settle's rules (seniors first,
  `admit_delay`, `junior_notice`, the junior floor, exact payouts,
  burns). It pays `fill_batch` entries, or fewer only when the next
  entry is not payable or the list ends. "Not payable" is proven from
  reference inputs:
  - paying nothing: the senior root, and the senior head if any; if
    the senior list is empty, the junior root and the junior head if
    any. Each head shown must not be payable;
  - stopping early: the next node of T, which must not be payable.
  Only the operator can repeat Fill, so this is what stops it from
  keeping Settle out and stalling exits. Paying one tranche per Fill
  is enough: each Fill moves the queue forward while anything is
  payable.
- While the head entry is unpaid only because the reserve cannot
  cover it, Fill is refused, so a Recall can land. If the protocol
  has no liquidity, deposits therefore stop too.
- The validity range is at most `max_validity_width` wide. Otherwise
  an early lower bound would make every head look too young to pay.
  So the operator can delay a payable entry by at most that width.
- Outputs are positional: the state, the root (when paying), one
  payout per paid entry, then one share output per order, in input
  order. Each share output is at the order's exact `owner`, with no
  datum or reference script, exactly the minted shares, and at least
  the order's `min_utxo` lovelace. One output therefore cannot
  satisfy two orders.
- Mints exactly the shares, burns exactly one order token per order,
  plus what the payouts burn.
- If any senior shares are minted or juniors paid, the final state
  keeps `junior_value * 10_000 >= min_junior_bps * total`.
- Fill time is the operator's choice. It runs Harvest too, so it can
  time its own deposits around a booking more reliably than others
  (see *Harvest*, *Yield capture*). Accepted as trust in the operator.
  Exits never depend on that trust.

### Cancel (owner, or anyone after expiry)

- Spends exactly one order and returns its exact value, less the
  order token, to `owner`, with no datum or reference script. Burns
  the order token. No other `vault` input or output.
- Authorised by the owner's payment credential, or by anyone once the
  validity range starts at or after `expires_at`. The expiry path
  means an order the operator never fills is always returned, even
  to a script owner that cannot authorise.
- Reads no state, so it works while paused, after wind-down and after
  Close.

### Request withdrawal (tranche T)

- Spends no `vault` input and reads nothing: no reference input, not
  the state, not Settings. No other transaction can block or
  invalidate it.
- Exactly one `vault` output: a new **unlinked** node of T, at the
  exact vault address, with no reference script and
  `next = queue_unlinked`.
- Redeemer `Request { tranche, seed }`. The transaction spends
  `seed`; the node's key is derived from it (see *Queue*). Mints
  exactly its node token.
- The owner must be an address Settle can pay, or the queue would
  block for good:
  - payment and stake credential hashes are 28 bytes, and the stake
    part is absent or inline (no pointer); otherwise the payout
    output fails at the ledger;
  - the payment credential is not the `vault` script: such a payout
    would be a second vault output, which Settle rejects.
- The node holds at least one share. There is no minimum request:
  any holder can exit. Spam is bounded by cost, not by a minimum
  (see *Queue*, *Spam*).
- The entry records `inserted_at` = the **upper** bound of the
  transaction's validity range, whose width must be at most
  `max_validity_width`. The upper bound is never earlier than the
  real time, so an entry cannot be backdated (aiken-design-patterns
  *Validity Range Normalization*).
- Requests are irrevocable: there is no cancel transaction in v1.
- Allowed while paused, after wind-down and after Settings `Close`.

### Admit (permissionless, tranche T)

Links a run of unlinked nodes into T's list after one anchor.

- Spends the anchor A (T's root, or a linked node of T) and `k >= 1`
  unlinked nodes of T, each authenticated by its token. No other
  `vault` input; reads nothing. Every spent element is of tranche T.
- The anchor is the one input whose link is not `queue_unlinked`. An
  unlinked node can never anchor: linking after it would leave the
  run unreachable from the root.
- Order must hold strictly:
  `pos(A) < pos(n1) < ... < pos(nk) < A.next`, where `A.next` is
  the position stored in A's link (`queue_end` sorts last). The root
  sorts first.
- Each `n_i` must have `next == queue_unlinked` exactly.
- Each output is matched to its input by its root or node token, not
  by input order (the ledger sorts inputs).
- Outputs, in order: A, then `n1 .. nk`, each continued with the same
  address and value and only its link changed, except for an optional
  lovelace top-up (see *Vault state*, *Queue UTxO top-up*). Every
  link written holds the **exact** position of the node it points to:
  - A's new link is `(n1.inserted_at, n1.key)`;
  - each `n_i`'s link is the exact position of `n_(i+1)`;
  - `nk`'s link is A's old link, copied unchanged.
  A link with any other position would let a later Admit insert a
  node out of order.
- No other `vault` output. No mint or burn.
- Allowed in any vault state.
- **Reachability.** Every linked node is reachable from its root, and
  links hold exact positions: Create starts each list empty, Admit
  splices a sorted run after a reachable anchor, and Settle removes
  a prefix. Settle relies on this when it walks from the root.
- One anchor per transaction. The batch limit `k` comes from
  execution budget benchmarks.

### Settle (permissionless)

- Redeemer `Settle { tranche }`. Pays T's first `k >= 1` nodes in
  list order:
  - senior nodes in any state;
  - junior nodes only while the senior queue is empty, shown by the
    senior root as a reference input with `next = queue_end`.
- Each paid node must be at least `admit_delay` old: the validity
  range's finite lower bound is at least `inserted_at + admit_delay`.
  This gives keepers and owners time to link older nodes first (see
  *Queue*, *Withholding*).
- Spends the state UTxO, T's root and exactly the `k` nodes reached
  by following links from the root, all linked; no other `vault`
  input. Input order does not matter. Each link must hold the exact
  position of the node it reaches, and each paid node must be of
  tranche T.
- The root continues with the same address and value, its link set to
  the last paid node's `next`, except for an optional lovelace
  top-up (see *Vault state*, *Queue UTxO top-up*).
- Each entry is priced in sequence: it is paid at the price left by
  the entries before it.
- Outputs are positional (0-indexed): `outputs[0]` is the state,
  `outputs[1]` the root, `outputs[2 + i]` pays the i-th paid node.
  One payout therefore cannot satisfy two entries. Each payout is at
  the entry's exact owner address, with no datum and no reference
  script. It holds `amount = floor(shares * value_T / shares_T)` of
  `asset` plus the entry's `min_utxo` lovelace, with:
  - tokens (everything but lovelace) exactly as owed;
  - lovelace **at least** as owed. The settler may add lovelace, so
    a rise in `coinsPerUTxOByte` cannot make a payout unpayable and
    freeze the queue. This matters more now that one-share requests
    are allowed: their payouts are mostly min-UTxO.
- Burns exactly the paid shares and each paid node's token.
- Paid only from the reserve (the state value check).
- A junior payout must leave
  `junior_value * 10_000 >= min_junior_bps * total`, unless
  `wound_down`. If it would not, juniors wait. This is intended
  behaviour. Paying juniors only lowers junior's share, so checking
  the final state covers every payout in the batch.
- A junior entry is payable only once the validity range's finite
  lower bound is at least `inserted_at + junior_notice`, unless
  `wound_down`. An entry still in its notice period holds up the
  junior entries behind it (strict order). `inserted_at` is the
  Request's upper bound, so a junior waits at least until then, even
  with `junior_notice = 0`.
- **All-or-nothing** (a contract-simplification choice). An entry is
  paid in full or not at all. If the reserve cannot cover the head
  entry, settlement stops there and a recall is due for the
  shortfall. Partial fills would need a continuing entry output,
  with datum-hijacking and value checks, so they are left out.
  The cost: one large entry holds up everyone behind it until the
  recall lands.
- The maximum batch size is set from execution budget benchmarks.

### Deploy (operator)

- Operator only, as Fill.
- Blocked unless deposits are open: not paused, not wound down,
  before `maturity`, no Settings `wind_down`.
- Refused while any queue entry is payable, or waiting only on a
  Recall, proven from reference inputs as in Fill. Otherwise the
  operator could repeat Deploy to keep Settle out.
- Moves `amount` of reserve into a usable adapter's protocol for
  receipts (see *Adapters*). The position's principal grows by
  `amount`, its receipts by those received; nothing else changes.
- Principal at the adapter stays within its effective cap: the
  parameter cap, or with Settings the lower of the parameter and
  Settings caps.
- `deployed` may not exceed `max_deployed_entries` entries.
- Afterwards `reserve * 10_000 >= min_reserve_bps * total`.
- Validity range at most `max_validity_width` wide.

### Recall (permissionless)

- Redeems `r` of a position's `R` receipts back into the reserve.
- Allowed when the vault is wound down, or the reserve is below its
  floor, or the queue's head (senior's, or junior's when the senior
  queue is empty) needs more than the reserve holds.
- Allowed for any adapter with a position, even one the admin
  removed from Settings `adapters`; reads no Settings, so it works
  while paused and after Settings `Close`.
- Any adapter may be recalled first; there is no fixed order, so a
  protocol without liquidity never blocks one that has it.
- Must make progress: it redeems the whole position, or pays at least
  one queue entry, or the reserve floor was broken before it and
  holds after it. Otherwise redeeming one receipt every block would
  hold the state UTxO and keep exits out.
- Retires `floor(principal * r / R)` of principal, all of it when
  `r = R`. The amount returned less that is the gain, split by the
  yield script, or the loss, charged to junior first, then senior.
  Losses are recognised when realised, here.
- Then pays the queue on the new book exactly as Fill does: up to
  `fill_batch` entries of one tranche, fewer only when the next is
  not payable. An entry the reserve still cannot cover counts as not
  payable: the vault is **stalled**, the queue order is kept, and
  settlement resumes when the protocol has liquidity.
- Outputs, in order: the state, the paid tranche's root (when
  paying), one payout per paid entry.
- Validity range at most `max_validity_width` wide.
- **Partial liquidity (accepted for v1).** A Recall that cures
  nothing is refused even when the protocol cannot pay more. If its
  liquidity only ever arrives in amounts smaller than what the head
  still lacks, and others take it first, exits wait. Liquidity can
  no longer be built up over several Recalls.
- Over-recall is accepted: while allowed, a Recall may redeem more
  than the shortfall. It costs yield and realises existing losses
  earlier; the operator can deploy again.
- Whoever triggers a Recall chooses when, within the conditions
  above, a loss is realised. Juniors cannot avoid that timing.

### Harvest (permissionless)

ADA vaults only: rewards are lovelace.

- Spends the state UTxO; one `vault` output, the state.
- Withdraws the full reward balance `R > 0` of `vault_stake` (the
  ledger allows nothing less).
- Only `senior_value` and `junior_value` change. Neither falls, and
  together they grow by exactly `R`, so the reserve grows by `R`.
- A tranche with no shares gains nothing; with no shares in either
  tranche, Harvest is refused. Rewards then wait for a later Harvest,
  or go to the sponsor at Close.
- The yield script must run (withdraw-0 from `yield_script`); it
  decides the split.
- No mint, no Settings read: allowed while paused, after wind-down
  and after Settings `Close`.
- Keepers harvest every epoch. Rewards arrive about two
  epochs after they are earned, so a late depositor shares in some
  earlier rewards; harvesting often keeps that small.

### Yield split

`pro_rata_yield(junior_bonus_bps)` checks one split. Its redeemer is
`YieldSplit`: the book before booking, the amount `y` and senior's
part. The vault logic requires that redeemer, with its own book and
`y`, so the script needs no access to the state; payouts in the same
transaction (Recall) cannot disturb it. Weights are the tranche
values before booking; a tranche with no shares weighs 0; if both
weights are 0, share counts are used.

- senior's pro-rata part:
  `p = floor(y * w_senior / (w_senior + w_junior))`;
- if junior has shares, `floor(p * junior_bonus_bps / 10_000)` of it
  moves to junior;
- junior gets the rest, so rounding goes to junior and the split
  always adds up to `y`.

The vault logic checks only what every split must respect: neither
part is negative, and a tranche with no shares gets nothing. A
different split is a different script and a new vault instance, never
an upgrade.

**Yield capture (accepted for v1).** Yield raises the share price only
when booked, at Harvest or at a gainful Recall, and payouts are priced
at Settle. So a depositor can buy in just before a booking, request
after it, and be paid at the higher price once `admit_delay` passes,
taking `D / (V + D)` of the tranche's share of that yield from
holders who earned it. Bounded by the junior floor (senior deposits)
and `junior_notice` (junior deposits); impossible while deposits are
closed. Per-harvest amounts are one epoch of rewards. Alternatives
are listed under *Future work*.

### Wind-down

- **WindDown** (permissionless). Latches `wound_down`, irreversibly.
  Allowed once the validity range lies entirely after `maturity`
  (never reads Settings, so Settings `Close` cannot block it), or
  while Settings signals `wind_down`. Only `wound_down` changes; the
  state must not already be wound down, so no one can spend the state
  UTxO for nothing.
- Deposits close. Every adapter is recalled. The queue drains seniors,
  then juniors; the junior floor and notice period no longer apply.
- **Release** (permissionless). Allowed once `wound_down`,
  `deployed` is empty and `sponsor_locked > 0`: no further loss is
  possible, so the lock protects no one. Mints exactly
  `sponsor_locked` junior shares and sets `sponsor_locked = 0`;
  nothing else changes (`junior_shares` already counts the lock).
  Outputs, in order: the state, then the sponsor's shares at
  `sponsor` (exactly those tokens, no datum). The sponsor then exits
  through the queue like any junior, behind seniors and earlier
  juniors. Paying the sponsor directly instead would let them jump
  ahead of waiting seniors.
- **Close** (permissionless). Allowed only once wound down with the
  whole book at zero: both tranches' shares *and* values,
  `sponsor_locked` and `deployed`. Empty queues are not enough:
  shares still held in wallets, and unlinked requests, are claims on
  the reserve.
  - Spends exactly the state, both roots (each with
    `next = queue_end`) and the genesis UTxO; no `vault` output.
  - Burns exactly the state NFT, both root tokens and the genesis
    marker.
  - Withdraws `vault_stake`'s remaining rewards `R` (possibly 0); the
    withdrawal is required, so no one can close and strand them.
  - Deregisters `vault_stake` if `stake_deposit > 0`.
  - `outputs[0]` pays `sponsor` at least all their lovelace plus `R`
    plus `stake_deposit`, with no tokens and an inline datum holding
    the state policy. The tag
    stops one output satisfying the Close of two vaults with the same
    sponsor (double satisfaction). A script `sponsor` must accept that
    datum.
- **Accepted residual risk.** If any holder never redeems, the vault
  never closes and the sponsor's min-UTxO lovelace in the state,
  roots and genesis UTxOs (a few ADA) stays locked for good. The
  holder's claim stays redeemable for good. No holder's funds are
  ever at risk. A deadline that cancels unredeemed claims was
  rejected: it would break the deterministic-withdrawal promise.

## Junior exits

Shares are fungible, so the vault cannot tell when a given share was
deposited, and a per-deposit lock-up cannot be enforced. v1 uses
instead:

- a **notice period**: a junior entry is paid no earlier than
  `junior_notice` after it was queued (see *Request* and *Settle*);
- the **`min_junior_bps` floor**: no junior payout may break it.

Purpose: a junior who sees a loss coming cannot leave at once. If the
loss is recognised within `junior_notice`, the junior still bears
it. Losses are recognised when realised, so this protects seniors
only from losses realised within the notice period.

Requests are irrevocable, so a junior cannot queue early and keep a
running notice period as a free option.

**Senior priority can starve juniors.** Juniors are paid only while
the senior list is empty. One actor can keep it non-empty by cycling
a senior deposit through request, payout and re-deposit; the capital
comes back each round, so the cost is fees. Juniors then wait until
wind-down closes deposits, after which the senior list drains in
finite time. Worst case: until `maturity`. Accepted for v1;
alternatives are listed under *Future work*.

## Invariants

1. **Conservation.** The accounting identity holds after every
   transaction, with reward withdrawals counted as inflow.
2. **Authenticated state.** Exactly one state UTxO, holding the state
   NFT, at the exact `vault` address.
3. **Order.** Over linked entries:
   - A senior entry is paid only after every earlier linked senior
     entry.
   - A junior entry is paid only while the senior list is empty, and
     after every earlier linked junior entry.
   - Every paid entry is at least `admit_delay` old.
   An entry left unlinked longer than `admit_delay` can be overtaken
   (see *Queue*).
4. **Exact payout.** Each entry pays its owner's datum address exactly
   once, and burns exactly its shares.
5. **Loss order.** Losses reduce `junior_value` to zero before
   `senior_value`.
6. **Junior floor.** No senior fill or junior payout breaks
   `min_junior_bps`, except after wind-down.
7. **Admin bound.** No path authorised only by the admin changes values,
   shares or `deployed`, and no admin setting can send funds outside
   the `adapters` parameter or above its caps.
8. **Exits never paused.** Request, settle and recall do not read
   `deposits_paused` and do not require the Settings reference input.
   No actor can keep the state UTxO from Settle: every Fill also pays
   the queue.
9. **Capped deployment.** Per-adapter `cap` and `min_reserve_bps`
   hold after every deploy.
10. **Rounding.** Every division rounds in the vault's favour.

## Attack classes to answer per transaction

- Double satisfaction: one output counted for two queue entries.
- Datum hijacking: a continuing state or entry output sent elsewhere.
- Unexpected assets: dust or extra tokens added to vault outputs.
- Withdraw-0 bypass: an unpinned script hash.
- Reward theft: a `vault_stake` withdrawal riding along on any
  transaction but Harvest or Close.
- Unpayable payee: an owner or sponsor address the ledger cannot pay
  (malformed hash, pointer), which would block its queue.
- Queue insertion: skipping ahead, withholding others' admission, or
  racing the insertion point.
- State contention: repeating state spends to keep Settle out.
- Order theft: an order UTxO spent by any transaction but its Fill or
  Cancel.
- Third-party risk: an adapter's protocol is upgraded by its admin.

## Library usage

| Module                                  | Used | Reason if not          |
|-----------------------------------------|------|------------------------|
| `contracts_library/settings`            | yes  |                        |
| `contracts_library/authorization`       | yes  | Settings admin, Fill operator, Cancel owner. |
| `contracts_library/withdraw_zero`       | yes  | Not for `vault_stake`: must accept delegation and deregistration. |
| `contracts_library/upgradeability`      | no   | Variants are new instances by design. |
| one-shot mint (`vault_state`)           | ours | The library has no one-shot policy helper. |
| linked list (aiken-design-patterns)     | no   | See *Queue*: nodes hold shares; batch Settle. |
| `contracts_library/dao`                 | no   | No governance token or DAO. |

contracts-library is pre-release and not audited (v0.1.0). It is in
scope for our audit.

## Open questions

### Decisions needed

1. **Which real lending protocol comes first?** (*Adapters*) It must
   be direct-interaction, keep its state in an NFT-authenticated
   UTxO, allow script-owned positions, and make a position's ADA
   value computable from that state.

2. **Integer width bound.** (*Vault state*) The state datum's size
   bound needs a maximum width for share and value fields, which can
   grow if a tranche's price collapses.

### Defaults pending review

3. **Harvest cadence.** (*Harvest*) Every epoch.
4. **`admit_delay`.** (*Queue*, *Settle*) A few minutes. Every exit
   waits at least this long; keepers and owners need that time to
   link older nodes.
5. **Batch sizes.** (*Settle*, *Admit*, *Fill*, *Recall*) Nodes paid
   per Settle, linked per Admit, and `fill_batch`, from execution
   budget benchmarks. A Recall with a gain must fit `fill_batch`
   payouts.

6. **State UTxO margin.** (*Vault state*) The margin Create adds
   above the largest state UTxO's minimum. Default 0. It only covers a
   rise in `coinsPerUTxOByte`.

### Assumptions to confirm

7. **Reward withdrawal under Always Abstain.** (*Staking*) Conway
    rejects reward withdrawals from credentials not delegated to a
    DRep (`cips/CIP-0181`). `vault_stake` delegates to Always Abstain;
    that must be enough for Harvest to withdraw.

### Future work (not in v1)

8. **Asymmetric Settings timing.** (*Settings*) Risk-reducing
    changes (pause, remove an adapter) take effect at once,
    risk-adding ones after `apply_delay`. contracts-library Settings
    applies one delay to every change, so this needs a library
    feature or our own logic.

9. **Admin rotation.** (*Settings*) The admin credentials are fixed
    parameters of the Settings instance the vault pins. Rotating
    means a new vault, or an M-of-N script that manages its own
    signer set.

10. **`max_request` cap.** (*Settle*) Cap the size of one queue
    entry, so one entry cannot hold up the queue for long. Splitting
    does not change the holder's place in line.

11. **Partial fills.** (*Settle*) Left out to keep the contract
    simple.

12. **Order/batcher-based lending protocols.** (*Adapters*) Need a
    "funds in flight" state and a new stall mode.

13. **Open-ended vaults.** (*Settings*) `maturity` is mandatory so
    that Settings `Close` cannot strand the sponsor lock. An
    open-ended vault needs another answer, e.g. a guard script in
    Settings' `apply_auth` slot that refuses `Close` until the vault
    has wound down.

14. **Junior exit windows.** (*Junior exits*) Junior entries settle
    only during fixed windows. A per-vault option alongside the
    notice period.

15. **Juniors locked until maturity.** (*Junior exits*) The strongest
    buffer, with liquidity only by selling shares. Not viable as the
    only rule, because vaults may be very long-lived; a per-vault
    option.

16. **Juniors wait only for earlier seniors.** (*Junior exits*) A
    junior entry is payable when the senior list is empty or the
    senior head was requested after it. Ends starvation; seniors keep
    priority in value (the junior floor) but not in time.

17. **Maximum junior wait.** (*Junior exits*) Seniors first, but a
    junior entry older than a `max_junior_wait` parameter is payable
    regardless. Bounds starvation.

18. **Mark-to-market losses.** (*Recall*, *Junior exits*) v1
    recognises a loss when realised, on recall, so holders who see a
    loss coming can exit at the old share price before it is booked.
    Re-valuing positions through their adapters on every settlement
    closes that, but the price read at settlement can be manipulated.

19. **Gradual yield release.** (*Harvest*) Booked yield goes into a
    pending amount that flows into tranche values over a fixed
    window, so a late depositor gets only what is released while they
    hold. Costs: a term in the accounting identity, time-dependent
    pricing, holders who leave mid-window forgo unreleased yield, and
    yield still pending when the last holder exits would block Close
    without a release rule.

20. **Fills priced after the next yield event.** (*Fill*) An order
    mints shares at the price after the next booking. Closes yield
    capture exactly, with no exit friction; every deposit waits up to
    an epoch.
