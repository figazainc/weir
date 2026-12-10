# Weir vault protocol

> **Status: draft.** No code implements this yet. Items marked
> **Open** are undecided; items marked **Proposed** are a default
> pending review.

## Overview

A vault holds a single asset (ADA in the first instance). Depositors
choose one of two tranches:

- **senior**: protected;
- **junior**: absorbs losses first, in exchange for a yield bonus.

Part of the capital stays in the vault as a **reserve**. The rest is
deployed into allow-listed on-chain ADA lending protocols through
**adapters**.

Withdrawals go through a **deterministic queue**:
- all senior requests are paid before any junior request;
- within a tranche, requests are paid in arrival order.

Anyone can process the queue.

The vault is optionally administered through a contracts-library
Settings instance. The admin can never move funds.

## Design principles

1. **The deterministic withdrawal promise is never broken.** No
   admin action, pause or setting blocks the queue, recalls or
   withdrawals.
2. **The admin never touches funds.** The admin cannot move assets,
   mint shares or change tranche balances.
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
| `settings`           | `None` (no admin) or `Some(settings NFT)`.          |
| `stake_pool`         | Initial pool for the reserve's stake.               |
| `maturity`           | Time. After it, anyone latches wind-down. Mandatory. |
| `min_request`        | Smallest withdrawal request, in `asset` value.      |
| `junior_notice`      | Time a junior entry waits after insertion before it can be paid. |
| `max_validity_width` | Widest validity range accepted on a request transaction. |
| `seed`               | One-shot `OutputReference` for the vault state NFT. |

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

- **Vault state NFT.** One-shot, minted from `seed`. Authenticates the
  vault state UTxO. Never leaves the vault address.
- **Share tokens.** One policy, two asset names: `senior` and `junior`.
  Fungible. The quantity minted or burned is constrained across the
  whole policy.
- **Queue node tokens.** One per queue entry, plus list anchors.
  Authenticate queue UTxOs.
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
- `adapters: List<AdapterEntry>`. Each entry is
  `{ adapter_hash, state_nft_policy, cap }`.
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
- the allow-list and caps are fixed parameters;
- `maturity` is the only wind-down trigger.

## Vault state

The state UTxO sits at the `vault` address with the state NFT and an
inline datum. Proposed fields:

- `senior_shares`, `junior_shares`: share supply per tranche.
- `senior_value`, `junior_value`: book value per tranche, in `asset`.
- `deployed: Pairs<AdapterHash, Int>`: principal at each adapter.
- `queue`: head and tail references and a sequence counter, per
  tranche list.
- `sponsor_locked: Int`: junior shares held in the sponsor lock.
- `wound_down: Bool`.

**Accounting identity**, kept by every transaction:

```
senior_value + junior_value == reserve + sum(deployed)
```

`reserve` is the vault asset held in vault-address UTxOs, excluding
the min-UTxO lovelace.

**Min-UTxO lovelace** belongs to whoever created the UTxO, and goes
back to them when it is consumed. It is never counted in `reserve`
or in tranche values:

| UTxO             | Funded by                 | Returned                     |
|------------------|---------------------------|------------------------------|
| Vault state      | Sponsor, at creation      | When wind-down completes     |
| Queue entry      | Requester                 | Added to the payout          |
| Sponsor lock     | Sponsor                   | When the lock is released    |
| Adapter position | Deployed amount           | On recall (counts as principal) |

Each UTxO records its min-UTxO amount in its datum, because the
required minimum follows a protocol parameter that can change.
Requests below `min_request` are rejected, so dust entries cannot
fill settlement batches.

Share price per tranche is `value / shares`. Rounding always favours
the vault.

## Validators

All transaction rules live in one withdraw-0 script, `vault_logic`.
The other scripts only require that it ran (contracts-library
`withdraw_zero`, aiken-design-patterns *Stake Validator*).

| Script        | Kind        | Rule                                         |
|---------------|-------------|----------------------------------------------|
| `vault`       | spend       | `vault_logic` withdrawal present.            |
| `shares`      | mint        | `vault_logic` withdrawal present.            |
| `queue_nodes` | mint        | `vault_logic` withdrawal present.            |
| `vault_logic` | withdraw-0  | All transitions below.                       |
| `vault_stake` | stake       | Vault address stake credential. See *Staking*. |
| `yield`       | withdraw-0  | Splits realised yield (parameter).           |
| adapters      | withdraw-0  | Read state, value positions in `asset`.      |
| Settings      | library     | Precompiled in `@contracts-library/meshjs`.  |

Each withdraw-0 script's `publish` handler is
`withdraw_zero.accept_registration`, except `vault_stake` (see
*Staking*). Deregistration is refused, so
each script's registration deposit is never refunded.

Script hashes are fixed parameters, never taken from a datum or
redeemer.

**Open:** the order in which parameters are applied, to break the
circular dependency between `vault`, `vault_logic` and `shares`.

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
- **`withdraw`** requires `vault_logic` to run (see *Harvest*).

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
- the adapter is in the allow-list, except for recalls (see below).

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

- Spend `seed`. Mint the state NFT and the queue anchors.
- If there is a sponsor commitment: mint junior shares into the
  sponsor lock UTxO.
- `deployed` starts empty.

### Deposit (tranche T)

- Blocked if `deposits_paused` or `wound_down`.
- Mint `floor(amount * shares_T / value_T)` T shares. The first
  deposit into an empty tranche mints 1:1.
- **Senior:** after the deposit,
  `junior_value * 10_000 >= min_junior_bps * total`.

### Request withdrawal (tranche T)

- Lock T shares in a new queue entry at the vault address. Its datum
  holds the owner's payout address (full address), the tranche, a
  sequence number from the vault counter, and its min-UTxO amount.
- The shares' value must be at least `min_request`.
- The entry records `inserted_at` = the **upper** bound of the
  transaction's validity range, whose width must be at most
  `max_validity_width`. The upper bound is never earlier than the
  real time, so an entry cannot be backdated (aiken-design-patterns
  *Validity Range Normalization*).
- Requests are irrevocable: there is no cancel transaction in v1.
- Append the entry at the tail of T's list.
- Allowed while paused and after wind-down.

### Settle (permissionless)

- Pay entries strictly in order:
  - senior list head first;
  - junior entries only while the senior list is empty.
- Each paid entry:
  - burns its shares and node token;
  - pays `floor(shares * value_T / shares_T)`, plus the entry's
    min-UTxO lovelace, to the exact payout address;
  - is paid only from the reserve.
- A junior payout must leave
  `junior_value * 10_000 >= min_junior_bps * total`, unless
  `wound_down`. If it would not, juniors wait. This is intended
  behaviour.
- A junior entry is payable only once the validity range's lower
  bound is at least `inserted_at + junior_notice`, unless
  `wound_down`. An entry still in its notice period holds up the
  junior entries behind it (strict order).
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
- Moves reserve to an allow-listed adapter's position, up to the
  adapter's `cap`.
- Afterwards `reserve * 10_000 >= min_reserve_bps * total`.

### Recall (permissionless)

- Moves funds from an adapter's position back into the reserve.
- Allowed for any adapter with `deployed > 0`, even one removed from
  the allow-list.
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
- The sponsor lock is released last, after both lists are empty.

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

## Invariants

1. **Conservation.** The accounting identity holds after every
   transaction, with reward withdrawals counted as inflow.
2. **Authenticated state.** Exactly one state UTxO, holding the state
   NFT, at the exact `vault` address.
3. **Order.**
   - A senior entry is paid only after every earlier senior entry.
   - A junior entry is paid only while the senior list is empty, and
     after every earlier junior entry.
4. **Exact payout.** Each entry pays its owner's datum address exactly
   once, and burns exactly its shares.
5. **Loss order.** Losses reduce `junior_value` to zero before
   `senior_value`.
6. **Junior floor.** No senior deposit or junior payout breaks
   `min_junior_bps`, except after wind-down.
7. **Admin bound.** No path authorised only by the admin changes values,
   shares or `deployed`.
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
- Queue insertion: skipping ahead in, or griefing, the tail.
- Third-party risk: an adapter's protocol is upgraded by its admin.

## Library usage

| Module                                  | Used | Reason if not          |
|-----------------------------------------|------|------------------------|
| `contracts_library/settings`            | yes  |                        |
| `contracts_library/authorization`       | yes  |                        |
| `contracts_library/withdraw_zero`       | yes  | Not for `vault_stake`: must accept delegation. |
| `contracts_library/upgradeability`      | no   | Variants are new instances by design. |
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

### Proposed defaults awaiting review

3. **Recall order.** (*Recall*) When several adapters hold positions,
   recall them in a fixed order (e.g. by adapter hash). The order
   must be deterministic so the queue's timing is predictable.

4. **Harvest cadence.** (*Harvest*) Keepers harvest staking rewards
   every epoch. Rewards arrive about two epochs after they are earned,
   so a depositor who joins just before a harvest shares in rewards
   earned before they joined. Frequent harvests keep that small.

5. **`VaultSettings` fields** (*Settings*) and **vault state fields**
   (*Vault state*) are sketches. Final layouts come with the
   validators.

### To verify or work out

6. **Native-script admin.** (*Parameters*) Check that an M-of-N
   native-script credential registers and approves through the
   library's `is_authorized` (a withdraw-0 withdrawal), as the
   library expects.

7. **Reward withdrawal and DRep delegation.** (*Staking*) Conway
   rejects reward withdrawals from credentials not delegated to a
   DRep (`cips/CIP-0181`). Check that `vault_stake`, delegated to
   *Always Abstain*, can withdraw rewards.

8. **Parameter application order.** (*Validators*) `vault`,
    `vault_logic` and `shares` refer to each other's hashes. Pick an
    order of applying parameters that breaks the cycle, e.g. one
    script finds another through the state NFT instead of a hash
    parameter.

9. **Maximum batch size.** (*Settle*) Set from execution budget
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
