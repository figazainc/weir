# Weir vault: future work

Changes considered for later versions of the vault in
[`vault.md`](vault.md), none of them part of v1. Section names in
parentheses refer to `vault.md`.

1. **Asymmetric Settings timing.** (*Settings*) Risk-reducing
   changes (pause, remove an adapter) take effect at once,
   risk-adding ones after `apply_delay`. contracts-library Settings
   applies one delay to every change, so this needs a library
   feature or our own logic.

2. **Admin rotation.** (*Settings*) The admin credentials are fixed
   parameters of the Settings instance the vault pins. Rotating
   means a new vault, or an M-of-N script that manages its own
   signer set.

3. **`max_request` cap.** (*Settle*) Cap the size of one queue
   entry, so one entry cannot hold up the queue for long. Splitting
   does not change the holder's place in line.

4. **Partial fills.** (*Settle*) Left out to keep the contract
   simple.

5. **Order/batcher-based protocols.** (*Adapters*) Need a
   "funds in flight" state and a new stall mode.

6. **Open-ended vaults.** (*Settings*) `maturity` is mandatory so
   that Settings `Close` cannot strand the sponsor lock. An
   open-ended vault needs another answer, e.g. a guard script in
   Settings' `apply_auth` slot that refuses `Close` until the vault
   has wound down.

7. **Junior exit windows.** (*Junior exits*) Junior entries settle
   only during fixed windows. A per-vault option alongside the
   notice period.

8. **Juniors locked until maturity.** (*Junior exits*) The strongest
   buffer, with liquidity only by selling shares. Not viable as the
   only rule, because vaults may be very long-lived; a per-vault
   option.

9. **Juniors wait only for earlier seniors.** (*Junior exits*) A
   junior entry is payable when the senior list is empty or the
   senior head was requested after it. Ends starvation; seniors keep
   priority in value (the junior floor) but not in time.

10. **Maximum junior wait.** (*Junior exits*) Seniors first, but a
    junior entry older than a `max_junior_wait` parameter is payable
    regardless. Bounds starvation.

11. **Mark-to-market losses.** (*Recall*, *Junior exits*) v1
    recognises a loss when realised, on recall, so holders who see a
    loss coming can exit at the old share price before it is booked.
    Re-valuing positions through their adapters on every settlement
    closes that, but the price read at settlement can be manipulated.

12. **Gradual yield release.** (*Harvest*) Booked yield goes into a
    pending amount that flows into tranche values over a fixed
    window, so a late depositor gets only what is released while they
    hold. Costs: a term in the accounting identity, time-dependent
    pricing, holders who leave mid-window forgo unreleased yield, and
    yield still pending when the last holder exits would block Close
    without a release rule.

13. **Fills priced after the next yield event.** (*Fill*) An order
    mints shares at the price after the next booking. Closes yield
    capture exactly, with no exit friction; every deposit waits up to
    an epoch.

14. **Integer cap on the state.** (*State UTxO headroom*) Refuse any state
    output holding an integer at or above 2^64, so the deposit that
    would push a share total past the sizing fails, not a later
    exit. Cost: a tranche whose price has collapsed takes only
    deposits small enough to stay under the cap.
