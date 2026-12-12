// Vault transactions, one command each.

import { type UTxO } from "@meshsdk/core";

import { waitUntil } from "../node.js";
import { chainTime, findSettingsUtxo, decodeSettings } from "../settings.js";
import {
  admitNodes,
  alreadyRegistered,
  type AssetId,
  cancelOrder,
  closeVault,
  createVault,
  deployToAdapter,
  fillOrders,
  harvestVault,
  LOVELACE,
  type OrderItem,
  payableFrom,
  placeOrder,
  type QueueEntry,
  readQueue,
  PUBLISH_BATCHES,
  publishedReferences,
  publishScripts,
  readOrders,
  recallFromAdapter,
  registerVault,
  releaseSponsorLock,
  requestWithdrawal,
  settleQueue,
  SHARE_TOKEN,
  type Tranche,
  type VaultConfig,
  type VaultParams,
  vaultScripts,
  windDownVault,
  yieldScriptHash,
} from "../vault.js";
import { arg, type Command, list, str, type Values } from "./command.js";
import {
  adapterNamed,
  addressOf,
  type Context,
  credentialOf,
  formatAda,
  iso,
  loadVault,
  parseAda,
  parseDuration,
  parseInteger,
  parseTime,
  requireBlueprint,
  requirePool,
  settingsRefOf,
  submit,
  txInput,
} from "./context.js";

function tranche(text: string): Tranche {
  if (text !== "senior" && text !== "junior")
    throw new Error(`Tranche must be senior or junior, got "${text}"`);
  return text;
}

/** An amount of the vault asset: ADA for a lovelace vault, else units. */
function parseAmount(params: VaultParams, text: string): bigint {
  return params.asset.policyId === "" ? parseAda(text) : parseInteger(text, "Amount");
}

function formatAmount(params: VaultParams, n: bigint): string {
  return params.asset.policyId === "" ? formatAda(n) : `${n} units`;
}

function parseOutRef(text: string): { txHash: string; outputIndex: number } {
  const m = /^([0-9a-f]{64})#(\d+)$/.exec(text);
  if (m === null) throw new Error(`Not an outref (txhash#index): "${text}"`);
  return { txHash: m[1]!, outputIndex: Number(m[2]) };
}

const sameRef = (u: UTxO, r: { txHash: string; outputIndex: number }) =>
  u.input.txHash === r.txHash && u.input.outputIndex === r.outputIndex;

/**
 * Publishing and registering are paid by their wallet. Until Create, the
 * sponsor's wallet holds the seed, so they must not be paid from it.
 */
async function guardSeed(ctx: Context): Promise<void> {
  const vault = ctx.deployment.vault!;
  if (vault.created !== undefined) return;
  const seed = vault.config.seed;
  const own = await ctx.provider.fetchAddressUTxOs(ctx.address);
  if (own.some((u) => sameRef(u, seed)))
    throw new Error(
      "This wallet holds the vault's seed, which Create must spend. " +
        "Pay with another role (e.g. --as keeper).",
    );
}

// ## Setup

const vaultInit: Command = {
  name: "vault-init",
  usage:
    "[--asset lovelace|<policy>.<name>] [--maturity +7d|<iso>] [--admit-delay 5m] " +
    "[--junior-notice 10m] [--max-validity-width 10m] [--min-junior-bps 2000] " +
    "[--min-reserve-bps 3000] [--junior-bonus-bps 2000] [--fill-batch 3] " +
    "[--max-deployed 2] [--stake-pool <hex>] [--operator <role|keyhash>] " +
    "[--adapter fake:<cap-ada>]... [--no-admin] [--force]",
  summary: "Choose the sponsor's seed and fix the vault's parameters. Submits nothing.",
  role: "sponsor",
  options: {
    asset: { type: "string" },
    maturity: { type: "string" },
    "admit-delay": { type: "string" },
    "junior-notice": { type: "string" },
    "max-validity-width": { type: "string" },
    "min-junior-bps": { type: "string" },
    "min-reserve-bps": { type: "string" },
    "junior-bonus-bps": { type: "string" },
    "fill-batch": { type: "string" },
    "max-deployed": { type: "string" },
    "stake-pool": { type: "string" },
    operator: { type: "string" },
    adapter: { type: "string", multiple: true },
    "no-admin": { type: "boolean" },
    force: { type: "boolean" },
  },
  async run(ctx, _args, values) {
    const existing = ctx.deployment.vault;
    if (existing !== undefined && values.force !== true)
      throw new Error(
        `${ctx.deploymentPath} already has a vault${existing.created ? " (created)" : ""}. ` +
          "Use --force to replace it.",
      );
    const opt = (name: string, fallback: string) => str(values[name]) ?? fallback;
    const bps = (name: string, fallback: string) => {
      const n = parseInteger(opt(name, fallback), `--${name}`);
      if (n > 10_000n) throw new Error(`--${name} must be at most 10000`);
      return n;
    };

    let asset: AssetId = LOVELACE;
    const assetText = opt("asset", "lovelace");
    if (assetText !== "lovelace") {
      const [policyId, assetName] = assetText.split(".");
      if (!/^[0-9a-f]{56}$/.test(policyId ?? "") || !/^[0-9a-f]*$/.test(assetName ?? ""))
        throw new Error("--asset takes lovelace or <policy-hex>.<name-hex>");
      asset = { policyId: policyId!, assetName: assetName! };
    }

    const useSettings = values["no-admin"] !== true && ctx.deployment.settings !== undefined;
    const settingsRef = useSettings ? settingsRefOf(ctx)! : undefined;
    let stakePool = str(values["stake-pool"]);
    if (stakePool === undefined && settingsRef !== undefined) {
      const utxo = await findSettingsUtxo(ctx.provider, settingsRef);
      if (utxo === undefined) throw new Error("Settings UTxO not found");
      stakePool = decodeSettings(utxo.output.plutusData!).state.current.stakePool;
    }
    if (stakePool === undefined || !/^[0-9a-f]{56}$/.test(stakePool))
      throw new Error("--stake-pool <56 hex> is required without Settings");

    const adapters = list(values.adapter).map((spec) => {
      const [name, cap] = spec.split(":");
      if (name !== "fake" || cap === undefined)
        throw new Error(`--adapter takes fake:<cap-ada>, got "${spec}"`);
      const fake = requirePool(ctx);
      return { adapterHash: fake.adapterHash, receipt: fake.receipt, cap: parseAda(cap) };
    });

    // The seed: the sponsor's largest ADA-only UTxO.
    const seed = (await ctx.provider.fetchAddressUTxOs(ctx.address))
      .filter((u) => u.output.amount.length === 1)
      .sort((a, b) =>
        Number(BigInt(b.output.amount[0]!.quantity) - BigInt(a.output.amount[0]!.quantity)),
      )[0];
    if (seed === undefined) throw new Error("The sponsor wallet has no ADA-only UTxO for the seed");

    const juniorBonusBps = bps("junior-bonus-bps", "2000");
    const params: VaultParams = {
      asset,
      minJuniorBps: bps("min-junior-bps", "2000"),
      minReserveBps: bps("min-reserve-bps", "3000"),
      yieldScript: yieldScriptHash(requireBlueprint(), juniorBonusBps),
      adapters,
      settings:
        settingsRef === undefined
          ? null
          : { policyId: settingsRef.policyId, assetName: settingsRef.tokenName },
      maturity: BigInt(parseTime(opt("maturity", "+7d"), await chainTime(ctx.provider))),
      juniorNotice: BigInt(parseDuration(opt("junior-notice", "10m"))),
      admitDelay: BigInt(parseDuration(opt("admit-delay", "5m"))),
      maxValidityWidth: BigInt(parseDuration(opt("max-validity-width", "10m"))),
      operator: await credentialOf(ctx, opt("operator", "operator")),
      fillBatch: parseInteger(opt("fill-batch", "3"), "--fill-batch"),
      maxDeployedEntries: parseInteger(opt("max-deployed", "2"), "--max-deployed"),
    };
    const config: VaultConfig = {
      seed: { txHash: seed.input.txHash, outputIndex: seed.input.outputIndex },
      params,
      stakePool,
      juniorBonusBps,
    };
    const scripts = vaultScripts(requireBlueprint(), config, ctx.networkId);
    ctx.deployment.vault = { config };
    ctx.save();
    console.log(`Vault saved to ${ctx.deploymentPath}.`);
    console.log(`  address  ${scripts.address}`);
    console.log(`  vault    ${scripts.vaultHash}`);
    console.log(`  seed     ${config.seed.txHash}#${config.seed.outputIndex} (sponsor)`);
    console.log(`  maturity ${iso(params.maturity)}`);
    console.log(`  admin    ${settingsRef === undefined ? "none" : "Settings"}`);
    console.log("Do not spend from the sponsor wallet until vault-create.");
    console.log("Next: vault-publish, vault-register (--as keeper), then vault-create.");
  },
};

const vaultPublish: Command = {
  name: "vault-publish",
  usage: "",
  summary: "Publish the vault's scripts as reference UTxOs (at this wallet).",
  role: "keeper",
  async run(ctx) {
    const { scripts } = await loadVault(ctx);
    await guardSeed(ctx);
    const vault = ctx.deployment.vault!;
    vault.references ??= {};
    for (const names of PUBLISH_BATCHES) {
      if (names.every((n) => vault.references![n] !== undefined)) continue;
      const built = await publishScripts(txInput(ctx), scripts, names);
      const txHash = await submit(ctx, built, `publish ${names.join(", ")}`);
      const refs = await publishedReferences(ctx.provider, txHash, names);
      for (const [name, utxo] of Object.entries(refs))
        vault.references[name as keyof typeof refs] = {
          txHash: utxo!.input.txHash,
          outputIndex: utxo!.input.outputIndex,
        };
      ctx.save();
    }
    console.log("All scripts published.");
  },
};

const vaultRegister: Command = {
  name: "vault-register",
  usage: "",
  summary: "Register the withdraw-0 credentials (vault, logic, yield, adapters).",
  role: "keeper",
  async run(ctx) {
    const { config, scripts } = await loadVault(ctx);
    await guardSeed(ctx);
    const adapters = config.params.adapters.map((a) => a.adapterHash);
    let registered: string[] = [];
    for (;;) {
      const built = await registerVault(txInput(ctx), scripts, registered, adapters);
      if (built === null) break;
      try {
        await submit(ctx, built, "vault-register");
        break;
      } catch (error) {
        // Anyone may register a credential first; skip those and rebuild.
        const skip = alreadyRegistered(error).filter((h) => !registered.includes(h));
        if (skip.length === 0) throw error;
        console.log(`  already registered: ${skip.join(", ")}; rebuilding.`);
        registered = [...registered, ...skip];
      }
    }
    console.log("All credentials registered.");
  },
};

const vaultCreate: Command = {
  name: "vault-create",
  usage: "[--lock <amount>]",
  summary: "Create the vault, spending the seed; --lock commits sponsor junior capital.",
  role: "sponsor",
  options: { lock: { type: "string" } },
  async run(ctx, _args, values) {
    const { config, scripts } = await loadVault(ctx);
    const vault = ctx.deployment.vault!;
    if (vault.created !== undefined) throw new Error(`Already created in ${vault.created}`);
    const [seed] = await ctx.provider.fetchUTxOs(config.seed.txHash, config.seed.outputIndex);
    if (seed === undefined)
      throw new Error("The seed is spent. Run vault-init --force to pick a new one.");
    const sponsorLock =
      str(values.lock) === undefined ? 0n : parseAmount(config.params, str(values.lock)!);
    const build = (stakeRegistered: boolean) =>
      createVault({
        ...txInput(ctx),
        scripts,
        config,
        sponsor: ctx.address,
        sponsorLock,
        settings: config.params.settings === null ? undefined : settingsRefOf(ctx),
        stakeRegistered,
      });
    let txHash: string;
    try {
      txHash = await submit(ctx, await build(false), "vault-create");
    } catch (error) {
      // Someone registered `vault_stake` first: Create only delegates.
      if (!alreadyRegistered(error).includes(scripts.stakeHash)) throw error;
      console.log("  vault_stake is already registered; delegating only.");
      txHash = await submit(ctx, await build(true), "vault-create");
    }
    vault.created = txHash;
    ctx.save();
    console.log(`Vault created at ${scripts.address}.`);
  },
};

// ## Deposits

const order: Command = {
  name: "order",
  usage: "<senior|junior> <amount> [--expires +7d|<iso>] [--owner <role|addr>]",
  summary: "Place a deposit order for the operator to fill.",
  role: "depositor",
  options: { expires: { type: "string" }, owner: { type: "string" } },
  async run(ctx, args, values) {
    const { config, scripts } = await loadVault(ctx);
    const now = await chainTime(ctx.provider);
    const t = tranche(arg(args, 0, "senior|junior"));
    const amount = parseAmount(config.params, arg(args, 1, "amount"));
    const { built, order } = await placeOrder({
      ...txInput(ctx),
      scripts,
      params: config.params,
      tranche: t,
      amount,
      owner: str(values.owner) === undefined ? undefined : await addressOf(ctx, str(values.owner)!),
      expiresAt:
        str(values.expires) === undefined ? undefined : BigInt(parseTime(str(values.expires)!, now)),
      now,
    });
    await submit(ctx, built, `order ${t} ${formatAmount(config.params, amount)}`);
    console.log(`  expires ${iso(order.expiresAt)}`);
  },
};

async function ordersMatching(
  ctx: Context,
  values: Values,
  fallback: (o: OrderItem) => boolean,
): Promise<OrderItem[]> {
  const { config, scripts } = await loadVault(ctx);
  const all = await readOrders(ctx.provider, scripts, config.params, ctx.networkId);
  const refs = list(values.order).map(parseOutRef);
  if (refs.length === 0) return all.filter(fallback);
  return refs.map((r) => {
    const item = all.find((o) => sameRef(o.utxo, r));
    if (item === undefined) throw new Error(`No order at ${r.txHash}#${r.outputIndex}`);
    return item;
  });
}

const fill: Command = {
  name: "fill",
  usage: "[--order <txhash#ix>]...",
  summary: "Operator: fill orders (default: all unexpired) and pay the queue.",
  role: "operator",
  options: { order: { type: "string", multiple: true } },
  async run(ctx, _args, values) {
    const { config, scripts } = await loadVault(ctx);
    const orders =
      list(values.order).length === 0 ? undefined : await ordersMatching(ctx, values, () => true);
    const { built, filled, paid } = await fillOrders({
      ...txInput(ctx),
      scripts,
      params: config.params,
      settings: config.params.settings === null ? undefined : settingsRefOf(ctx),
      orders,
    });
    for (const f of filled) console.log(`  ${f.order.tranche}: ${f.shares} shares to ${f.order.owner}`);
    for (const e of paid) console.log(`  pays ${e.tranche} ${e.shares} shares to ${e.owner}`);
    await submit(ctx, built, `fill ${filled.length} order(s), pay ${paid.length}`);
  },
};

const cancel: Command = {
  name: "cancel",
  usage: "[--order <txhash#ix>]... [--expired]",
  summary: "Cancel orders: given ones, all expired ones, or (default) this wallet's.",
  role: "depositor",
  options: { order: { type: "string", multiple: true }, expired: { type: "boolean" } },
  async run(ctx, _args, values) {
    const { scripts } = await loadVault(ctx);
    const now = await chainTime(ctx.provider);
    const items = await ordersMatching(ctx, values, (o) =>
      values.expired === true ? Number(o.order.expiresAt) <= now : o.order.owner === ctx.address,
    );
    if (items.length === 0) throw new Error("No matching orders");
    // One order per Cancel (spec *Cancel*).
    for (const item of items) {
      const built = await cancelOrder({ ...txInput(ctx), scripts, item, now });
      await submit(ctx, built, `cancel ${item.utxo.input.txHash}#${item.utxo.input.outputIndex}`);
    }
  },
};

// ## Queue

const request: Command = {
  name: "request",
  usage: "<senior|junior> <shares|all> [--owner <role|addr>]",
  summary: "Request a withdrawal: lock shares in an unlinked queue node.",
  role: "depositor",
  options: { owner: { type: "string" } },
  async run(ctx, args, values) {
    const { config, scripts } = await loadVault(ctx);
    const t = tranche(arg(args, 0, "senior|junior"));
    const utxos = await ctx.provider.fetchAddressUTxOs(ctx.address);
    const unit = scripts.vaultHash + SHARE_TOKEN[t];
    const held = utxos
      .flatMap((u) => u.output.amount)
      .filter((a) => a.unit === unit)
      .reduce((s, a) => s + BigInt(a.quantity), 0n);
    const sharesText = arg(args, 1, "shares");
    const shares = sharesText === "all" ? held : parseInteger(sharesText, "Shares");
    if (shares <= 0n || shares > held) throw new Error(`Wallet holds ${held} ${t} shares`);
    // Any wallet UTxO keys the node; prefer one holding only ADA.
    const seed = utxos.find((u) => u.output.amount.length === 1) ?? utxos[0];
    if (seed === undefined) throw new Error("Empty wallet");
    const { built, entry, key } = await requestWithdrawal({
      ...txInput(ctx),
      scripts,
      params: config.params,
      tranche: t,
      shares,
      owner: str(values.owner) === undefined ? ctx.address : await addressOf(ctx, str(values.owner)!),
      seed,
    });
    await submit(ctx, built, `request ${t} ${shares} shares`);
    console.log(`  node ${key}, inserted_at ${iso(entry.insertedAt)}. Next: admit ${t}.`);
  },
};

const admit: Command = {
  name: "admit",
  usage: "<senior|junior> [--limit <n>]",
  summary: "Link the oldest unlinked nodes into the queue.",
  role: "keeper",
  options: { limit: { type: "string" } },
  async run(ctx, args, values) {
    const { scripts } = await loadVault(ctx);
    const t = tranche(arg(args, 0, "senior|junior"));
    const { built, keys } = await admitNodes({
      ...txInput(ctx),
      scripts,
      tranche: t,
      limit: str(values.limit) === undefined ? undefined : Number(str(values.limit)),
    });
    await submit(ctx, built, `admit ${keys.length} ${t} node(s)`);
  },
};

const settle: Command = {
  name: "settle",
  usage: "[--limit <n>] [--wait]",
  summary: "Pay the first payable queue entries (seniors first); --wait for the head.",
  role: "keeper",
  options: { limit: { type: "string" }, wait: { type: "boolean" } },
  async run(ctx, _args, values) {
    const { config, scripts } = await loadVault(ctx);
    if (values.wait === true) {
      // Seniors first: the junior head counts only with no senior linked.
      let head: QueueEntry | undefined;
      for (const t of ["senior", "junior"] as const) {
        head ??= (await readQueue(ctx.provider, scripts, t, ctx.networkId)).linked[0]?.entry;
      }
      if (head === undefined) throw new Error("No linked entry to wait for");
      const from = payableFrom(config.params, head);
      console.log(`Waiting until ${iso(from)} for the ${head.tranche} head…`);
      await waitUntil(ctx.provider, from + 1_000);
    }
    const { built, paid, amounts } = await settleQueue({
      ...txInput(ctx),
      scripts,
      params: config.params,
      limit: str(values.limit) === undefined ? undefined : Number(str(values.limit)),
    });
    paid.forEach((e, i) =>
      console.log(`  ${e.tranche} ${e.shares} shares → ${formatAmount(config.params, amounts[i]!)} to ${e.owner}`),
    );
    await submit(ctx, built, `settle ${paid.length} entr${paid.length === 1 ? "y" : "ies"}`);
  },
};

// ## Capital

const deploy: Command = {
  name: "deploy",
  usage: "<amount> [--adapter fake]",
  summary: "Operator: move reserve into an adapter's protocol.",
  role: "operator",
  options: { adapter: { type: "string" } },
  async run(ctx, args, values) {
    const { config, scripts } = await loadVault(ctx);
    const amount = parseAmount(config.params, arg(args, 0, "amount"));
    const { built, receipts } = await deployToAdapter({
      ...txInput(ctx),
      scripts,
      params: config.params,
      adapter: adapterNamed(ctx, str(values.adapter) ?? "fake"),
      amount,
      settings: config.params.settings === null ? undefined : settingsRefOf(ctx),
    });
    await submit(ctx, built, `deploy ${formatAmount(config.params, amount)} for ${receipts} receipts`);
  },
};

const recall: Command = {
  name: "recall",
  usage: "[--receipts <n>] [--adapter fake]",
  summary: "Redeem receipts (default: the whole position), book gain/loss, pay the queue.",
  role: "keeper",
  options: { receipts: { type: "string" }, adapter: { type: "string" } },
  async run(ctx, _args, values) {
    const { config, scripts } = await loadVault(ctx);
    const { built, amount, gain, paid } = await recallFromAdapter({
      ...txInput(ctx),
      scripts,
      params: config.params,
      adapter: adapterNamed(ctx, str(values.adapter) ?? "fake"),
      juniorBonusBps: config.juniorBonusBps,
      receipts:
        str(values.receipts) === undefined ? undefined : parseInteger(str(values.receipts)!, "Receipts"),
    });
    console.log(`  returns ${formatAmount(config.params, amount)}, ${gain >= 0n ? "gain" : "loss"} ${formatAmount(config.params, gain < 0n ? -gain : gain)}`);
    for (const e of paid) console.log(`  pays ${e.tranche} ${e.shares} shares to ${e.owner}`);
    await submit(ctx, built, "recall");
  },
};

const harvest: Command = {
  name: "harvest",
  usage: "",
  summary: "Book vault_stake's rewards as yield (ADA vaults).",
  role: "keeper",
  async run(ctx) {
    const { config, scripts } = await loadVault(ctx);
    const { built, rewards, seniorGain } = await harvestVault({
      ...txInput(ctx),
      scripts,
      params: config.params,
      juniorBonusBps: config.juniorBonusBps,
    });
    console.log(`  ${formatAda(rewards)}: senior ${formatAda(seniorGain)}, junior ${formatAda(rewards - seniorGain)}`);
    await submit(ctx, built, "harvest");
  },
};

// ## Lifecycle

const windDown: Command = {
  name: "wind-down",
  usage: "",
  summary: "Latch wound_down: after maturity, or on the Settings signal.",
  role: "keeper",
  async run(ctx) {
    const { config, scripts } = await loadVault(ctx);
    const built = await windDownVault({
      ...txInput(ctx),
      scripts,
      params: config.params,
      settings: config.params.settings === null ? undefined : settingsRefOf(ctx),
    });
    await submit(ctx, built, "wind-down");
  },
};

const release: Command = {
  name: "release",
  usage: "",
  summary: "Mint the sponsor's locked junior shares to the sponsor.",
  role: "keeper",
  async run(ctx) {
    const { config, scripts } = await loadVault(ctx);
    await submit(ctx, await releaseSponsorLock({ ...txInput(ctx), scripts, params: config.params }), "release");
  },
};

const close: Command = {
  name: "close",
  usage: "",
  summary: "Close the drained vault; the sponsor gets its ADA, deposit and rewards.",
  role: "keeper",
  async run(ctx) {
    const { config, scripts } = await loadVault(ctx);
    await submit(ctx, await closeVault({ ...txInput(ctx), scripts, params: config.params }), "close");
  },
};

export const vaultCommands: Command[] = [
  vaultInit,
  vaultPublish,
  vaultRegister,
  vaultCreate,
  order,
  fill,
  cancel,
  request,
  admit,
  settle,
  deploy,
  recall,
  harvest,
  windDown,
  release,
  close,
];
