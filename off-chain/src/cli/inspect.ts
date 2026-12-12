// Read-only commands: show the vault, its queues and orders, and verify
// a deployed vault against what the spec leaves to verification time.

import { deserializePoolId } from "@meshsdk/core";

import { readPool } from "../fake_lending.js";
import { chainTime, decodeSettings, findSettingsUtxo } from "../settings.js";
import {
  accountInfo,
  GENESIS_TOKEN,
  juniorFloorHolds,
  payableFrom,
  readOrders,
  readQueue,
  readVault,
  reserveFloorHolds,
  reserveOf,
  type ScriptName,
  sponsorMinUtxo,
  stakeRewardAddress,
  type Tranche,
  type VaultParams,
  vaultRewards,
  yieldScriptHash,
} from "../vault.js";
import { type Command } from "./command.js";
import {
  type Context,
  formatAda,
  iso,
  loadVault,
  requireBlueprint,
  requirePool,
  settingsRefOf,
} from "./context.js";

const amount = (p: VaultParams, n: bigint) =>
  p.asset.policyId === "" ? formatAda(n) : `${n} units`;

/** `value / shares` to 6 places, or "-" for an empty tranche. */
function price(shares: bigint, value: bigint): string {
  if (shares === 0n) return "-";
  const scaled = (value * 1_000_000n) / shares;
  return `${scaled / 1_000_000n}.${(scaled % 1_000_000n).toString().padStart(6, "0")}`;
}

const vaultShow: Command = {
  name: "vault-show",
  usage: "",
  summary: "Show the vault's book, reserve, positions, rewards and timing.",
  role: "keeper",
  async run(ctx) {
    const { config, scripts } = await loadVault(ctx);
    const p = config.params;
    console.log(`address   ${scripts.address}`);
    console.log(`vault     ${scripts.vaultHash}`);
    const current = await readVault(ctx.provider, scripts, ctx.networkId);
    if (current === undefined) {
      console.log("state     not created");
      return;
    }
    const s = current.state;
    const total = s.seniorValue + s.juniorValue;
    const reserve = reserveOf(s);
    console.log(`senior    ${s.seniorShares} shares, ${amount(p, s.seniorValue)}, price ${price(s.seniorShares, s.seniorValue)}`);
    console.log(`junior    ${s.juniorShares} shares (${s.sponsorLocked} locked), ${amount(p, s.juniorValue)}, price ${price(s.juniorShares, s.juniorValue)}`);
    console.log(
      `junior    ${total === 0n ? "-" : `${(s.juniorValue * 10_000n) / total} bps`} of total; floor ${p.minJuniorBps} bps ${juniorFloorHolds(p, s) ? "holds" : "BROKEN"}`,
    );
    console.log(
      `reserve   ${amount(p, reserve)}; floor ${p.minReserveBps} bps ${reserveFloorHolds(p, s) ? "holds" : "BROKEN"}`,
    );
    for (const [hash, pos] of s.deployed)
      console.log(`deployed  ${hash.slice(0, 16)}… principal ${amount(p, pos.principal)}, ${pos.receipts} receipts`);
    console.log(`rewards   ${formatAda(await vaultRewards(ctx.provider, scripts, ctx.networkId))} withdrawable`);
    console.log(`sponsor   ${s.sponsor}`);
    console.log(`min_utxo  ${formatAda(s.minUtxo)}; stake deposit ${formatAda(s.stakeDeposit)}`);
    console.log(`maturity  ${iso(p.maturity)}${s.woundDown ? " (wound down)" : ""}`);
    console.log(`now       ${iso(await chainTime(ctx.provider))} (chain)`);
  },
};

const queueShow: Command = {
  name: "queue-show",
  usage: "[senior|junior]",
  summary: "Show each queue: linked entries in order, then unlinked nodes.",
  role: "keeper",
  async run(ctx, args) {
    const { config, scripts } = await loadVault(ctx);
    const now = await chainTime(ctx.provider);
    const tranches: Tranche[] =
      args[0] === undefined ? ["senior", "junior"] : [args[0] as Tranche];
    for (const t of tranches) {
      const { linked, unlinked } = await readQueue(ctx.provider, scripts, t, ctx.networkId);
      console.log(`${t}: ${linked.length} linked, ${unlinked.length} unlinked`);
      for (const n of linked) {
        const from = payableFrom(config.params, n.entry);
        console.log(
          `  ${n.key.slice(0, 12)}… ${n.entry.shares} shares, at ${iso(n.entry.insertedAt)}, ` +
            `payable ${from <= now ? "now" : `from ${iso(from)}`} → ${n.entry.owner}`,
        );
      }
      for (const n of unlinked)
        console.log(`  (unlinked) ${n.key.slice(0, 12)}… ${n.entry.shares} shares, at ${iso(n.entry.insertedAt)}`);
    }
  },
};

const ordersShow: Command = {
  name: "orders-show",
  usage: "",
  summary: "List open deposit orders.",
  role: "keeper",
  async run(ctx) {
    const { config, scripts } = await loadVault(ctx);
    const now = await chainTime(ctx.provider);
    const orders = await readOrders(ctx.provider, scripts, config.params, ctx.networkId);
    if (orders.length === 0) console.log("No open orders.");
    for (const o of orders)
      console.log(
        `${o.utxo.input.txHash}#${o.utxo.input.outputIndex} ${o.order.tranche} ` +
          `${amount(config.params, o.amount)}, ${Number(o.order.expiresAt) <= now ? "EXPIRED" : `expires ${iso(o.order.expiresAt)}`} → ${o.order.owner}`,
      );
  },
};

const status: Command = {
  name: "status",
  usage: "",
  summary: "Show the network, this role's wallet and what is deployed.",
  role: "keeper",
  async run(ctx) {
    console.log(`network     ${ctx.networkName}`);
    console.log(`deployment  ${ctx.deploymentPath}`);
    console.log(`wallet      ${ctx.role}: ${ctx.address}`);
    const d = ctx.deployment;
    if (d.settings !== undefined) {
      const ref = settingsRefOf(ctx)!;
      const utxo = await findSettingsUtxo(ctx.provider, ref);
      console.log(`settings    ${utxo === undefined ? "NOT FOUND (closed?)" : ref.policyId}`);
    } else console.log("settings    none");
    if (d.pool !== undefined) {
      const { state } = await readPool(ctx.provider, requirePool(ctx));
      console.log(`fake pool   claim ${formatAda(state.claim)}, ${state.receipts} receipts`);
    }
    if (d.vault === undefined) console.log("vault       none");
    else {
      const refs = Object.keys(d.vault.references ?? {}).length;
      let state = "not created";
      if (d.vault.created !== undefined) {
        const { scripts } = await loadVault(ctx);
        const live = await readVault(ctx.provider, scripts, ctx.networkId);
        state = live === undefined ? "closed" : live.state.woundDown ? "wound down" : "open";
      }
      console.log(`vault       ${state}, ${refs}/8 scripts published`);
    }
  },
};

// ## Verify

const verify: Command = {
  name: "vault-verify",
  usage: "",
  summary: "Check a created vault against the spec's verification-time rules.",
  role: "keeper",
  async run(ctx) {
    const { config, scripts } = await loadVault(ctx);
    const p = config.params;
    let failed = 0;
    const check = (ok: boolean, what: string, detail = "") => {
      if (!ok) failed++;
      console.log(`${ok ? "ok  " : "FAIL"} ${what}${detail ? `: ${detail}` : ""}`);
    };

    // Parameters the scripts cannot check (spec *Parameters*).
    check(
      config.juniorBonusBps >= 0n && config.juniorBonusBps <= 10_000n,
      "junior_bonus_bps in 0..=10000",
      String(config.juniorBonusBps),
    );
    check(
      p.yieldScript === yieldScriptHash(requireBlueprint(), config.juniorBonusBps),
      "yield_script is pro_rata_yield(junior_bonus_bps)",
    );

    // Published scripts hold what the blueprint derives.
    const hashes: Record<ScriptName, string> = {
      state: scripts.statePolicy,
      stake: scripts.stakeHash,
      yield: scripts.yieldHash,
      queue: scripts.queueHash,
      orders: scripts.ordersHash,
      lifecycle: scripts.lifecycleHash,
      capital: scripts.capitalHash,
      vault: scripts.vaultHash,
    };
    for (const [name, ref] of Object.entries(ctx.deployment.vault!.references ?? {})) {
      const [utxo] = await ctx.provider.fetchUTxOs(ref.txHash, ref.outputIndex);
      check(
        utxo?.output.scriptHash === hashes[name as ScriptName],
        `reference ${name} holds the derived script`,
      );
    }

    const current = await readVault(ctx.provider, scripts, ctx.networkId);
    check(current !== undefined, "state UTxO at the vault address");
    if (current !== undefined) {
      const needed = await sponsorMinUtxo(ctx.provider, scripts, p, current.state);
      check(
        current.state.minUtxo >= needed,
        "state min_utxo covers the largest state (spec *State UTxO headroom*)",
        `${formatAda(current.state.minUtxo)} held, ${formatAda(needed)} needed`,
      );
    }
    const genesis = await ctx.provider.fetchAddressUTxOs(
      scripts.address,
      scripts.vaultHash + GENESIS_TOKEN,
    );
    check(genesis.length === 1, "genesis marker at the vault address");
    for (const t of ["senior", "junior"] as const) {
      let ok = true;
      try {
        await readQueue(ctx.provider, scripts, t, ctx.networkId);
      } catch {
        ok = false;
      }
      check(ok, `${t} queue root, list reachable`);
    }

    // Staking: delegated to the configured pool.
    let pool = config.stakePool;
    if (p.settings !== null) {
      const utxo = await findSettingsUtxo(ctx.provider, settingsRefOf(ctx)!);
      check(utxo !== undefined, "Settings UTxO exists");
      if (utxo !== undefined) pool = decodeSettings(utxo.output.plutusData!).state.current.stakePool;
    }
    const account = await accountInfo(ctx.provider, stakeRewardAddress(scripts, ctx.networkId));
    const delegated = account?.poolId ? deserializePoolId(account.poolId) : undefined;
    check(delegated === pool, "vault_stake delegated to the configured pool", delegated ?? "not delegated");

    if (failed > 0) throw new Error(`${failed} check(s) failed`);
    console.log("All checks passed.");
  },
};

export const inspectCommands: Command[] = [status, vaultShow, queueShow, ordersShow, verify];
