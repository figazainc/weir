// Wallets, Settings and the TEST ONLY fake lending pool.

import { output, TxBuilder } from "@meshsdk/core";

import { adjustPool, launchPool, readPool } from "../fake_lending.js";
import { mnemonicVar, topupOnDevnet, waitUntil } from "../node.js";
import {
  type AdapterLimit,
  launchSettings,
  VaultSettingsInstance,
  type VaultSettings,
} from "../settings.js";
import { SHARE_TOKEN } from "../vault.js";
import { arg, type Command, list, str } from "./command.js";
import {
  addressOf,
  type Context,
  credentialOf,
  formatAda,
  iso,
  keyHashOf,
  loadVault,
  parseAda,
  parseBool,
  parseDuration,
  refuseMainnet,
  requirePool,
  requireSettings,
  submit,
  txInput,
} from "./context.js";

/** Roles with a wallet configured: `MNEMONIC_<ROLE>` variables. */
export function configuredRoles(): string[] {
  return Object.keys(process.env)
    .filter((k) => k.startsWith("MNEMONIC_") && process.env[k]!.trim() !== "")
    .map((k) => k.slice("MNEMONIC_".length).toLowerCase())
    .sort();
}

const ROLES = ["sponsor", "operator", "admin", "keeper", "pool", "depositor"];

// ## Wallets

const wallets: Command = {
  name: "wallets",
  usage: "",
  summary: "List each role's address, ADA and vault shares.",
  role: "keeper",
  async run(ctx) {
    let units: Record<string, string> = {};
    try {
      const { scripts } = await loadVault(ctx);
      units = {
        senior: scripts.vaultHash + SHARE_TOKEN.senior,
        junior: scripts.vaultHash + SHARE_TOKEN.junior,
      };
    } catch {
      // No vault yet: ADA only.
    }
    const roles = [...new Set([...ROLES, ...configuredRoles()])];
    for (const role of roles) {
      const own = process.env[mnemonicVar(role)] !== undefined;
      let address: string;
      try {
        address = await addressOf(ctx, role);
      } catch {
        console.log(`${role.padEnd(10)} (no wallet)`);
        continue;
      }
      const amounts = (await ctx.provider.fetchAddressUTxOs(address)).flatMap(
        (u) => u.output.amount,
      );
      const sum = (unit: string) =>
        amounts.filter((a) => a.unit === unit).reduce((s, a) => s + BigInt(a.quantity), 0n);
      const shares = Object.entries(units)
        .map(([t, u]) => [t, sum(u)] as const)
        .filter(([, n]) => n > 0n)
        .map(([t, n]) => `${t} ${n}`);
      console.log(
        `${role.padEnd(10)} ${address}${own ? "" : "  (MNEMONIC)"}\n` +
          `           ${formatAda(sum("lovelace"))}${shares.length ? `, shares: ${shares.join(", ")}` : ""}`,
      );
    }
  },
};

const send: Command = {
  name: "send",
  usage: "<to: role|addr> <ada>",
  summary: "Send test ADA to another role or address.",
  role: "keeper",
  async run(ctx, args) {
    const to = await addressOf(ctx, arg(args, 0, "to"));
    const lovelace = parseAda(arg(args, 1, "ada"));
    const builder = new TxBuilder({ network: ctx.network, provider: ctx.provider });
    const built = await builder.build(
      output({ address: to, value: { lovelace } }),
      { payer: ctx.wallet },
    );
    await submit(ctx, built, `send ${formatAda(lovelace)}`);
  },
};

const faucet: Command = {
  name: "faucet",
  usage: "<role|addr> <ada>",
  summary: "Devnet only: fund a role or address from the Yaci faucet.",
  role: "keeper",
  async run(ctx, args) {
    const to = await addressOf(ctx, arg(args, 0, "role|addr"));
    const ada = arg(args, 1, "ada");
    parseAda(ada);
    const before = (await ctx.provider.fetchAddressUTxOs(to)).length;
    if (!(await topupOnDevnet(ctx.provider, to, ada)))
      throw new Error("faucet works on a local devnet only; use a testnet faucet");
    // The faucet's transaction is not ours to wait on: poll for its UTxO.
    for (let i = 0; (await ctx.provider.fetchAddressUTxOs(to)).length <= before; i++) {
      if (i > 60) throw new Error("faucet top-up not seen");
      await new Promise((r) => setTimeout(r, 1000));
    }
    console.log(`Funded ${to} with ${ada} ADA.`);
  },
};

// ## Settings

function describeSettings(s: VaultSettings): string {
  const adapters = s.adapters.map((a) => `${a.adapterHash.slice(0, 8)}…≤${formatAda(a.cap)}`);
  return [
    `deposits_paused=${s.depositsPaused}`,
    `wind_down=${s.windDown}`,
    `stake_pool=${s.stakePool}`,
    `operator=${s.operator.kind}:${s.operator.hash}`,
    `adapters=[${adapters.join(", ")}]`,
  ].join("\n  ");
}

function instance(ctx: Context): VaultSettingsInstance {
  return new VaultSettingsInstance({ ...txInput(ctx), deployment: requireSettings(ctx) });
}

const settingsInit: Command = {
  name: "settings-init",
  usage: "<stake-pool-hex> [apply-delay] [--operator <role|keyhash>]",
  summary: "Launch the Settings instance, owned by this wallet's key.",
  role: "admin",
  options: { operator: { type: "string" } },
  async run(ctx, args, values) {
    if (ctx.deployment.settings !== undefined)
      throw new Error(`${ctx.deploymentPath} already has Settings.`);
    const stakePool = arg(args, 0, "stake-pool-hex").toLowerCase();
    if (!/^[0-9a-f]{56}$/.test(stakePool)) throw new Error("Stake pool must be 56 hex chars");
    const applyDelay = parseDuration(args[1] ?? "0");
    const initial: VaultSettings = {
      depositsPaused: false,
      adapters: [],
      windDown: false,
      stakePool,
      operator: await credentialOf(ctx, str(values.operator) ?? "operator"),
    };
    const { built, deployment } = await launchSettings({ ...txInput(ctx), applyDelay, initial });
    await submit(ctx, built, "settings-init");
    ctx.deployment.settings = deployment;
    ctx.save();
    console.log(`Settings saved to ${ctx.deploymentPath}:\n  ${describeSettings(initial)}`);
  },
};

const settingsShow: Command = {
  name: "settings-show",
  usage: "",
  summary: "Show the current Settings and any pending proposal.",
  role: "admin",
  async run(ctx) {
    const state = await instance(ctx).read();
    console.log(`current:\n  ${describeSettings(state.current)}`);
    if (state.pending !== null)
      console.log(
        `pending (apply after ${iso(state.pending.applyAfter)}):\n  ${describeSettings(state.pending.next)}`,
      );
  },
};

/** `fake` or a 56-hex adapter hash. */
function adapterHashOf(ctx: Context, name: string): string {
  if (name === "fake") {
    refuseMainnet(ctx, "The fake adapter");
    return requirePool(ctx).adapterHash;
  }
  if (!/^[0-9a-f]{56}$/.test(name)) throw new Error(`Not an adapter: "${name}"`);
  return name;
}

const settingsPropose: Command = {
  name: "settings-propose",
  usage:
    "[--paused true|false] [--wind-down true|false] [--pool <hex>] " +
    "[--operator <role|keyhash>] [--adapter <fake|hash>:<cap-ada>]... [--remove-adapter <fake|hash>]...",
  summary: "Propose a change to the current Settings; apply it after the delay.",
  role: "admin",
  options: {
    paused: { type: "string" },
    "wind-down": { type: "string" },
    pool: { type: "string" },
    operator: { type: "string" },
    adapter: { type: "string", multiple: true },
    "remove-adapter": { type: "string", multiple: true },
  },
  async run(ctx, _args, values) {
    const settings = instance(ctx);
    const { current } = await settings.read();
    const next: VaultSettings = { ...current, adapters: [...current.adapters] };
    if (str(values.paused) !== undefined) next.depositsPaused = parseBool(str(values.paused)!);
    if (str(values["wind-down"]) !== undefined) next.windDown = parseBool(str(values["wind-down"])!);
    if (str(values.pool) !== undefined) next.stakePool = str(values.pool)!.toLowerCase();
    if (str(values.operator) !== undefined)
      next.operator = await credentialOf(ctx, str(values.operator)!);
    for (const spec of list(values.adapter)) {
      const [name, cap] = spec.split(":");
      if (name === undefined || cap === undefined)
        throw new Error(`--adapter takes <fake|hash>:<cap-ada>, got "${spec}"`);
      const limit: AdapterLimit = { adapterHash: adapterHashOf(ctx, name), cap: parseAda(cap) };
      next.adapters = [...next.adapters.filter((a) => a.adapterHash !== limit.adapterHash), limit];
    }
    for (const name of list(values["remove-adapter"])) {
      const hash = adapterHashOf(ctx, name);
      next.adapters = next.adapters.filter((a) => a.adapterHash !== hash);
    }
    const { built, applyAfter } = await settings.propose(next);
    await submit(ctx, built, "settings-propose");
    console.log(`Proposed:\n  ${describeSettings(next)}`);
    console.log(`Apply after ${iso(applyAfter)} with settings-apply.`);
  },
};

const settingsApply: Command = {
  name: "settings-apply",
  usage: "[--wait]",
  summary: "Apply the pending proposal; --wait first waits out the delay.",
  role: "admin",
  options: { wait: { type: "boolean" } },
  async run(ctx, _args, values) {
    const settings = instance(ctx);
    const { pending } = await settings.read();
    if (pending === null) throw new Error("No pending proposal");
    if (values.wait === true) {
      console.log(`Waiting until ${iso(pending.applyAfter)}…`);
      await waitUntil(ctx.provider, pending.applyAfter);
    }
    await submit(ctx, await settings.apply(), "settings-apply");
  },
};

// ## Fake pool (TEST ONLY)

const poolInit: Command = {
  name: "pool-init",
  usage: "",
  summary: "TEST ONLY: launch a fake lending pool administered by this wallet.",
  role: "pool",
  async run(ctx) {
    refuseMainnet(ctx, "pool-init");
    if (ctx.deployment.pool !== undefined)
      throw new Error(`${ctx.deploymentPath} already has a pool.`);
    const adminKeyHash = keyHashOf(ctx.address);
    ctx.deployment.pool = { adminKeyHash };
    const fake = requirePool(ctx);
    await submit(ctx, await launchPool({ ...txInput(ctx), fake, adminKeyHash }), "pool-init");
    ctx.save();
    console.log(`Pool ${fake.poolHash}; adapter ${fake.adapterHash}.`);
  },
};

const poolShow: Command = {
  name: "pool-show",
  usage: "",
  summary: "TEST ONLY: show the fake pool's books and liquidity.",
  role: "pool",
  async run(ctx) {
    const fake = requirePool(ctx);
    const { utxo, state } = await readPool(ctx.provider, fake);
    const lovelace = BigInt(utxo.output.amount.find((a) => a.unit === "lovelace")!.quantity);
    console.log(`pool     ${fake.poolHash}`);
    console.log(`adapter  ${fake.adapterHash}`);
    console.log(`receipts ${state.receipts}`);
    console.log(`claim    ${formatAda(state.claim)}`);
    console.log(`liquid   ${formatAda(lovelace - state.minUtxo)}`);
  },
};

const poolAdjust: Command = {
  name: "pool-adjust",
  usage: "[--claim <ada>] [--liquid <ada>]",
  summary: "TEST ONLY: set the pool's claim (loss/gain) and liquid ADA (shortage).",
  role: "pool",
  options: { claim: { type: "string" }, liquid: { type: "string" } },
  async run(ctx, _args, values) {
    refuseMainnet(ctx, "pool-adjust");
    const fake = requirePool(ctx);
    const { utxo, state } = await readPool(ctx.provider, fake);
    const lovelace = BigInt(utxo.output.amount.find((a) => a.unit === "lovelace")!.quantity);
    const claim = str(values.claim) === undefined ? state.claim : parseAda(str(values.claim)!);
    const liquid =
      str(values.liquid) === undefined ? lovelace - state.minUtxo : parseAda(str(values.liquid)!);
    const built = await adjustPool({
      ...txInput(ctx),
      fake,
      adminKeyHash: ctx.deployment.pool!.adminKeyHash,
      claim,
      liquid,
    });
    await submit(ctx, built, `pool-adjust claim=${formatAda(claim)} liquid=${formatAda(liquid)}`);
  },
};

export const adminCommands: Command[] = [
  wallets,
  send,
  faucet,
  settingsInit,
  settingsShow,
  settingsPropose,
  settingsApply,
  poolInit,
  poolShow,
  poolAdjust,
];
