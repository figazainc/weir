import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { existsSync, readFileSync } from "node:fs";
import { extname, join, normalize, resolve } from "node:path";
import { inspect } from "node:util";

import {
  type BuiltTx,
  deserializeAddress,
  deserializePoolId,
  output,
  toMeshUtxo,
  TxBuilder,
  type UTxO,
} from "@meshsdk/core";
import { MeshWallet } from "@meshsdk/core";
import { Address, HexBlob, toTxUnspentOutput } from "@meshsdk/core-cst";

import { bundledBlueprint } from "../blueprint.js";
import { adjustPool, fakeAdapter, fakeLending, launchPool, readPool, valueOf } from "../fake_lending.js";
import { createWalletFromEnv, loadEnv, resolveNetwork, waitForTx } from "../node.js";
import {
  chainTime,
  findSettingsUtxo,
  launchSettings,
  type SettingsDeployment,
  settingsRefFor,
  type VaultSettings,
} from "../settings.js";
import {
  type AdapterEntry,
  admitNodes,
  cancelOrder,
  createVault,
  deployToAdapter,
  fillOrders,
  harvestVault,
  LOVELACE,
  payableFrom,
  placeOrder,
  PUBLISH_BATCHES,
  publishedReferences,
  publishScripts,
  type QueueEntry,
  readOrders,
  readQueue,
  readVault,
  recallFromAdapter,
  registerVaultSkipping,
  requestWithdrawal,
  reserveOf,
  type ScriptName,
  settleQueue,
  type Tranche,
  type VaultConfig,
  type VaultScripts,
  type VaultState,
  yieldSeniorShare,
  vaultRewards,
  vaultScripts,
  withReferences,
  yieldScriptHash,
} from "../vault.js";
import {
  ADA,
  adaText,
  bookFill,
  bookResult,
  checkCanSend,
  describeTrade,
  freeUtxos,
  HttpError,
  lovelaceIn,
  markPaid,
  migrateStore,
  moveFor,
  nameOf,
  newClient,
  type Payer,
  pickSeed,
  positionIn,
  priceOf,
  refKey,
  type TradeBody,
  trancheOf,
  trancheTable,
} from "./logic.js";
import {
  type Client,
  type DemoStore,
  type Explanation,
  type DemoVault,
  type LogEntry,
  loadStore,
  saveStore,
  toWire,
} from "./store.js";

// Demo server for the tranche-vault dashboard (`just demo`).
//
// Roles: the test wallet (MNEMONIC) is the sponsor, the admin and the
// operator. It creates the vault and locks the sponsor's first-loss
// commitment, fills orders, deploys to the strategy, recalls, settles,
// and administers the test-only fake lending pool ("earn yield",
// "crash"). Each client has a wallet of their own, derived from the same
// mnemonic (account 1, 2, …): they subscribe to and withdraw from either
// tranche with it, so on chain a client is their address. A connected
// browser wallet takes part the same way: this server builds its
// transactions and the wallet only signs, so the Demeter key never reaches
// the browser. Everything is a real preview transaction.

/** What one "send test ADA" click gives a client or the connected wallet, from the test wallet. */
const SEED_ADA = 200n;
const PORT = Number(process.env.DEMO_PORT ?? 8787);
/** DEMO_STORE points a test run at a copy, leaving the real demo.json alone. */
const STORE_PATH = resolve(process.env.DEMO_STORE ?? "demo.json");
const WEB_ROOT = resolve("web");
/**
 * Widest validity window a new vault accepts. Windows open at the last
 * block's time (the ledger checks them against the tip's slot), and preview
 * blocks can be a minute or more apart, so a window must stay open well past
 * the next block.
 */
const MAX_WINDOW_MS = 300_000;
/** Requests record their window's end as their time, so keep theirs shorter. */
const REQUEST_WINDOW_MS = 150_000;

/** The widest window this vault accepts, up to `longest`. */
function timing(vault: DemoVault, longest = MAX_WINDOW_MS) {
  const width = Number(vault.config.params.maxValidityWidth) - 2_000;
  return { ttlMs: Math.min(longest, width) };
}

// ## Setup

if (bundledBlueprint === null) {
  console.error("No blueprint bundled. Build it first: just -f ../on-chain/Justfile build");
  process.exit(1);
}
const blueprint = bundledBlueprint;

const envResult = loadEnv();
if (!envResult.ok) {
  console.error(
    `Missing configuration: ${envResult.missing.join(", ")}. Copy .env.example to .env.local and fill in the values.`,
  );
  process.exit(1);
}
const env = envResult.env;
const { wallet: testMesh, provider } = await createWalletFromEnv(env);
const network = await resolveNetwork(env, provider);
const networkId = env.networkId;
const testAddress = await testMesh.getChangeAddress();
const testKeyHash = deserializeAddress(testAddress).pubKeyHash;
const fake = fakeLending(blueprint, testKeyHash, networkId);
const adapter = fakeAdapter(provider, fake);

const store: DemoStore = migrateStore(loadStore(STORE_PATH));
const persist = () => saveStore(STORE_PATH, store);

const base = { provider, network };

// ## Signers: the test wallet and each client's
//
// A signer's transactions run one at a time, each after the previous one is
// confirmed, so no build selects a UTxO another one just spent. Different
// signers' transactions run side by side.

type Signer = {
  /** Shown as the log entry's actor. */
  label: string;
  address: string;
  wallet: MeshWallet;
  /** UTxOs its own submitted transactions spent: the indexer can list them for a while. */
  spent: Set<string>;
  chain: Promise<unknown>;
  busy: string | null;
};

function signer(label: string, wallet: MeshWallet, address: string): Signer {
  return { label, address, wallet, spent: new Set(), chain: Promise.resolve(), busy: null };
}

/** A signer's wallet as the builders see it: minus its spent UTxOs, and the vault's seed. */
function payerOf(s: Signer) {
  return {
    getChangeAddress: async () => s.address,
    getNetworkId: async () => networkId,
    // The seed must survive until Create, which spends it explicitly.
    getUtxos: async () =>
      freeUtxos(await s.wallet.getUtxos(), s.spent, store.vault?.phase === "live" ? undefined : store.vault?.config.seed),
    signTx: (tx: string, partialSign?: boolean, returnFullTx?: boolean) => s.wallet.signTx(tx, partialSign, returnFullTx),
  };
}

const testSigner = signer("operator", testMesh, testAddress);
const testPayer = payerOf(testSigner);
const asTest = { ...base, wallet: testPayer };

const clientSigners = new Map<number, Signer>();

/** Account `account` of the test wallet's mnemonic: a client's own wallet. */
async function clientWallet(account: number): Promise<{ wallet: MeshWallet; address: string }> {
  const wallet = new MeshWallet({
    networkId,
    fetcher: provider,
    submitter: provider,
    key: { type: "mnemonic", words: env.mnemonic },
    accountIndex: account,
  });
  await wallet.init();
  return { wallet, address: await wallet.getChangeAddress() };
}

async function signerOf(client: Client): Promise<Signer> {
  let s = clientSigners.get(client.id);
  if (s === undefined) {
    const { wallet, address } = await clientWallet(client.id);
    if (address !== client.address) throw new Error(`${client.name}'s wallet no longer derives to ${client.address}.`);
    s = signer(client.name, wallet, address);
    clientSigners.set(client.id, s);
  }
  s.label = client.name;
  return s;
}

// ## Log

let nextLogId = store.log.reduce((m, e) => Math.max(m, e.id), 0) + 1;

function addLog(actor: LogEntry["actor"], action: string, detail?: string): LogEntry {
  const entry: LogEntry = { id: nextLogId++, at: Date.now(), actor, action, detail, status: "pending" };
  store.log.unshift(entry);
  store.log.length = Math.min(store.log.length, 200);
  persist();
  return entry;
}

function errorText(error: unknown): string {
  if (error instanceof Error) {
    const cause = (error as { cause?: unknown }).cause;
    const causeText =
      cause === undefined ? "" : ` (${cause instanceof Error ? cause.message : inspect(cause, { depth: 4 })})`;
    return `${error.message}${causeText}`.slice(0, 1500);
  }
  return String(error).slice(0, 1500);
}

function fail(entry: LogEntry, error: unknown): void {
  entry.status = "failed";
  entry.error = errorText(error);
  persist();
  console.error(`[${entry.action}]`, inspect(error, { depth: 8 }));
}

async function confirm(entry: LogEntry, txHash: string, address?: string): Promise<void> {
  try {
    await waitForTx(provider, txHash, address);
    entry.status = "confirmed";
  } catch (error) {
    fail(entry, error);
  }
  persist();
}

// ## Server-signed transactions, one at a time per signer
//
// The HTTP call returns once submitted.

function serial<T>(who: Signer, label: string, fn: () => Promise<T>): Promise<T> {
  const run = who.chain.then(async () => {
    who.busy = label;
    try {
      return await fn();
    } finally {
      who.busy = null;
    }
  });
  who.chain = run.catch(() => undefined);
  return run;
}

type OperatorBuild = {
  built: BuiltTx;
  /** Runs once submitted: book client moves, attach an explanation. */
  after?: (entry: LogEntry) => void;
  /** Runs once confirmed. */
  onConfirmed?: () => Promise<void>;
};

const operatorTx = (action: string, detail: string | undefined, build: () => Promise<OperatorBuild>) =>
  signerTx(testSigner, action, detail, build);

/**
 * Build, sign and submit with `who`'s wallet. Resolves when first submitted.
 * A transaction whose validity window closed before a block took it (preview
 * can go two minutes without a block) is rebuilt and resubmitted, up to
 * twice: once its window has passed it can never land, so this is safe.
 */
function signerTx(
  who: Signer,
  action: string,
  detail: string | undefined,
  build: () => Promise<OperatorBuild>,
): Promise<{ txHash: string; confirmed: Promise<string | undefined> }> {
  return new Promise((resolveSubmitted, rejectSubmitted) => {
    let settled = false;
    // Resolves with the hash that landed, or undefined if none did.
    let markConfirmed: (hash?: string) => void = () => undefined;
    const confirmedAll = new Promise<string | undefined>((r) => (markConfirmed = r));
    let landed: string | undefined;
    void serial(who, action, async () => {
      for (let attempt = 1; attempt <= 3; attempt++) {
        const entry = addLog(who.label, action, attempt === 1 ? detail : `${detail ?? ""} (retry ${attempt - 1})`.trim());
        let hash: string;
        let hooks: Omit<OperatorBuild, "built">;
        try {
          const { built, ...rest } = await build();
          hooks = rest;
          await built.sign();
          await built.submit();
          for (const u of built.inputs) who.spent.add(refKey(u));
          hash = built.txHash;
          entry.txHash = hash;
          persist();
        } catch (error) {
          fail(entry, error);
          // The indexer can be mid-update right after our last transaction:
          // a UTxO it lists is spent, or its successor isn't listed yet.
          if (attempt < 3 && /queue root|not found|BadInputsUTxO|UnknownTxIn/i.test(errorText(error))) {
            entry.error = `${entry.error} (the chain view was mid-update; rebuilding)`;
            persist();
            await new Promise((r) => setTimeout(r, 15_000));
            continue;
          }
          if (!settled) rejectSubmitted(error);
          settled = true;
          markConfirmed(undefined);
          return;
        }
        if (!settled) resolveSubmitted({ txHash: hash, confirmed: confirmedAll });
        settled = true;
        await confirm(entry, hash, who.address);
        if (entry.status === "confirmed") {
          // Book client moves and the explanation only once the chain has it.
          landed = hash;
          hooks.after?.(entry);
          persist();
          try {
            await hooks.onConfirmed?.();
            persist();
          } catch (error) {
            console.error(inspect(error, { depth: 6 }));
          }
          break;
        }
        if (!(entry.error ?? "").includes("not confirmed in time")) break;
        entry.error = `Expired before a block took it (${env.network} had a long gap between blocks). Rebuilding.`;
        persist();
      }
      markConfirmed(landed);
    });
  });
}

// ## The vault's scripts

let scriptsCache: { key: string; scripts: VaultScripts } | null = null;

async function scriptsOf(vault: DemoVault): Promise<VaultScripts> {
  const key = JSON.stringify(vault.refs) + vault.config.seed.txHash;
  if (scriptsCache?.key === key) return scriptsCache.scripts;
  const raw = vaultScripts(blueprint, vault.config, networkId);
  const refs: Partial<Record<ScriptName, UTxO>> = {};
  for (const [name, ref] of Object.entries(vault.refs) as [ScriptName, { txHash: string; outputIndex: number }][]) {
    const [utxo] = await provider.fetchUTxOs(ref.txHash, ref.outputIndex);
    if (utxo === undefined) throw new Error(`Reference script ${name} not found`);
    refs[name] = utxo;
  }
  const scripts = withReferences(raw, refs);
  scriptsCache = { key, scripts };
  return scripts;
}

/** The vault's Settings, as the builders read it; undefined without an admin. */
const settingsOf = (vault: DemoVault) =>
  vault.settings === undefined ? undefined : settingsRefFor(vault.settings, networkId);

function requireVault(phase?: DemoVault["phase"]): DemoVault {
  const vault = store.vault;
  if (vault === undefined) throw new HttpError(409, "No vault yet. Create one first.");
  if (phase !== undefined && vault.phase !== phase)
    throw new HttpError(409, `The vault is ${vault.phase}, not ${phase}.`);
  return vault;
}

// ## The connected wallet, as the browser sends it

type WalletSnapshot = { address: string; utxos: string[] };

function toBech32(address: string): string {
  if (address.startsWith("addr")) return address;
  return Address.fromBytes(HexBlob(address)).toBech32();
}

function browserWallet(snapshot: WalletSnapshot | undefined) {
  if (snapshot === undefined || typeof snapshot.address !== "string" || !Array.isArray(snapshot.utxos))
    throw new HttpError(400, "Connect a wallet first.");
  const address = toBech32(snapshot.address);
  const utxos = snapshot.utxos.map((u) => toMeshUtxo(u));
  return {
    address,
    utxos,
    wallet: {
      getChangeAddress: async () => address,
      getUtxos: async () => utxos,
      getNetworkId: async () => networkId,
    },
  };
}

/**
 * The connected wallet minus coins the chain shows as spent. A browser wallet
 * can lag the chain and keep listing coins an earlier transaction used;
 * a build that selects them is refused ("All inputs are spent"). A coin
 * whose transaction the indexer doesn't know yet is kept: it is too new.
 */
// Coins its transactions we submitted spend. Until those confirm (and
// a while after, while wallet and indexer catch up) the browser wallet still
// lists them, and a second transaction built on them is refused.
const browserInFlight = new Map<string, { action: string; refs: Set<string>; settledAt?: number }>();
const IN_FLIGHT_GRACE_MS = 180_000;

function inFlightRefs(): Set<string> {
  const refs = new Set<string>();
  for (const [hash, f] of browserInFlight) {
    if (f.settledAt !== undefined && Date.now() - f.settledAt > IN_FLIGHT_GRACE_MS) browserInFlight.delete(hash);
    else for (const r of f.refs) refs.add(r);
  }
  return refs;
}

/** The connected wallet's transaction still waiting for the chain, if any. */
const confirming = () => [...browserInFlight.values()].find((f) => f.settledAt === undefined);

async function liveBrowserWallet(snapshot: WalletSnapshot | undefined) {
  const raw = browserWallet(snapshot);
  const busyRefs = inFlightRefs();
  const mine = { ...raw, utxos: raw.utxos.filter((u) => !busyRefs.has(`${u.input.txHash}#${u.input.outputIndex}`)) };
  const addresses = [...new Set(mine.utxos.map((u) => u.output.address))];
  const onChain = new Set(
    (await Promise.all(addresses.map((a) => provider.fetchAddressUTxOs(a))))
      .flat()
      .map((u) => `${u.input.txHash}#${u.input.outputIndex}`),
  );
  const live: UTxO[] = [];
  for (const u of mine.utxos) {
    if (onChain.has(`${u.input.txHash}#${u.input.outputIndex}`)) live.push(u);
    else if ((await provider.fetchUTxOs(u.input.txHash).catch(() => [])).length === 0) live.push(u);
  }
  const waiting = confirming();
  if (live.length === 0 && waiting !== undefined)
    throw new HttpError(409, `"${waiting.action}" is still confirming and is using this wallet's coins. Try again once it shows as done.`);
  if (live.length === 0 && raw.utxos.length > 0)
    throw new HttpError(409, "Your wallet hasn't caught up with the chain yet: every coin it lists is already spent. Wait a minute (or reopen the wallet) and try again.");
  return { ...mine, utxos: live, wallet: { ...mine.wallet, getUtxos: async () => live } };
}

// ## Pending connected-wallet transactions: built here, signed in the browser

type PendingBuild = {
  built: BuiltTx;
  action: string;
  detail?: string;
  onSubmitted?: (txHash: string) => void;
};
const pending = new Map<string, PendingBuild>();

function offer(p: PendingBuild) {
  pending.set(p.built.txHash, p);
  return { txHash: p.built.txHash, tx: p.built.tx, fee: p.built.fee };
}

// ## Demo browser wallet (DEMO_WALLET=1, for recordings)
//
// A CIP-30 wallet the page can connect to without an extension. Its key is
// HEADLESS_DEMO_MNEMONIC from .env.local, held here; the page asks this server for
// its UTxOs and signatures. Off unless DEMO_WALLET=1; the server only
// listens on 127.0.0.1.

const demoWallet =
  process.env.DEMO_WALLET === "1" && (process.env.HEADLESS_DEMO_MNEMONIC ?? "").trim()
    ? new MeshWallet({
        networkId: 0,
        fetcher: provider,
        key: { type: "mnemonic", words: process.env.HEADLESS_DEMO_MNEMONIC!.trim().split(/\s+/) },
      })
    : undefined;
if (demoWallet) await demoWallet.init();
const demoSpent = new Set<string>();

async function demoWalletState() {
  if (!demoWallet) throw new HttpError(404, "The demo wallet is off.");
  const utxos = (await demoWallet.getUtxos()).filter(
    (u) => !demoSpent.has(`${u.input.txHash}#${u.input.outputIndex}`),
  );
  return {
    address: await demoWallet.getChangeAddressHex(),
    utxos: utxos.map((u) => toTxUnspentOutput(u).toCbor()),
  };
}

async function demoWalletSign(tx: unknown) {
  if (!demoWallet) throw new HttpError(404, "The demo wallet is off.");
  const build = [...pending.values()].find((p) => p.built.tx === tx);
  if (build === undefined) throw new HttpError(400, "The demo wallet signs only transactions this server built.");
  for (const u of build.built.inputs) demoSpent.add(`${u.txHash}#${u.outputIndex}`);
  return { witness: await demoWallet.signTx(String(tx), true, false) };
}

// ## Status

async function walletAda(address: string): Promise<bigint> {
  const utxos = await provider.fetchAddressUTxOs(address);
  return utxos.reduce((sum, u) => sum + lovelaceIn(u), 0n);
}

async function poolStatus() {
  try {
    const { state, utxo } = await readPool(provider, fake);
    return {
      launched: true,
      claim: state.claim,
      receipts: state.receipts,
      liquid: lovelaceIn(utxo) - state.minUtxo,
    };
  } catch {
    return { launched: false };
  }
}

async function liveState(): Promise<{ vault: DemoVault; state: VaultState } | null> {
  const vault = store.vault;
  if (vault === undefined || vault.phase !== "live") return null;
  const read = await readVault(provider, await scriptsOf(vault), networkId);
  return read === undefined ? null : { vault, state: read.state };
}

const unitOf = (vaultHash: string, tranche: Tranche) => vaultHash + Buffer.from(tranche).toString("hex");

/** ADA and vault units at an address, from the chain. */
async function holdings(address: string, vaultHash: string | undefined) {
  const utxos = await provider.fetchAddressUTxOs(address).catch(() => [] as UTxO[]);
  const total = (unit: string) =>
    utxos.reduce((t, u) => t + BigInt(u.output.amount.find((a) => a.unit === unit)?.quantity ?? "0"), 0n);
  return {
    lovelace: total("lovelace"),
    units: {
      senior: vaultHash === undefined ? 0n : total(unitOf(vaultHash, "senior")),
      junior: vaultHash === undefined ? 0n : total(unitOf(vaultHash, "junior")),
    },
  };
}

async function vaultStatus(vault: DemoVault, wallet?: string) {
  const params = vault.config.params;
  const summary = {
    phase: vault.phase,
    sponsor: vault.sponsor,
    sponsorLock: vault.sponsorLock,
    createTx: vault.createTx,
    params: {
      minJuniorBps: params.minJuniorBps,
      minReserveBps: params.minReserveBps,
      juniorBonusBps: vault.config.juniorBonusBps,
      juniorNotice: params.juniorNotice,
      admitDelay: params.admitDelay,
      maturity: params.maturity,
      fillBatch: params.fillBatch,
      maxValidityWidth: params.maxValidityWidth,
      maxDeployedEntries: params.maxDeployedEntries,
      operator: params.operator,
      stakePool: vault.config.stakePool,
      adapters: params.adapters,
    },
    admin:
      vault.settings === undefined
        ? null
        : { applyDelay: vault.settings.applyDelay, authKeyHash: vault.settings.authKeyHash, launchTx: vault.settingsTx },
    clients: vault.clients,
    creatingClients,
    moves: vault.moves,
  };
  if (vault.phase === "publishing" || vault.phase === "failed") return summary;

  const scripts = await scriptsOf(vault);
  const ref = (name: ScriptName) => vault.refs[name]?.txHash;
  const contracts = [
    { name: "Vault", role: "Holds the fund's cash and the queue; mints and burns senior/junior units", hash: scripts.vaultHash, address: scripts.address, refTx: ref("vault") },
    { name: "State NFT policy", role: "One-shot token that authenticates the vault's state", hash: scripts.statePolicy, refTx: ref("state") },
    { name: "Stake credential", role: "Stakes the reserve; rewards are vault yield", hash: scripts.stakeHash, refTx: ref("stake") },
    { name: "Yield split", role: `Splits gains pro-rata, ${Number(vault.config.juniorBonusBps) / 100}% of seniors' share to juniors`, hash: scripts.yieldHash, refTx: ref("yield") },
    { name: "Queue logic", role: "Withdrawal requests, admit, settle", hash: scripts.queueHash, refTx: ref("queue") },
    { name: "Order logic", role: "Subscriptions: place, fill, cancel", hash: scripts.ordersHash, refTx: ref("orders") },
    { name: "Lifecycle logic", role: "Create, wind-down, release, close", hash: scripts.lifecycleHash, refTx: ref("lifecycle") },
    { name: "Capital logic", role: "Deploy, recall, harvest", hash: scripts.capitalHash, refTx: ref("capital") },
    { name: "Strategy pool (test)", role: "Fake lending protocol we control: earn yield, crash", hash: fake.poolHash, address: fake.poolAddress },
    { name: "Strategy adapter", role: "Values the vault's pool position for the vault", hash: fake.adapterHash },
  ];
  const sref = settingsOf(vault);
  if (sref !== undefined)
    contracts.push({ name: "Settings (admin)", role: "Timelocked admin controls; never moves funds", hash: sref.policyId, address: sref.address, refTx: vault.settingsTx });
  if (vault.phase !== "live") return { ...summary, contracts };
  const read = await readVault(provider, scripts, networkId);
  if (read === undefined) return { ...summary, address: scripts.address, state: null };
  const s = read.state;
  const reserve = reserveOf(s);
  const total = s.seniorValue + s.juniorValue;
  const orders = (await readOrders(provider, scripts, params, networkId)).map((o) => ({
    txHash: o.utxo.input.txHash,
    outputIndex: o.utxo.input.outputIndex,
    tranche: o.order.tranche,
    amount: o.amount,
    owner: o.order.owner,
    expiresAt: o.order.expiresAt,
    client: nameOf(vault, o.order.owner, wallet),
    clientId: vault.clients.find((c) => c.address === o.order.owner)?.id,
    mine: o.order.owner === wallet,
  }));
  const queue: Record<Tranche, { owner: string; shares: bigint }[]> = { senior: [], junior: [] };
  const heads: Partial<Record<Tranche, QueueEntry>> = {};
  for (const tranche of ["senior", "junior"] as Tranche[]) {
    const view = await readQueue(provider, scripts, tranche, networkId);
    heads[tranche] = view.linked[0]?.entry;
    const node = (linked: boolean) => (n: (typeof view.linked)[number]) => ({
      key: n.key,
      linked,
      owner: n.entry.owner,
      shares: n.entry.shares,
      insertedAt: n.entry.insertedAt,
      payableAt: payableFrom(params, n.entry),
      client: nameOf(vault, n.entry.owner, wallet),
    });
    queue[tranche] = [...view.linked.map(node(true)), ...view.unlinked.map(node(false))];
  }
  const owed = (e: QueueEntry | undefined) => {
    if (e === undefined) return 0n;
    const [shares, value] =
      e.tranche === "senior" ? [s.seniorShares, s.seniorValue] : [s.juniorShares, s.juniorValue];
    return shares === 0n ? 0n : (e.shares * value) / shares;
  };
  const head = heads.senior ?? heads.junior;
  const headOwed = owed(head);
  const position = s.deployed[0]?.[1];
  let mark: bigint | null = null;
  if (position !== undefined) {
    try {
      mark = await adapter.quoteRedeem(position.receipts);
    } catch {
      mark = null;
    }
  }
  let recall: { allowed: boolean; reason: string };
  if (position === undefined) recall = { allowed: false, reason: "Nothing is deployed." };
  else if (s.woundDown) recall = { allowed: true, reason: "The vault is wound down." };
  else if (reserve * 10_000n < params.minReserveBps * total)
    recall = { allowed: true, reason: "The reserve is below its floor." };
  else if (head !== undefined && headOwed > reserve)
    recall = { allowed: true, reason: `The next exit needs ${adaText(headOwed)}; the reserve holds ${adaText(reserve)}.` };
  else
    recall = {
      allowed: false,
      reason: "Recall is allowed only to pay an exit the reserve can't cover, to restore the reserve floor, or after wind-down.",
    };
  let rewards = 0n;
  try {
    rewards = await vaultRewards(provider, scripts, networkId);
  } catch {
    rewards = 0n;
  }
  const price = { senior: priceOf(s.seniorValue, s.seniorShares), junior: priceOf(s.juniorValue, s.juniorShares) };
  /** One holder's position in each tranche: units on chain, plus their cost basis and payouts. */
  const positionOf = async (address: string) => {
    const held = await holdings(address, scripts.vaultHash);
    const at = (t: Tranche) =>
      positionIn(t, { address, units: held.units[t], moves: vault.moves, orders, queue: queue[t], price: price[t] });
    return { lovelace: held.lovelace, senior: at("senior"), junior: at("junior") };
  };
  const clients = await Promise.all(vault.clients.map(async (c) => ({ ...c, ...(await positionOf(c.address)) })));
  const you = wallet === undefined ? null : { address: wallet, ...(await positionOf(wallet)) };
  return {
    ...summary,
    contracts,
    clients,
    you,
    price,
    address: scripts.address,
    state: s,
    reserve,
    total,
    juniorFloorOk: s.juniorValue * 10_000n >= params.minJuniorBps * total,
    reserveFloorOk: reserve * 10_000n >= params.minReserveBps * total,
    orders,
    queue,
    headOwed,
    position: position === undefined ? null : { ...position, mark },
    recall,
    rewards,
  };
}

async function status(wallet?: string) {
  const [testAda, pool, now] = await Promise.all([
    walletAda(testAddress),
    poolStatus(),
    chainTime(provider),
  ]);
  let vault: unknown = null;
  let vaultError: string | undefined;
  if (store.vault !== undefined) {
    try {
      vault = await vaultStatus(store.vault, wallet);
    } catch (error) {
      vaultError = errorText(error);
      vault = { phase: store.vault.phase, moves: store.vault.moves };
    }
  }
  return {
    network: env.network,
    chainTime: now,
    testWallet: { address: testAddress, keyHash: testKeyHash, lovelace: testAda },
    testAdapter: { adapterHash: fake.adapterHash, receipt: fake.receipt },
    seedAda: SEED_ADA,
    busy: testSigner.busy,
    pool,
    vault,
    vaultError,
    log: store.log.filter((e) => e.at >= (store.logSince ?? 0)).slice(0, 60),
  };
}

// ## Vault setup: the test wallet publishes, registers and creates it, as sponsor

async function pickStakePool(): Promise<string> {
  const configured = (process.env.DEMO_STAKE_POOL ?? "").trim();
  if (configured) return configured.startsWith("pool") ? deserializePoolId(configured) : configured;
  const pools = (await (provider as { get(url: string): Promise<unknown> }).get("pools?count=5")) as string[];
  if (!Array.isArray(pools) || pools.length === 0) throw new Error("No stake pool found; set DEMO_STAKE_POOL.");
  return deserializePoolId(pools[0]!);
}

type AdapterInput = {
  /** "test": the preview test lending pool. "custom": entered by hand. */
  kind?: "test" | "custom";
  adapterHash?: string;
  receiptPolicy?: string;
  /** Hex asset name of the receipt token. */
  receiptName?: string;
  capAda?: number;
};

/** The vault's terms. Fields left out keep the dashboard's defaults. */
type SetupForm = {
  sponsorLockAda?: number;
  minJuniorBps?: number;
  juniorBonusBps?: number;
  minReserveBps?: number;
  /** Dashboard form; the builder sends `juniorNoticeMs`. */
  juniorNoticeMin?: number;
  juniorNoticeMs?: number;
  admitDelayMs?: number;
  /** POSIX ms. */
  maturityMs?: number;
  maxValidityWidthMs?: number;
  fillBatch?: number;
  maxDeployedEntries?: number;
  adapters?: AdapterInput[];
  operator?: { kind: "test" } | { kind: "key" | "script"; hash?: string };
  /** Bech32 or hex pool id; blank picks one. */
  stakePool?: string;
  admin?: { kind: "none" } | { kind: "test"; applyDelayMs?: number };
};

const bps = (v: unknown, fallback: number) => {
  const n = Number(v ?? fallback);
  if (!Number.isInteger(n) || n < 0 || n > 10_000) throw new HttpError(400, "Ratios are 0–10,000 bps.");
  return BigInt(n);
};

const whole = (v: unknown, fallback: number, what: string, min: number) => {
  const n = Number(v ?? fallback);
  if (!Number.isSafeInteger(n) || n < min) throw new HttpError(400, `${what} must be a whole number, at least ${min}.`);
  return BigInt(n);
};

const HASH28 = /^[0-9a-f]{56}$/;
const hex = (v: unknown) => String(v ?? "").trim().toLowerCase();

/** Mirrors on-chain `adapters_are_valid` for an ADA vault. */
function adaptersOf(list: AdapterInput[] | undefined): AdapterEntry[] {
  const entries = (list ?? [{ kind: "test", capAda: 1_000_000 }]).map((a, i): AdapterEntry => {
    const n = `Adapter ${i + 1}`;
    const cap = BigInt(Math.round(Number(a.capAda ?? 0))) * ADA;
    if (cap <= 0n) throw new HttpError(400, `${n}: the cap must be positive.`);
    if (a.kind !== "custom") return { adapterHash: fake.adapterHash, receipt: fake.receipt, cap };
    const adapterHash = hex(a.adapterHash);
    const policyId = hex(a.receiptPolicy);
    const assetName = hex(a.receiptName);
    if (!HASH28.test(adapterHash)) throw new HttpError(400, `${n}: the adapter hash is 56 hex characters.`);
    if (!HASH28.test(policyId)) throw new HttpError(400, `${n}: the receipt policy id is 56 hex characters.`);
    if (!/^([0-9a-f]{2}){0,32}$/.test(assetName)) throw new HttpError(400, `${n}: the receipt name is hex, at most 32 bytes.`);
    return { adapterHash, receipt: { policyId, assetName }, cap };
  });
  entries.forEach((a, i) => {
    for (const b of entries.slice(i + 1)) {
      if (a.adapterHash === b.adapterHash) throw new HttpError(400, "Each adapter can appear only once.");
      if (a.receipt.policyId === b.receipt.policyId && a.receipt.assetName === b.receipt.assetName)
        throw new HttpError(400, "Each adapter needs its own receipt token.");
    }
  });
  return entries;
}

function operatorOf(op: SetupForm["operator"]) {
  if (op === undefined || op.kind === "test") return { kind: "key" as const, hash: testKeyHash };
  if (op.kind !== "key" && op.kind !== "script") throw new HttpError(400, "The operator is a key or a script.");
  const hash = hex(op.hash);
  if (!HASH28.test(hash)) throw new HttpError(400, "The operator's hash is 56 hex characters.");
  return { kind: op.kind, hash };
}

async function stakePoolOf(v: unknown): Promise<string> {
  const id = String(v ?? "").trim();
  if (id === "") return pickStakePool();
  if (HASH28.test(id.toLowerCase())) return id.toLowerCase();
  try {
    return deserializePoolId(id);
  } catch {
    throw new HttpError(400, "The stake pool is a pool1… id or 56 hex characters.");
  }
}

/** Settings' first value: the vault's own terms, nothing paused. */
const initialSettings = (config: VaultConfig): VaultSettings => ({
  depositsPaused: false,
  adapters: config.params.adapters.map((a) => ({ adapterHash: a.adapterHash, cap: a.cap })),
  windDown: false,
  stakePool: config.stakePool,
  operator: config.params.operator,
});

async function setupVault(body: { form?: SetupForm }) {
  if (store.vault !== undefined && store.vault.phase !== "failed")
    throw new HttpError(409, "A vault already exists. Reset the demo to create another.");
  const form = body.form ?? {};
  const sponsorLock = BigInt(Math.round(Number(form.sponsorLockAda ?? 100))) * ADA;
  if (sponsorLock < 0n) throw new HttpError(400, "The sponsor lock can't be negative.");
  const adapters = adaptersOf(form.adapters);
  if (adapters.some((a) => a.adapterHash === fake.adapterHash) && !(await poolStatus()).launched)
    throw new HttpError(409, "Launch the strategy pool first.");
  const maturity = whole(form.maturityMs, Date.now() + 14 * 86_400_000, "Maturity", 1);
  if (maturity <= BigInt(Date.now())) throw new HttpError(400, "Maturity must be in the future.");

  // The seed is the test wallet's largest UTxO; publishing leaves it alone (see payerOf).
  const coins = await testPayer.getUtxos();
  const seed = pickSeed(coins, sponsorLock);
  if (seed === undefined)
    throw new HttpError(
      400,
      `The test wallet needs a UTxO of at least the sponsor lock + 20 ADA. Refill it from the ${env.network} faucet: ${testAddress}`,
    );

  // An admin: a Settings instance the test wallet's key controls. Its NFT is
  // a vault parameter, so its seed is fixed here, before the scripts.
  let settings: SettingsDeployment | undefined;
  if (form.admin?.kind === "test") {
    const other = coins.find((u) => refKey(u.input) !== refKey(seed.input) && lovelaceIn(u) >= 10n * ADA);
    if (other === undefined)
      throw new HttpError(400, `The Settings launch needs a second UTxO of at least 10 ADA in the test wallet besides the vault's seed: ${testAddress}`);
    settings = {
      seedUtxo: { txHash: other.input.txHash, outputIndex: other.input.outputIndex },
      authKeyHash: testKeyHash,
      applyDelay: Number(whole(form.admin.applyDelayMs, 0, "The apply delay", 0)),
    };
  }
  const settingsRef = settings === undefined ? undefined : settingsRefFor(settings, networkId);

  const juniorBonusBps = bps(form.juniorBonusBps, 2_000);
  const config: VaultConfig = {
    seed: { txHash: seed.input.txHash, outputIndex: seed.input.outputIndex },
    params: {
      asset: LOVELACE,
      minJuniorBps: bps(form.minJuniorBps, 2_000),
      minReserveBps: bps(form.minReserveBps, 1_000),
      yieldScript: yieldScriptHash(blueprint, juniorBonusBps),
      adapters,
      settings: settingsRef === undefined ? null : { policyId: settingsRef.policyId, assetName: settingsRef.tokenName },
      maturity,
      juniorNotice:
        form.juniorNoticeMs !== undefined
          ? whole(form.juniorNoticeMs, 0, "The junior notice", 0)
          : BigInt(Math.round(Number(form.juniorNoticeMin ?? 2) * 60_000)),
      maxValidityWidth: whole(form.maxValidityWidthMs, MAX_WINDOW_MS, "The validity window", 60_000),
      admitDelay: whole(form.admitDelayMs, 30_000, "The admit delay", 0),
      operator: operatorOf(form.operator),
      fillBatch: whole(form.fillBatch, 3, "The fill batch", 1),
      maxDeployedEntries: whole(form.maxDeployedEntries, 1, "Max deployed positions", 0),
    },
    stakePool: await stakePoolOf(form.stakePool),
    juniorBonusBps,
  };
  const vault: DemoVault = {
    config,
    sponsor: testAddress,
    sponsorLock,
    refs: {},
    phase: "publishing",
    settings,
    clients: [],
    moves: [],
  };
  store.vault = vault;
  scriptsCache = null;
  persist();

  void publishAndRegister(vault);
  return { phase: vault.phase };
}

/**
 * Launch the vault's Settings with the test wallet, spending the seed fixed
 * at setup. Skipped once launched, or if the NFT is already on chain.
 */
async function launchVaultSettings(vault: DemoVault, settings: SettingsDeployment): Promise<void> {
  if (vault.settingsTx !== undefined) return;
  if ((await findSettingsUtxo(provider, settingsRefFor(settings, networkId))) !== undefined) {
    vault.settingsTx = "on chain";
    persist();
    return;
  }
  const { confirmed } = await operatorTx(
    "Launch Settings",
    `admin: the test wallet's key, apply delay ${settings.applyDelay / 1000} s`,
    async () => {
      const { built, deployment } = await launchSettings({
        ...asTest,
        applyDelay: settings.applyDelay,
        initial: initialSettings(vault.config),
        seed: settings.seedUtxo,
      });
      if (deployment.authKeyHash !== settings.authKeyHash) throw new Error("The test wallet changed since setup.");
      return { built };
    },
  );
  const txHash = await confirmed;
  if (txHash === undefined) throw new Error("The Settings launch did not land.");
  vault.settingsTx = txHash;
  persist();
}

/**
 * Publish the vault's scripts, register its credentials and create it,
 * all with the test wallet. Resumable: steps already done are skipped.
 */
async function publishAndRegister(vault: DemoVault): Promise<void> {
  vault.phase = "publishing";
  persist();
  const scripts = vaultScripts(blueprint, vault.config, networkId);
  try {
    // First, while its seed is still unspent.
    if (vault.settings !== undefined) await launchVaultSettings(vault, vault.settings);
    let n = 0;
    for (const names of PUBLISH_BATCHES) {
      n++;
      if (names.every((name) => vault.refs[name] !== undefined)) continue;
      const { confirmed } = await operatorTx(
        "Publish contracts",
        `${n}/${PUBLISH_BATCHES.length}: ${names.join(", ")}`,
        async () => ({ built: await publishScripts(asTest, scripts, names) }),
      );
      const txHash = await confirmed;
      if (txHash === undefined) throw new Error(`Publishing ${names.join(", ")} did not land.`);
      // The indexer can confirm a transaction before it serves its outputs.
      let refs: Awaited<ReturnType<typeof publishedReferences>> | undefined;
      for (let attempt = 1; refs === undefined; attempt++) {
        try {
          refs = await publishedReferences(provider, txHash, names);
        } catch (error) {
          if (attempt >= 20) throw error;
          await new Promise((r) => setTimeout(r, 3000));
        }
      }
      for (const [name, utxo] of Object.entries(refs))
        vault.refs[name as ScriptName] = { txHash: utxo!.input.txHash, outputIndex: utxo!.input.outputIndex };
      persist();
    }
    await serial(testSigner, "Register contracts", async () => {
      const entry = addLog("operator", "Register contracts", "withdraw-0 credentials of the vault, yield and adapters");
      try {
        await registerVaultSkipping(
          asTest,
          await scriptsOf(vault),
          vault.config.params.adapters.map((a) => a.adapterHash),
        );
        entry.status = "confirmed";
        persist();
      } catch (error) {
        fail(entry, error);
        throw error;
      }
    });
    vault.phase = "ready";
    persist();
    const { confirmed } = await operatorTx("Create vault", `sponsor locks ${vault.sponsorLock / ADA} ADA as junior`, async () => {
      const scripts = await scriptsOf(vault);
      const built = await createVault({
        ...asTest,
        scripts,
        settings: settingsOf(vault),
        config: vault.config,
        sponsor: vault.sponsor,
        sponsorLock: vault.sponsorLock,
      });
      return { built, after: () => (vault.createTx = built.txHash) };
    });
    if ((await confirmed) === undefined) throw new Error("Create did not land.");
    vault.phase = "live";
    persist();
  } catch (error) {
    const entry = addLog("operator", "Fund setup stopped", "retry to resume from the last published step");
    fail(entry, error);
    vault.phase = "failed";
    persist();
  }
}

// ## Clients and their trades
//
// A client's trades are signed here with their own wallet; the connected
// browser wallet's are built here and signed in the browser. Either way the
// order or request is owned by the trader's address.

/** Build an order, a withdrawal request or a cancel for the holder at `owner`, paid by `payer`. */
async function buildTrade(
  payer: Payer,
  owner: string,
  body: TradeBody,
): Promise<{ built: BuiltTx; onConfirmed: (txHash: string) => void }> {
  const vault = requireVault("live");
  const scripts = await scriptsOf(vault);
  const input = { ...base, wallet: payer, scripts, params: vault.config.params };
  switch (body.kind) {
    case "order": {
      const tranche = trancheOf(body.tranche);
      const amount = BigInt(Math.round(Number(body.amountAda ?? 0) * 1_000_000));
      const { built } = await placeOrder({ ...input, ...timing(vault), tranche, amount, owner });
      return {
        built,
        onConfirmed: (txHash) => vault.moves.push({ owner, tranche, kind: "order", amount, txHash, status: "placed" }),
      };
    }
    case "request": {
      const tranche = trancheOf(body.tranche);
      const shares = BigInt(body.shares ?? "0");
      // Any UTxO without shares serves as the seed of the node's key.
      const seed = (await payer.getUtxos()).find((u) => u.output.amount.length === 1 && lovelaceIn(u) >= 3n * ADA);
      if (seed === undefined) throw new HttpError(400, "The wallet needs a plain ADA UTxO of at least 3 ADA. Send it some test ADA.");
      const { built, entry } = await requestWithdrawal({
        ...input,
        tranche,
        shares,
        owner,
        seed,
        ...timing(vault, REQUEST_WINDOW_MS),
      });
      return {
        built,
        onConfirmed: (txHash) =>
          vault.moves.push({ owner, tranche, kind: "request", amount: shares, txHash, status: "placed", insertedAt: entry.insertedAt }),
      };
    }
    case "cancel": {
      const items = await readOrders(provider, scripts, vault.config.params, networkId);
      const item = items.find(
        (i) => i.utxo.input.txHash === body.order?.txHash && i.utxo.input.outputIndex === body.order?.outputIndex,
      );
      if (item === undefined) throw new HttpError(404, "Order not found (already filled?).");
      if (item.order.owner !== owner) throw new HttpError(403, "Only the order's owner can cancel it.");
      const built = await cancelOrder({ ...input, item, ...timing(vault) });
      return {
        built,
        onConfirmed: () => {
          const move = moveFor(vault, item.utxo.input.txHash);
          if (move !== undefined) move.status = "cancelled";
        },
      };
    }
    default:
      throw new HttpError(400, `Unknown transaction "${body.kind}".`);
  }
}

function clientById(id: unknown): Client {
  const client = requireVault().clients.find((c) => c.id === Number(id));
  if (client === undefined) throw new HttpError(404, "No such client.");
  return client;
}

/** Clients whose wallet is still being derived: shown at once, ready to trade once derived. */
const creatingClients: { id: number; name: string }[] = [];

/**
 * Add a client now and derive their wallet (a fresh account of the test
 * wallet's mnemonic) in the background; the dashboard shows them as being
 * created until it is ready.
 */
function addClient(body: { name?: unknown }): { id: number; name: string } {
  const vault = requireVault();
  const { id, name } = newClient([...vault.clients, ...creatingClients], store.nextAccount, body.name);
  store.nextAccount = id + 1;
  persist();
  const creating = { id, name };
  creatingClients.push(creating);
  void clientWallet(id)
    .then(({ wallet, address }) => {
      clientSigners.set(id, signer(name, wallet, address));
      vault.clients.push({ id, name, address });
    })
    .catch((error) => fail(addLog("operator", "Create client wallet", name), error))
    .finally(() => {
      creatingClients.splice(creatingClients.indexOf(creating), 1);
      persist();
    });
  return creating;
}

/** A client's trade, signed with their wallet. */
async function clientTrade(id: unknown, body: TradeBody) {
  const client = clientById(id);
  const { action, detail } = describeTrade(client.name, body);
  const who = await signerOf(client);
  return signerTx(who, action, detail, async () => {
    const { built, onConfirmed } = await buildTrade(payerOf(who), client.address, body);
    return { built, after: () => onConfirmed(built.txHash) };
  });
}

/** Send test ADA from the test wallet. */
async function sendTestAda(address: string, to: string) {
  const lovelace = SEED_ADA * ADA;
  checkCanSend(await walletAda(testAddress), lovelace, testAddress, env.network);
  return operatorTx("Send test ADA", `${SEED_ADA.toLocaleString("en-US")} ADA to ${to}`, async () => {
    const builder = new TxBuilder({ network, provider });
    return { built: await builder.build([output({ address, value: { lovelace } })], { payer: testPayer }) };
  });
}

/** A connected-wallet trade: built here, signed in the browser, then sent to submitForWallet. */
async function buildForWallet(body: TradeBody & { wallet?: WalletSnapshot }) {
  const { action, detail } = describeTrade("Your wallet", body);
  const mine = await liveBrowserWallet(body.wallet);
  const { built, onConfirmed } = await buildTrade(mine.wallet, mine.address, body);
  return offer({ built, action, detail, onSubmitted: onConfirmed });
}

async function submitForWallet(body: { txHash?: string; witness?: string }) {
  const p = body.txHash === undefined ? undefined : pending.get(body.txHash);
  if (p === undefined) throw new HttpError(404, "That transaction expired. Build it again.");
  if (typeof body.witness !== "string") throw new HttpError(400, "Missing the wallet's signature.");
  const entry = addLog("connected wallet", p.action, p.detail);
  try {
    await p.built.addWitnesses(body.witness);
    await p.built.submit();
  } catch (error) {
    fail(entry, error);
    throw new HttpError(400, errorText(error));
  }
  pending.delete(p.built.txHash);
  const flight = {
    action: p.detail ?? p.action,
    refs: new Set(p.built.inputs.map((u) => `${u.txHash}#${u.outputIndex}`)),
    settledAt: undefined as number | undefined,
  };
  browserInFlight.set(p.built.txHash, flight);
  entry.txHash = p.built.txHash;
  persist();
  void confirm(entry, p.built.txHash).then(() => {
    flight.settledAt = Date.now();
    if (entry.status !== "confirmed") return;
    p.onSubmitted?.(p.built.txHash);
    persist();
  });
  return { txHash: p.built.txHash };
}

// ## Operator actions

type OperatorBody = { amountAda?: number; pct?: number; address?: string };

async function operatorAction(action: string, body: OperatorBody) {
  switch (action) {
    case "launch-pool": {
      if ((await poolStatus()).launched) throw new HttpError(409, "The pool is already launched.");
      return operatorTx("Launch strategy pool", "test-only fake lending protocol", async () => ({
        built: await launchPool({ ...asTest, fake, adminKeyHash: testKeyHash }),
      }));
    }
    case "faucet":
      return sendTestAda(toBech32(String(body.address ?? "")), "your wallet");
    case "fill": {
      const vault = requireVault("live");
      return operatorTx("Fill orders", "mint units at today's price, then pay the queue", async () => {
        const scripts = await scriptsOf(vault);
        const orders = (await readOrders(provider, scripts, vault.config.params, networkId)).filter(
          (o) => o.order.expiresAt > BigInt(Date.now() + MAX_WINDOW_MS),
        );
        const before = (await readVault(provider, scripts, networkId))!.state;
        const { built, filled, paid } = await fillOrders({
          ...asTest,
          scripts,
          settings: settingsOf(vault),
          params: vault.config.params,
          ...timing(vault),
          orders,
        });
        return {
          built,
          after: (entry) => {
            const lines: string[] = [];
            filled.forEach((f, i) => {
              const o = orders[i]!;
              bookFill(vault, { txHash: o.utxo.input.txHash, owner: o.order.owner, tranche: o.order.tranche, amount: o.amount }, f.shares);
              const who = nameOf(vault, o.order.owner) ?? "An order";
              const unitPrice = Number(o.amount) / Number(f.shares);
              lines.push(
                `${who}: ${adaText(o.amount)} bought ${(Number(f.shares) / 1e6).toLocaleString("en-US", { maximumFractionDigits: 2 })} ${o.order.tranche} units at ${unitPrice.toFixed(4)} ADA per unit.`,
              );
            });
            if (paid.length > 0) lines.push(`Every fill must also pay the queue: ${paid.length} redemption(s) paid.`);
            markPaid(vault, paid, before);
            entry.explain = { title: "Units minted at the current price", lines };
          },
        };
      });
    }
    case "admit": {
      const vault = requireVault("live");
      const scripts = await scriptsOf(vault);
      const results = [];
      for (const tranche of ["senior", "junior"] as Tranche[]) {
        const view = await readQueue(provider, scripts, tranche, networkId);
        if (view.unlinked.length === 0) continue;
        results.push(
          await operatorTx("Admit to queue", `${view.unlinked.length} ${tranche} request(s)`, async () => ({
            built: (await admitNodes({ ...asTest, scripts, tranche })).built,
          })),
        );
      }
      if (results.length === 0) throw new HttpError(409, "No requests are waiting to be admitted.");
      return results[0];
    }
    case "settle": {
      const vault = requireVault("live");
      return operatorTx("Settle queue", "pay redemptions: seniors first, then juniors, oldest first", async () => {
        const { built, paid, amounts } = await settleQueue({
          ...asTest,
          scripts: await scriptsOf(vault),
          params: vault.config.params,
          ...timing(vault),
        });
        return {
          built,
          after: (entry) => {
            const names = paid.map((e) => nameOf(vault, e.owner));
            markPaid(vault, paid, { seniorShares: 0n, seniorValue: 0n, juniorShares: 0n, juniorValue: 0n }, amounts);
            entry.explain = {
              title: "Redemptions paid in queue order",
              lines: [
                `Paid ${paid.length} request(s). Every senior request is paid before any junior one; within a tranche, oldest first.`,
                ...paid.map((e, i) => {
                  const who = names[i] ?? "A holder";
                  return `${i + 1}. ${who}: ${(Number(e.shares) / 1e6).toLocaleString("en-US")} ${e.tranche} units for ${adaText(amounts[i] ?? 0n)}.`;
                }),
              ],
            };
          },
        };
      });
    }
    case "deploy": {
      const vault = requireVault("live");
      const amount = BigInt(Math.round(Number(body.amountAda ?? 0) * 1_000_000));
      if (amount <= 0n) throw new HttpError(400, "Enter an amount.");
      return operatorTx("Deploy to strategy", `${Number(amount) / 1e6} ADA`, async () => ({
        built: (
          await deployToAdapter({
            ...asTest,
            scripts: await scriptsOf(vault),
            settings: settingsOf(vault),
            params: vault.config.params,
          ...timing(vault),
            adapter,
            amount,
          })
        ).built,
      }));
    }
    case "recall": {
      const vault = requireVault("live");
      return operatorTx("Recall from strategy", "realise the result and pay the queue", async () => {
        const before = (await readVault(provider, await scriptsOf(vault), networkId))!.state;
        const principal = before.deployed[0]?.[1].principal ?? 0n;
        const { built, gain, paid, amount } = await recallFromAdapter({
          ...asTest,
          scripts: await scriptsOf(vault),
          params: vault.config.params,
          ...timing(vault),
          adapter,
          juniorBonusBps: vault.config.juniorBonusBps,
        });
        return {
          built,
          after: (entry) => {
            entry.detail = `${adaText(amount)} back; ${gain >= 0n ? "gain" : "loss"} ${adaText(gain < 0n ? -gain : gain)}`;
            const booked = bookResult(before, gain, vault.config.juniorBonusBps);
            entry.explain = {
              title: gain >= 0n ? "Yield realised and split" : "Loss realised: junior first",
              lines: [
                `The vault pulled ${adaText(amount)} back from the strategy against ${adaText(principal)} it had put in.`,
                ...booked.lines,
                ...(paid.length > 0 ? [`Then it paid ${paid.length} queued redemption(s) at the new prices.`] : []),
              ],
              table: trancheTable(before, booked.senior, booked.junior),
            };
            markPaid(vault, paid, {
              ...before,
              seniorValue: before.seniorValue + booked.senior,
              juniorValue: before.juniorValue + booked.junior,
            });
          },
        };
      });
    }
    case "harvest": {
      const vault = requireVault("live");
      return operatorTx("Harvest staking rewards", undefined, async () => {
        const before = (await readVault(provider, await scriptsOf(vault), networkId))!.state;
        const { built, rewards } = await harvestVault({
          ...asTest,
          scripts: await scriptsOf(vault),
          params: vault.config.params,
          ...timing(vault),
          juniorBonusBps: vault.config.juniorBonusBps,
        });
        return {
          built,
          after: (entry) => {
            const booked = bookResult(before, rewards, vault.config.juniorBonusBps);
            entry.explain = {
              title: "Staking rewards booked",
              lines: [`The reserve's stake earned ${adaText(rewards)}.`, ...booked.lines],
              table: trancheTable(before, booked.senior, booked.junior),
            };
          },
        };
      });
    }
    case "yield":
    case "crash": {
      const pct = Number(body.pct ?? (action === "yield" ? 5 : 30));
      if (!(pct > 0 && pct < 100)) throw new HttpError(400, "Pick a percentage between 0 and 100.");
      const bp = BigInt(Math.round(pct * 100));
      return operatorTx(
        action === "yield" ? "Strategy earns yield" : "Strategy crashes",
        `${action === "yield" ? "+" : "−"}${pct}% on the pool`,
        async () => {
          const { state, utxo } = await readPool(provider, fake);
          const liquid = lovelaceIn(utxo) - state.minUtxo;
          const delta = (state.claim * bp) / 10_000n;
          // A gain is paid in (we top the pool up); a loss lowers what the pool owes.
          const claim = action === "yield" ? state.claim + delta : state.claim - delta;
          const newLiquid = action === "yield" ? liquid + delta : liquid < claim ? liquid : claim;
          const built = await adjustPool({ ...asTest, fake, adminKeyHash: testKeyHash, claim, liquid: newLiquid });
          const live = await liveState();
          const position = live?.state.deployed[0]?.[1];
          const explain = (): Explanation => {
            const head = `The pool's assets ${action === "yield" ? "grew" : "fell"} ${pct}%: it now owes its depositors ${adaText(claim)} instead of ${adaText(state.claim)}.`;
            if (live === null || position === undefined)
              return { title: action === "yield" ? "Strategy earned yield" : "Strategy crashed", lines: [head, "The vault has nothing deployed in this pool, so its tranches are not affected."] };
            const markBefore = valueOf(state, position.receipts);
            const markAfter = valueOf({ ...state, claim }, position.receipts);
            const result = markAfter - position.principal;
            const booked = bookResult(live.state, result, live.vault.config.juniorBonusBps);
            return {
              title: action === "yield" ? "Strategy earned yield (not booked yet)" : "Strategy crashed (not booked yet)",
              lines: [
                head,
                `The vault's position (${adaText(position.principal)} put in) is now worth ${adaText(markAfter)}, ${markAfter >= markBefore ? "up" : "down"} ${adaText(markAfter >= markBefore ? markAfter - markBefore : markBefore - markAfter)}.`,
                "Nothing moves between tranches yet: the vault books a strategy's result when it recalls the money (realised accounting).",
                `If it were recalled now, the ${result >= 0n ? "gain" : "loss"} against principal would be booked like this:`,
                ...booked.lines,
              ],
              table: trancheTable(live.state, booked.senior, booked.junior),
            };
          };
          return { built, after: (entry) => (entry.explain = explain()) };
        },
      );
    }
    default:
      throw new HttpError(404, `Unknown action "${action}".`);
  }
}

// ## HTTP

async function readBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  const text = Buffer.concat(chunks).toString("utf8");
  if (text === "") return {};
  try {
    return JSON.parse(text) as Record<string, unknown>;
  } catch {
    throw new HttpError(400, "The request body is not JSON.");
  }
}

function send(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(toWire(body));
}

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
};

function serveStatic(res: ServerResponse, urlPath: string) {
  const page = urlPath === "/" ? "/index.html" : urlPath === "/builder" || urlPath === "/builder/" ? "/builder.html" : urlPath;
  const rel = normalize(page).replace(/^(\.\.[/\\])+/, "");
  const file = join(WEB_ROOT, rel);
  if (!file.startsWith(WEB_ROOT) || !existsSync(file)) {
    res.writeHead(404).end("Not found");
    return;
  }
  res.writeHead(200, { "content-type": MIME[extname(file)] ?? "application/octet-stream", "cache-control": "no-store" });
  let body = readFileSync(file);
  if (demoWallet && rel.endsWith(".html"))
    body = Buffer.from(body.toString().replace('<script type="module"', '<script src="demo-wallet.js"></script>\n<script type="module"'));
  res.end(body);
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", "http://localhost");
  try {
    if (!url.pathname.startsWith("/api/")) {
      serveStatic(res, url.pathname);
      return;
    }
    const route = `${req.method} ${url.pathname}`;
    if (route === "GET /api/status") {
      const wallet = url.searchParams.get("wallet");
      return send(res, 200, await status(wallet ? toBech32(wallet) : undefined));
    }
    if (route === "GET /api/demo-wallet") return send(res, 200, await demoWalletState());
    if (req.method !== "POST") throw new HttpError(405, "Use POST.");
    const body = await readBody(req);
    if (route === "POST /api/demo-wallet/sign") return send(res, 200, await demoWalletSign(body.tx));
    if (route === "POST /api/vault/setup") return send(res, 200, await setupVault(body));
    if (route === "POST /api/vault/resume") {
      const vault = requireVault("failed");
      void publishAndRegister(vault);
      return send(res, 200, { phase: "publishing" });
    }
    if (route === "POST /api/vault/reset") {
      if (testSigner.busy !== null) throw new HttpError(409, `Wait for "${testSigner.busy}" to finish.`);
      store.vault = undefined;
      store.logSince = Date.now();
      scriptsCache = null;
      persist();
      return send(res, 200, { ok: true });
    }
    if (route === "POST /api/clients") return send(res, 200, addClient(body));
    const clientRoute = url.pathname.match(/^\/api\/clients\/(\d+)\/(seed|trade)$/);
    if (clientRoute !== null) {
      if (clientRoute[2] === "seed") {
        const client = clientById(clientRoute[1]);
        return send(res, 200, { txHash: (await sendTestAda(client.address, client.name)).txHash });
      }
      return send(res, 200, { txHash: (await clientTrade(clientRoute[1], body as TradeBody)).txHash });
    }
    if (route === "POST /api/wallet/build") {
      try {
        return send(res, 200, await buildForWallet(body as TradeBody & { wallet?: WalletSnapshot }));
      } catch (error) {
        const waiting = confirming();
        if (waiting === undefined || error instanceof HttpError) throw error;
        throw new HttpError(409, `"${waiting.action}" is still confirming and holds some of this wallet's coins, so there isn't enough free to build this. Try again once it shows as done. (${errorText(error)})`);
      }
    }
    if (route === "POST /api/wallet/submit") return send(res, 200, await submitForWallet(body));
    const operator = url.pathname.match(/^\/api\/operator\/([a-z-]+)$/);
    if (operator !== null) {
      const { txHash } = await operatorAction(operator[1]!, body as OperatorBody);
      return send(res, 200, { txHash });
    }
    throw new HttpError(404, "Unknown API route.");
  } catch (error) {
    if (error instanceof HttpError) return send(res, error.status, { error: error.message });
    console.error(inspect(error, { depth: 8 }));
    return send(res, 500, { error: errorText(error) });
  }
});

// A setup cut short by a restart picks up where it stopped.
if (store.vault?.phase === "publishing" || store.vault?.phase === "ready") void publishAndRegister(store.vault);

server.listen(PORT, "127.0.0.1", () => {
  console.log(`weir demo on http://localhost:${PORT}  (network ${env.network})`);
  console.log(`  test wallet (sponsor, admin, operator): ${testAddress}`);
});
