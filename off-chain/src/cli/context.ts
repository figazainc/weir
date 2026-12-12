// Shared plumbing for the CLI: per-role wallets, the deployment file,
// submitting, and argument parsing helpers. Testnet tooling: not part of
// the library's public API.

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { inspect } from "node:util";

import {
  type BuiltTx,
  deserializeAddress,
  type MeshWallet,
  type NetworkInput,
  type UTxO,
} from "@meshsdk/core";
import { type Credential } from "@contracts-library/meshjs";

import { bundledBlueprint } from "../blueprint.js";
import { fakeAdapter, fakeLending, type FakeLending } from "../fake_lending.js";
import {
  type ChainEnv,
  createWalletFromEnv,
  loadEnv,
  mnemonicVar,
  type NodeProvider,
  resolveNetwork,
  waitForTx,
} from "../node.js";
import {
  type SettingsDeployment,
  type SettingsRef,
  settingsRefFor,
} from "../settings.js";
import {
  type OffChainAdapter,
  type ScriptName,
  type VaultConfig,
  type VaultScripts,
  vaultScripts,
  withReferences,
} from "../vault.js";

// ## Options

/** Options every command accepts. */
export type GlobalOptions = {
  /** Wallet role: `MNEMONIC_<ROLE>`, falling back to `MNEMONIC`. */
  as?: string;
  /** Deployment file; default `deployment.<network>.json`. */
  deployment?: string;
  /** Build (and so evaluate) but do not submit. */
  dryRun: boolean;
  /** Succeed only if the transaction is rejected; never submits. */
  expectFail: boolean;
  /** Print full errors. */
  verbose: boolean;
};

export const ADA = 1_000_000n;

/** `"12.5"` ADA in lovelace. */
export function parseAda(text: string): bigint {
  const m = /^(\d+)(?:\.(\d{1,6}))?$/.exec(text.trim());
  if (m === null) throw new Error(`Not an ADA amount: "${text}"`);
  return BigInt(m[1]!) * ADA + BigInt((m[2] ?? "").padEnd(6, "0"));
}

export function formatAda(lovelace: bigint): string {
  const sign = lovelace < 0n ? "-" : "";
  const abs = lovelace < 0n ? -lovelace : lovelace;
  const frac = (abs % ADA).toString().padStart(6, "0").replace(/0+$/, "");
  return `${sign}${abs / ADA}${frac ? `.${frac}` : ""} ADA`;
}

export function parseInteger(text: string, what: string): bigint {
  if (!/^\d+$/.test(text.trim())) throw new Error(`${what} must be a whole number`);
  return BigInt(text.trim());
}

const UNITS: Record<string, number> = {
  ms: 1,
  s: 1_000,
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
};

/** `"90s"`, `"10m"`, `"2h"`, `"7d"` or plain milliseconds. */
export function parseDuration(text: string): number {
  const m = /^(\d+)(ms|s|m|h|d)?$/.exec(text.trim());
  if (m === null) throw new Error(`Not a duration: "${text}" (e.g. 90s, 10m, 2h, 7d)`);
  return Number(m[1]) * UNITS[m[2] ?? "ms"]!;
}

/** An absolute time: an ISO date, or `+<duration>` from now. POSIX ms. */
export function parseTime(text: string, now = Date.now()): number {
  if (text.startsWith("+")) return now + parseDuration(text.slice(1));
  const t = Date.parse(text);
  if (Number.isNaN(t)) throw new Error(`Not a time: "${text}" (ISO date or +duration)`);
  return t;
}

export const iso = (ms: number | bigint) => new Date(Number(ms)).toISOString();

export function parseBool(text: string): boolean {
  if (text === "true") return true;
  if (text === "false") return false;
  throw new Error(`Expected true or false, got "${text}"`);
}

// ## Deployment file

/** What the CLI has deployed on one network. Public chain data only. */
export type Deployment = {
  settings?: SettingsDeployment;
  /** TEST ONLY fake lending pool, by its admin key hash. */
  pool?: { adminKeyHash: string };
  vault?: {
    config: VaultConfig;
    /** Reference UTxOs holding the scripts (`vault-publish`). */
    references?: Partial<Record<ScriptName, { txHash: string; outputIndex: number }>>;
    created?: string;
  };
};

// Bigints are stored as "123n"; nothing else in the file ends in a
// digit followed by "n".
const replacer = (_: string, v: unknown) =>
  typeof v === "bigint" ? `${v}n` : v;
const reviver = (_: string, v: unknown) =>
  typeof v === "string" && /^-?\d+n$/.test(v) ? BigInt(v.slice(0, -1)) : v;

export function loadDeploymentFile(path: string): Deployment {
  if (!existsSync(path)) return {};
  return JSON.parse(readFileSync(path, "utf-8"), reviver) as Deployment;
}

export function saveDeploymentFile(path: string, d: Deployment): void {
  writeFileSync(path, `${JSON.stringify(d, replacer, 2)}\n`);
}

// ## Context

export type Context = {
  opts: GlobalOptions;
  role: string;
  env: ChainEnv;
  provider: NodeProvider;
  wallet: MeshWallet;
  address: string;
  network: NetworkInput;
  networkId: number;
  /** "preview", "preprod", "mainnet" or "devnet". */
  networkName: string;
  deploymentPath: string;
  deployment: Deployment;
  save(): void;
};

/** Connect as `opts.as`, or `defaultRole` when no role is given. */
export async function connect(
  opts: GlobalOptions,
  defaultRole: string,
): Promise<Context> {
  const role = opts.as ?? defaultRole;
  const loaded = loadEnv(undefined, role);
  if (!loaded.ok)
    throw new Error(
      `Missing configuration: ${loaded.missing.join(", ")}. See .env.example.`,
    );
  const env = loaded.env;
  const { wallet, provider } = await createWalletFromEnv(env);
  const network = await resolveNetwork(env, provider);
  const networkName = env.provider.kind === "yaci" ? "devnet" : env.network;
  const deploymentPath = opts.deployment ?? `deployment.${networkName}.json`;
  const deployment = loadDeploymentFile(deploymentPath);
  const ctx: Context = {
    opts,
    role,
    env,
    provider,
    wallet,
    address: await wallet.getChangeAddress(),
    network,
    networkId: env.networkId,
    networkName,
    deploymentPath,
    deployment,
    save: () => saveDeploymentFile(deploymentPath, ctx.deployment),
  };
  return ctx;
}

/** The input every builder takes. */
export const txInput = (ctx: Context) => ({
  provider: ctx.provider,
  wallet: ctx.wallet,
  network: ctx.network,
});

export const keyHashOf = (address: string): string =>
  deserializeAddress(address).pubKeyHash;

/** The bech32 address of `role`'s wallet. */
export async function roleAddress(ctx: Context, role: string): Promise<string> {
  if (role === ctx.role) return ctx.address;
  const loaded = loadEnv(undefined, role);
  if (!loaded.ok) throw new Error(`No wallet for role "${role}" (${mnemonicVar(role)})`);
  const { wallet } = await createWalletFromEnv({ ...ctx.env, mnemonic: loaded.env.mnemonic });
  return wallet.getChangeAddress();
}

/** A bech32 address as given, or a role's wallet address. */
export async function addressOf(ctx: Context, roleOrAddress: string): Promise<string> {
  return roleOrAddress.startsWith("addr")
    ? roleOrAddress
    : roleAddress(ctx, roleOrAddress);
}

/** A 56-hex key hash as given, or a role's payment key credential. */
export async function credentialOf(ctx: Context, roleOrHash: string): Promise<Credential> {
  if (/^[0-9a-f]{56}$/.test(roleOrHash)) return { kind: "key", hash: roleOrHash };
  return { kind: "key", hash: keyHashOf(await addressOf(ctx, roleOrHash)) };
}

export function requireBlueprint() {
  if (bundledBlueprint === null)
    throw new Error("No blueprint bundled. Run `just build` at the repo root first.");
  return bundledBlueprint;
}

export function refuseMainnet(ctx: Context, what: string): void {
  if (ctx.networkName === "mainnet") throw new Error(`${what} is test-only: refused on mainnet.`);
}

export function requireSettings(ctx: Context): SettingsDeployment {
  const s = ctx.deployment.settings;
  if (s === undefined)
    throw new Error(`No Settings in ${ctx.deploymentPath}. Run settings-init first.`);
  return s;
}

/** The Settings ref, when the vault has Settings. */
export function settingsRefOf(ctx: Context): SettingsRef | undefined {
  const s = ctx.deployment.settings;
  return s === undefined ? undefined : settingsRefFor(s, ctx.networkId);
}

export function requirePool(ctx: Context): FakeLending {
  const pool = ctx.deployment.pool;
  if (pool === undefined)
    throw new Error(`No fake pool in ${ctx.deploymentPath}. Run pool-init first.`);
  return fakeLending(requireBlueprint(), pool.adminKeyHash, ctx.networkId);
}

/** The off-chain adapter named `name`. Only the fake pool exists. */
export function adapterNamed(ctx: Context, name: string): OffChainAdapter {
  if (name !== "fake") throw new Error(`Unknown adapter "${name}" (only "fake")`);
  refuseMainnet(ctx, "The fake adapter");
  return fakeAdapter(ctx.provider, requirePool(ctx));
}

/** The vault's config, scripts (from references when published) and params. */
export async function loadVault(ctx: Context): Promise<{
  config: VaultConfig;
  scripts: VaultScripts;
}> {
  const vault = ctx.deployment.vault;
  if (vault === undefined)
    throw new Error(`No vault in ${ctx.deploymentPath}. Run vault-init first.`);
  let scripts = vaultScripts(requireBlueprint(), vault.config, ctx.networkId);
  const refs: Partial<Record<ScriptName, UTxO>> = {};
  for (const [name, ref] of Object.entries(vault.references ?? {}) as [
    ScriptName,
    { txHash: string; outputIndex: number },
  ][]) {
    const [utxo] = await ctx.provider.fetchUTxOs(ref.txHash, ref.outputIndex);
    if (utxo === undefined)
      throw new Error(`Reference UTxO for ${name} (${ref.txHash}#${ref.outputIndex}) is gone`);
    refs[name] = utxo;
  }
  scripts = withReferences(scripts, refs);
  return { config: vault.config, scripts };
}

// ## Submitting

/** Thrown instead of submitting under --dry-run or --expect-fail. */
export class NotSubmitted extends Error {}

const explorer: Record<string, string> = {
  preview: "https://preview.cardanoscan.io/transaction/",
  preprod: "https://preprod.cardanoscan.io/transaction/",
  mainnet: "https://cardanoscan.io/transaction/",
};

/**
 * Sign, submit and wait for `built`, unless --dry-run or --expect-fail.
 * Returns the tx hash.
 */
export async function submit(ctx: Context, built: BuiltTx, what: string): Promise<string> {
  if (ctx.opts.dryRun || ctx.opts.expectFail) {
    console.log(`${what}: built and evaluated, not submitted.`);
    throw new NotSubmitted(what);
  }
  await built.sign();
  await built.submit();
  const { txHash } = built;
  console.log(`${what}: submitted ${txHash}`);
  const link = explorer[ctx.networkName];
  if (link !== undefined) console.log(`  ${link}${txHash}`);
  await waitForTx(ctx.provider, txHash, ctx.address);
  console.log("  confirmed.");
  return txHash;
}

/** The error's message, with its causes (where Mesh keeps the ledger's reason). */
export function describeError(error: unknown, verbose: boolean): string {
  if (verbose) return inspect(error, { depth: 12 });
  // Mesh repeats a message down its cause chain: keep each one once.
  const parts: string[] = [];
  const seen = (m: string) => parts.some((p) => p.includes(m));
  for (let e: unknown = error; e !== undefined && parts.length < 5; ) {
    const message =
      e instanceof Error ? e.message : typeof e === "string" ? e : inspect(e, { depth: 6 });
    if (!seen(message)) parts.push(message);
    if (!(e instanceof Error)) break;
    e = e.cause;
  }
  return parts.join("\n  caused by: ");
}
