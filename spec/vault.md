# Weir vault protocol

> **Status: draft.** Create, Deposit, Request and Settle are implemented
> (`on-chain/validators/`). **The code lags this spec:** its Request
> appends at the tail directly; unlinked nodes, Admit, `admit_delay`
> and position links are not built yet. Items marked **Open** are
> undecided; items marked **Proposed** are a default pending review.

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
| Senior  | Deposits into the senior tranche; queues withdrawals.    |
| Junior  | Deposits into the junior tranche; queues withdrawals.    |
| Sponsor | Creates the vault; may lock a junior commitment.         |
| Admin   | Optional M-of-N multisig. Changes settings via timelock. |
| Keeper  | Anyone. Builds settle, deploy, recall and harvest txs.   |

## Parameters (fixed at creation)

| Parameter            | Meaning                                             |
|----------------------|-----------------------------------------------------|
| `asset`              | Vault asset. Lovelace is a special case.            |
| `min_junior_bps`     | Junior's minimum share of total tranche value.      |
| `junior_bonus_bps`   | Share of senior yield moved to junior. 0 = pro-rata. |
| `min_reserve_bps`    | Reserve floor as a share of total vault value.      |
| `yield_script`       | Hash of the yield-distribution withdraw-0 script.   |
| `adapters`           | The only adapters ever usable: `List<AdapterEntry>`, each `{ adapter_hash, state_nft_policy, cap }`. Unique hashes, caps > 0. |
| `settings`           | `None` (no admin) or `Some(settings NFT)`.          |
| `stake_pool`         | Initial pool for the reserve's stake.               |
| `maturity`           | Time. After it, anyone latches wind-down. Mandatory. |
| `junior_notice`      | Time a junior entry waits after insertion before it can be paid. |
| `max_validity_width` | Widest validity range accepted on a request transaction. |
| `admit_delay`        | Minimum age of a node before Settle may pay it. **Proposed:** a few minutes. |
| `max_deployed_entries` | Most adapters holding principal at once (bounds the state datum). |
| `seed`               | One-shot `OutputReference` for the vault state NFT. |

`seed` is a parameter of `vault_state` and `stake_pool` of
`vault_stake`; the rest are `vault`'s `VaultParams` (see *Script
wiring*).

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
  withdraw-0 withdrawal.

**Open:** check on devnet that a native-script stake credential
registers and approves as `is_authorized` expects.

## Assets

- **Vault state NFT.** Policy `vault_state`, asset name `state`.
  One-shot, minted from `seed`. Authenticates the vault state UTxO.
  Never leaves the vault address.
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
  lovelace from the sponsor). No transition accepts it as an input,
  so it is never spent. Deposit reads it as a reference input: proof
  that Create ran (see *Script wiring*, step 1). Never spent, so the
  reference never goes stale.
- **Settings NFT.** From contracts-library. Authenticates the Settings
  UTxO. Read as a reference input.
- **Adapter positions.** Protocol-specific UTxOs or tokens. They are
  owned by a vault script credential and tracked per adapter in the
  vault state.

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
- deposits and deployments require it, so `Close` permanently stops
  them. That only reduces risk.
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
- the `adapters` parameter is the allow-list, with its caps;
- `maturity` is the only wind-down trigger.

## Vault state

The state UTxO sits at the exact vault address (payment `vault`,
stake `vault_stake`) with the state NFT and an inline `VaultState`
datum (`on-chain/lib/weir/types.ak`):

- `senior_shares`, `junior_shares`: shares per tranche.
  `junior_shares` includes `sponsor_locked`.
- `senior_value`, `junior_value`: book value per tranche, in `asset`.
- `deployed: Pairs<ScriptHash, Int>`: principal at each adapter.
- `sponsor: Address`: receives the sponsor lock and `min_utxo` at the
  end of wind-down.
- `sponsor_locked: Int`: junior shares booked to the sponsor. They
  are not minted until release, so no token can leave early.
- `min_utxo: Int`: the sponsor's lovelace in the state UTxO.
- `wound_down: Bool`.

The reserve is held in the state UTxO only. Every deposit, payout,
deploy and recall therefore touches that one UTxO, so they run one
at a time. That is accepted for v1.

**Accounting identity**, kept by every transaction:

```
senior_value + junior_value == reserve + sum(deployed)
```

`reserve` is the vault asset in the state UTxO, excluding
`min_utxo`. The state UTxO's value must be **exactly** the state
NFT, `min_utxo` lovelace and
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
| Adapter position | Deployed amount           | On recall (counts as principal) |

Each UTxO records its min-UTxO amount in its datum, because the
required minimum follows a protocol parameter that can change.

**State UTxO headroom.** `min_utxo` is fixed at Create, and nothing can
top it up later. If the state datum grew past what it covers, the
state output could fall below the ledger minimum as the reserve
drains, and every transition, exits included, would fail. So:
- the datum is **bounded**: `deployed` holds at most
  `max_deployed_entries` entries (enforced by Deploy), and every
  other field has a fixed shape. Integer widths still need a bound
  (share counts can grow if a tranche's price collapses); decided
  with Deploy (plan step 6);
- Create funds `min_utxo` for the **largest** datum, plus a margin,
  computed off-chain. A script cannot read protocol parameters, so
  this is checked when the vault is verified, not on-chain.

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
  requests with the same timestamp. Accepted.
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

All transaction rules live in one withdraw-0 handler, `vault_logic`.
It is the withdraw handler of the `vault` script, which also holds
the spend address and the share/queue-token policy, so all four share
one hash. The spend and mint handlers only require that the withdraw
handler runs (contracts-library `withdraw_zero`, aiken-design-patterns
*Stake Validator*).

| Script / handler     | Kind       | Rule                                     |
|----------------------|------------|------------------------------------------|
| `vault` spend        | spend      | Own withdraw handler runs.               |
| `vault` mint         | mint       | Own withdraw handler runs.               |
| `vault` withdraw     | withdraw-0 | `vault_logic`: all transitions below.    |
| `vault` publish      | publish    | `withdraw_zero.accept_registration`.     |
| `vault_state`        | mint       | One-shot state NFT. See below.           |
| `vault_stake`        | stake      | Vault address stake credential. See *Staking*. |
| `yield`              | withdraw-0 | Splits realised yield (parameter).       |
| adapters             | withdraw-0 | Read state, value positions in `asset`.  |
| Settings             | library    | Precompiled in `@contracts-library/meshjs`. |

`vault_logic` requires an exact set of `vault` inputs, `vault`
outputs and `vault`-policy mints for each transition, so nothing
rides along unchecked.

Each withdraw-0 script's `publish` handler is
`withdraw_zero.accept_registration`, except `vault_stake` (see
*Staking*). Deregistration is refused, so each script's registration
deposit is never refunded.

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
   exit. Deposit therefore requires the genesis marker, which only
   Create mints (review finding F4). Burning comes with wind-down.
2. `vault_stake(state_policy, settings, stake_pool)`. Finds the vault
   through the state NFT (see *Staking*).
3. `vault(params, state_policy, stake_script)`. Create checks that
   the state output is at exactly (`vault`, `vault_stake`).

The `vault` script cannot be the vault address's reward account: a
non-empty reward account must be withdrawn in full
(aiken-design-patterns README, *Governance validation*), so a
withdraw-0 would fail once rewards accrue. Hence the separate
`vault_stake`.

Scripts `vault` names by hash (`yield`, adapters) are applied before
it and find the vault through the state NFT (`state_policy`). They
cannot take `vault`'s hash as a parameter.

### Staking

Staking rewards on the reserve are vault yield.

The `vault` address uses `vault_stake` as its stake credential, so
the reserve and queue-entry UTxOs are staked. Its handlers:

- **`publish`** accepts only:
  - registration;
  - delegation to `stake_pool` (the Settings value if there is a
    Settings instance, else the parameter);
  - vote delegation to the predefined *Always Abstain* option.

  It refuses deregistration and every other certificate.
- **`withdraw`** requires the state NFT to be spent in the same
  transaction, and so `vault_logic` to run (see *Harvest*).

Rewards are vault yield, so every `vault_logic` transition except
Harvest rejects a transaction that withdraws from `vault_stake`.
Without that, whoever builds any vault transaction could withdraw the
rewards to themselves.

Since delegation can only target the configured pool, anyone may
submit it; doing so is not a griefing vector. Changing the pool is a
Settings change, so with an admin it is timelocked, and with no admin
the pool is fixed for life. If that pool retires, rewards stop.
Principal is unaffected: delegating never moves ADA.

Vote delegation is fixed to Always Abstain, so no one directs the
vault's governance weight.

`withdraw_zero.accept_registration` is not used here, because this
credential must also accept delegation certificates.

**Open:** verify on devnet that withdrawals from a script stake
credential delegated to Always Abstain are accepted. Conway rejects
withdrawals from credentials with no DRep delegation
(`cips/CIP-0181`).

ADA deployed to a lending protocol is staked under that protocol's
credential, not ours.

### Adapters

An adapter is a withdraw-0 script for one lending protocol. Its
redeemer reports the vault's position value in `asset`. It must:

- read the protocol's state from a reference input carrying
  `state_nft_policy`;
- check the position UTxOs it values are owned by the vault's
  credential;
- derive the value only from that authenticated state, never from
  the redeemer alone.

`vault_logic` trusts a reported value only if:
- the adapter's hash is in the transaction's withdrawals; and
- the adapter is in the `adapters` parameter and, with a Settings
  instance, in Settings `adapters` too; recalls skip the Settings
  check (see below).

`state_nft_policy` always comes from the parameter.

Admission rule. A protocol qualifies only if:
- a position's ADA value can be read from an NFT-authenticated state
  UTxO;
- it accepts script-owned positions;
- it is **direct-interaction**: a deposit or withdrawal takes effect
  in the transaction that makes it.

Protocols that use orders filled later by an off-chain batcher are
excluded. Supporting them would need a "funds in flight" state in the
accounting identity, plus a new stall mode (a batcher that never
fills).

**Testing.** Adapters are tested against a **fake lending protocol**
we write for devnet and testnet. It is direct-interaction and keeps
its state in an NFT-authenticated UTxO, and tests can force losses
and liquidity shortages with it. It is test-only and never
allow-listed on mainnet.

**Open:** the first real protocol.

## Transactions

All of them are checked by `vault_logic`, and all continue the state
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

### Deposit (tranche T)

- Blocked if `deposits_paused` or `wind_down` is set in Settings, if
  `wound_down`, or unless the validity range ends before `maturity`.
- Spends the state UTxO and recreates it; no other `vault` input or
  output.
- Reads the genesis marker as a reference input. Without it the state
  may be forged (see *Script wiring*, step 1).
- Only `value_T` and `shares_T` change: `value_T` grows by the
  deposited `amount > 0`.
- Mint exactly `floor(amount * shares_T / value_T)` T shares, which
  must be positive. A tranche with both shares and value at zero is
  empty and mints 1:1. A tranche with exactly one of them at zero
  has no price, and deposits into it are rejected.
- **Senior:** after the deposit,
  `junior_value * 10_000 >= min_junior_bps * total`.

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
- **Proposed:** one anchor per transaction; the batch limit `k` is
  set from execution budget benchmarks (Open questions 9).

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

### Deploy (permissionless)

- Blocked if `deposits_paused` or `wound_down`.
- Moves reserve to a usable adapter's position (see *Adapters*), up
  to its effective cap: the parameter cap, or with Settings the lower
  of the parameter and Settings caps.
- `deployed` may not exceed `max_deployed_entries` entries.
- Afterwards `reserve * 10_000 >= min_reserve_bps * total`.

### Recall (permissionless)

- Moves funds from an adapter's position back into the reserve.
- Allowed for any adapter with `deployed > 0`, even one the admin
  removed from Settings `adapters`.
- Allowed when the reserve is short of the queue or the reserve
  floor, or after wind-down.
- **Proposed:** recall order by adapter, deterministic.
- Allowed while paused and after Settings `Close`.
- Gains above principal are split by the `yield` script.
- Losses: **Open**, tabled (realised vs mark-to-market).
- If the protocol has no liquidity, the vault is **stalled**: the
  queue order is kept and settlement resumes when liquidity returns.

### Harvest (permissionless)

- Withdraw the full reward balance of `vault_stake` into the reserve.
- The withdrawn amount counts towards conservation: the reserve grows
  by exactly that amount.
- The `yield` script splits it between tranches, like any other
  realised yield.
- **Proposed:** keepers harvest every epoch. Rewards arrive about two
  epochs after they are earned, so a late depositor shares in some
  earlier rewards; harvesting often keeps that small.
- Allowed while paused, after wind-down and after Settings `Close`.

### Wind-down

- Latched when `wind_down` is seen in Settings, or by anyone once
  `maturity` has passed. Irreversible.
- Deposits close. Every adapter is recalled. The queue drains seniors,
  then juniors.
- **Release** (permissionless). Allowed once `wound_down` and
  `deployed` is empty: no further loss is possible, so the lock
  protects no one. Mints the `sponsor_locked` junior shares to the
  `sponsor` address and sets `sponsor_locked = 0`; nothing else
  changes. The sponsor then exits through the queue like any junior,
  behind seniors and earlier juniors. Paying the sponsor directly
  instead would let them jump ahead of waiting seniors.
- **Close** (permissionless). Allowed only once `senior_shares == 0`
  and `junior_shares == 0`: every claim has been paid. Burns the
  state NFT, both roots and the genesis marker, and returns all their
  lovelace to `sponsor`. Empty queues are not enough: shares still
  held in wallets, and unlinked requests, are claims on the reserve.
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
it. How well this protects seniors depends on when losses are
recognised (Open questions 1).

Requests are irrevocable, so a junior cannot queue early and keep a
running notice period as a free option.

**Senior priority can starve juniors.** Juniors are paid only while
the senior list is empty. One actor can keep it non-empty by cycling
a senior deposit through request, payout and re-deposit; the capital
comes back each round, so the cost is fees. Juniors then wait until
wind-down closes deposits, after which the senior list drains in
finite time. Worst case: until `maturity`. Accepted for v1; the
alternatives are Future work 18 and 19.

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
6. **Junior floor.** No senior deposit or junior payout breaks
   `min_junior_bps`, except after wind-down.
7. **Admin bound.** No path authorised only by the admin changes values,
   shares or `deployed`, and no admin setting can send funds outside
   the `adapters` parameter or above its caps.
8. **Exits never paused.** Request, settle and recall do not read
   `deposits_paused` and do not require the Settings reference input.
9. **Capped deployment.** Per-adapter `cap` and `min_reserve_bps`
   hold after every deploy.
10. **Rounding.** Every division rounds in the vault's favour.

## Attack classes to answer per transaction

- Double satisfaction: one output counted for two queue entries.
- Datum hijacking: a continuing state or entry output sent elsewhere.
- Unexpected assets: dust or extra tokens added to vault outputs.
- Withdraw-0 bypass: an unpinned script hash.
- Reward theft: a `vault_stake` withdrawal riding along on a
  non-Harvest transaction.
- Unpayable payee: an owner or sponsor address the ledger cannot pay
  (malformed hash, pointer), which would block its queue.
- Queue insertion: skipping ahead, withholding others' admission, or
  racing the insertion point.
- Third-party risk: an adapter's protocol is upgraded by its admin.

## Library usage

| Module                                  | Used | Reason if not          |
|-----------------------------------------|------|------------------------|
| `contracts_library/settings`            | yes  |                        |
| `contracts_library/authorization`       | yes  |                        |
| `contracts_library/withdraw_zero`       | yes  | Not for `vault_stake`: must accept delegation. |
| `contracts_library/upgradeability`      | no   | Variants are new instances by design. |
| one-shot mint (`vault_state`)           | ours | The library has no one-shot policy helper. |
| linked list (aiken-design-patterns)     | no   | See *Queue*: nodes hold shares; batch Settle. |
| `contracts_library/dao`                 | no   | No governance token or DAO. |

contracts-library is pre-release and not audited (v0.1.0). It is in
scope for our audit.

## Open questions

Every item marked **Open** or **Proposed** above is listed here. Each
entry says why it matters and which options are on the table.

### Decisions needed

1. **When does a loss count?** (*Recall*, *Invariants* 5)
   Losses must reduce `junior_value` before `senior_value`, but the
   spec does not say *when* a loss is recognised.
   - *Realised:* only when a position is recalled for less than its
     principal. Robust, but slow: depositors can exit at the old
     share price before a known loss is booked.
   - *Mark-to-market:* re-value positions through their adapters on
     every settlement. Fair, but the price read at settlement time
     can be manipulated.
   Tabled. The first milestone and `docs/lifecycle.txt` assume
   realised.

2. **Which real lending protocol comes first?** (*Adapters*)
   It must meet the admission rule: direct-interaction, state in an
   NFT-authenticated UTxO, script-owned positions, ADA value
   computable from that state. Ideally it also has a testnet
   deployment; until one is chosen, testnet uses the fake protocol.
   Candidates must be checked against their current code, not
   against memory.

3. **Recall order.** (*Recall*) When several adapters hold positions,
   recall them in a fixed order (e.g. by adapter hash). The order
   must be deterministic so the queue's timing is predictable.

4. **Harvest cadence.** (*Harvest*) Keepers harvest staking rewards
   every epoch. Rewards arrive about two epochs after they are earned,
   so a depositor who joins just before a harvest shares in rewards
   earned before they joined. Frequent harvests keep that small.

5. **`VaultSettings` fields.** (*Settings*) A sketch; the final
   layout comes with deployments and wind-down.

6. **`admit_delay`.** (*Queue*, *Settle*) Every exit waits at least
   this long, so it should be short; it must still give keepers and
   owners time to link older nodes. Proposed: a few minutes, set from
   observed Admit latency on testnet.

### To verify or work out

7. **Native-script admin.** (*Parameters*) Check that an M-of-N
   native-script credential registers and approves through the
   library's `is_authorized` (a withdraw-0 withdrawal), as the
   library expects.

8. **Reward withdrawal and DRep delegation.** (*Staking*) Conway
   rejects reward withdrawals from credentials not delegated to a
   DRep (`cips/CIP-0181`). Check that `vault_stake`, delegated to
   *Always Abstain*, can withdraw rewards.

9. **Maximum batch sizes.** (*Settle*, *Admit*) Nodes paid per
    Settle and nodes linked per Admit, set from execution budget
    benchmarks.

### Future work (decided against for v1)

10. **Asymmetric Settings timing.** (*Settings*) Risk-reducing changes
   (pause, remove an adapter) would take effect at once, risk-adding
   ones after `apply_delay`. contracts-library Settings applies one
   delay to every change, so this needs a library feature or our own
   logic.

11. **Admin rotation.** (*Settings*) Unsupported: the admin
    credentials are fixed parameters of the Settings instance the
    vault pins. Rotating means a new vault, or an M-of-N script that
    manages its own signer set.

12. **`max_request` cap.** (*Settle*) Cap the size of one queue entry,
    so a large holder splits a withdrawal across several entries and
    one entry cannot hold up the queue for long. Splitting does not
    change the holder's place in line.

13. **Partial fills.** (*Settle*) Left out to keep the contract
    simple. Revisit if testnet shows real stalls.

14. **Order/batcher-based lending protocols.** (*Adapters*) Excluded.
    Supporting them needs a "funds in flight" state and a new stall
    mode.

15. **Open-ended vaults.** (*Settings*) `maturity` is mandatory in v1,
    so that Settings `Close` cannot strand the sponsor lock. An
    open-ended vault would need another answer, e.g. a guard script
    in Settings' `apply_auth` slot that refuses `Close` until the
    vault has wound down.

16. **Junior exit windows.** (*Junior exits*) Junior entries settle
    only during fixed windows (e.g. the last week of each quarter).
    Possible as a per-vault option alongside the notice period.

17. **Juniors locked until maturity.** (*Junior exits*) The strongest
    buffer, with liquidity only by selling shares. Not viable as the
    only rule, because vaults may be very long-lived; possible as a
    per-vault option.

18. **Juniors wait only for earlier seniors.** (*Junior exits*) A
    junior entry is payable when the senior list is empty or the
    senior head was requested after it (the root link already holds
    the head's position). Ends the starvation above. Cost: seniors
    keep priority in value (the junior floor) but not in time.

19. **Maximum junior wait.** (*Junior exits*) Seniors first, but a
    junior entry older than a `max_junior_wait` parameter is payable
    regardless. Bounds starvation; adds a parameter whose value sets
    how close it behaves to v1 or to item 20.
