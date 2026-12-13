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
import { chainTime } from "../settings.js";
import {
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
  type Client,
  type ClientMove,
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
// Roles, as in the architecture: the connected browser wallet is the
// sponsor. It creates the vault, places deposit orders and withdrawal
// requests for its clients. This server builds those transactions and
// the browser wallet only signs them, so the Demeter key never reaches
// the browser. Our team wallet (MNEMONIC) is the vault's operator and
// keeper: it fills orders, deploys to the strategy, recalls, settles,
// and administers the test-only fake lending pool ("earn yield",
// "crash"). Everything is a real preview transaction.

const ADA = 1_000_000n;
const PORT = Number(process.env.DEMO_PORT ?? 8787);
const STORE_PATH = resolve("demo.json");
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
  console.error(`Missing configuration: ${envResult.missing.join(", ")}. See .env.example.`);
  process.exit(1);
}
const env = envResult.env;
const { wallet: team, provider } = await createWalletFromEnv(env);
const network = await resolveNetwork(env, provider);
const networkId = env.networkId;
const teamAddress = await team.getChangeAddress();
const teamKeyHash = deserializeAddress(teamAddress).pubKeyHash;
const fake = fakeLending(blueprint, teamKeyHash, networkId);
const adapter = fakeAdapter(provider, fake);

const store: DemoStore = loadStore(STORE_PATH);
if (store.vault !== undefined) store.vault.clients ??= [];
// Stores from before the bank → sponsor rename.
for (const e of store.log) if ((e.actor as string) === "bank") e.actor = "sponsor";
// Stores from before logSince: start the log at the current fund's first publish step.
if (store.logSince === undefined && store.vault !== undefined) {
  store.logSince = store.log.find((e) => e.action === "Publish contracts" && e.detail?.startsWith("1/"))?.at;
}
const persist = () => saveStore(STORE_PATH, store);

const base = { provider, network };

/**
 * Our wallet as the builders see it, minus every UTxO our own submitted
 * transactions spent: the indexer can list a spent UTxO for a while, and a
 * build that selects it is refused.
 */
const spentByUs = new Set<string>();
const teamWallet = {
  getChangeAddress: () => team.getChangeAddress(),
  getNetworkId: async () => networkId,
  getUtxos: async () =>
    (await team.getUtxos()).filter((u) => !spentByUs.has(`${u.input.txHash}#${u.input.outputIndex}`)),
  signTx: (tx: string, partialSign?: boolean, returnFullTx?: boolean) => team.signTx(tx, partialSign, returnFullTx),
};
const noteSpent = (built: BuiltTx) => {
  for (const u of built.inputs) spentByUs.add(`${u.txHash}#${u.outputIndex}`);
};
const asTeam = { ...base, wallet: teamWallet };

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

// ## Operator transactions, one at a time
//
// Each waits for the previous one to be confirmed, so no build selects a
// UTxO another one just spent. The HTTP call returns once submitted.

let chain: Promise<unknown> = Promise.resolve();
let busy: string | null = null;

function serial<T>(label: string, fn: () => Promise<T>): Promise<T> {
  const run = chain.then(async () => {
    busy = label;
    try {
      return await fn();
    } finally {
      busy = null;
    }
  });
  chain = run.catch(() => undefined);
  return run;
}

type OperatorBuild = {
  built: BuiltTx;
  /** Runs once submitted: book client moves, attach an explanation. */
  after?: (entry: LogEntry) => void;
  /** Runs once confirmed. */
  onConfirmed?: () => Promise<void>;
};

/**
 * Build, sign and submit with the team wallet. Resolves when first submitted.
 * A transaction whose validity window closed before a block took it (preview
 * can go two minutes without a block) is rebuilt and resubmitted, up to
 * twice: once its window has passed it can never land, so this is safe.
 */
function operatorTx(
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
    void serial(action, async () => {
      for (let attempt = 1; attempt <= 3; attempt++) {
        const entry = addLog("operator", action, attempt === 1 ? detail : `${detail ?? ""} (retry ${attempt - 1})`.trim());
        let hash: string;
        let hooks: Omit<OperatorBuild, "built">;
        try {
          const { built, ...rest } = await build();
          hooks = rest;
          await built.sign();
          await built.submit();
          noteSpent(built);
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
        await confirm(entry, hash, teamAddress);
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
        entry.error = "Expired before a block took it (preview had a long gap between blocks). Rebuilding.";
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

function requireVault(phase?: DemoVault["phase"]): DemoVault {
  const vault = store.vault;
  if (vault === undefined) throw new HttpError(409, "No vault yet. Create one first.");
  if (phase !== undefined && vault.phase !== phase)
    throw new HttpError(409, `The vault is ${vault.phase}, not ${phase}.`);
  return vault;
}

// ## The sponsor's wallet, as the browser sends it

type WalletSnapshot = { address: string; utxos: string[] };

function toBech32(address: string): string {
  if (address.startsWith("addr")) return address;
  return Address.fromBytes(HexBlob(address)).toBech32();
}

function sponsorWallet(snapshot: WalletSnapshot | undefined) {
  if (snapshot === undefined || typeof snapshot.address !== "string" || !Array.isArray(snapshot.utxos))
    throw new HttpError(400, "Connect the sponsor wallet first.");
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
 * The sponsor wallet minus coins the chain shows as spent. A browser wallet
 * can lag the chain and keep listing coins an earlier transaction used;
 * a build that selects them is refused ("All inputs are spent"). A coin
 * whose transaction the indexer doesn't know yet is kept: it is too new.
 */
// Coins our own submitted sponsor transactions spend. Until those confirm (and
// a while after, while wallet and indexer catch up) the browser wallet still
// lists them, and a second transaction built on them is refused.
const sponsorInFlight = new Map<string, { action: string; refs: Set<string>; settledAt?: number }>();
const IN_FLIGHT_GRACE_MS = 180_000;

function inFlightRefs(): Set<string> {
  const refs = new Set<string>();
  for (const [hash, f] of sponsorInFlight) {
    if (f.settledAt !== undefined && Date.now() - f.settledAt > IN_FLIGHT_GRACE_MS) sponsorInFlight.delete(hash);
    else for (const r of f.refs) refs.add(r);
  }
  return refs;
}

/** The sponsor transaction still waiting for the chain, if any. */
const confirming = () => [...sponsorInFlight.values()].find((f) => f.settledAt === undefined);

async function liveSponsorWallet(snapshot: WalletSnapshot | undefined) {
  const raw = sponsorWallet(snapshot);
  const busyRefs = inFlightRefs();
  const sponsor = { ...raw, utxos: raw.utxos.filter((u) => !busyRefs.has(`${u.input.txHash}#${u.input.outputIndex}`)) };
  const addresses = [...new Set(sponsor.utxos.map((u) => u.output.address))];
  const onChain = new Set(
    (await Promise.all(addresses.map((a) => provider.fetchAddressUTxOs(a))))
      .flat()
      .map((u) => `${u.input.txHash}#${u.input.outputIndex}`),
  );
  const live: UTxO[] = [];
  for (const u of sponsor.utxos) {
    if (onChain.has(`${u.input.txHash}#${u.input.outputIndex}`)) live.push(u);
    else if ((await provider.fetchUTxOs(u.input.txHash).catch(() => [])).length === 0) live.push(u);
  }
  const waiting = confirming();
  if (live.length === 0 && waiting !== undefined)
    throw new HttpError(409, `"${waiting.action}" is still confirming and is using this wallet's coins. Try again once it shows as done.`);
  if (live.length === 0 && raw.utxos.length > 0)
    throw new HttpError(409, "Your wallet hasn't caught up with the chain yet: every coin it lists is already spent. Wait a minute (or reopen the wallet) and try again.");
  return { ...sponsor, utxos: live, wallet: { ...sponsor.wallet, getUtxos: async () => live } };
}

const lovelaceIn = (u: UTxO) =>
  BigInt(u.output.amount.find((a) => a.unit === "lovelace")?.quantity ?? "0");

// ## Pending sponsor transactions: built here, signed in the browser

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

// ## Demo sponsor wallet (DEMO_WALLET=1, for recordings)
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

function moveFor(vault: DemoVault, txHash: string) {
  return vault.moves.find((m) => m.txHash === txHash);
}

function requestMoveFor(vault: DemoVault, e: QueueEntry) {
  return vault.moves.find(
    (m) =>
      m.kind === "request" &&
      m.status === "placed" &&
      m.amount === e.shares &&
      m.tranche === e.tranche &&
      m.insertedAt === e.insertedAt,
  );
}

type Book = Pick<VaultState, "seniorShares" | "seniorValue" | "juniorShares" | "juniorValue">;

/**
 * Mark paid requests, with what each got: `amounts` when the builder says,
 * else the entry's shares at the price of `book`, the book it was paid on.
 */
function markPaid(vault: DemoVault, paid: QueueEntry[], book: Book, amounts?: bigint[]) {
  paid.forEach((e, i) => {
    const move = requestMoveFor(vault, e);
    if (move === undefined) return;
    move.status = "paid";
    const [shares, value] =
      e.tranche === "senior" ? [book.seniorShares, book.seniorValue] : [book.juniorShares, book.juniorValue];
    move.payout = amounts?.[i] ?? (shares === 0n ? 0n : (e.shares * value) / shares);
  });
}

// ## Explanations: what a result does to each tranche (spec *Yield split*, *Recall*)

const adaText = (lovelace: bigint) =>
  `${(Number(lovelace) / 1e6).toLocaleString("en-US", { maximumFractionDigits: 2 })} ADA`;
const priceOf = (value: bigint, shares: bigint) => (shares === 0n ? 1 : Number(value) / Number(shares));
const pctText = (part: bigint, whole: bigint) =>
  whole === 0n ? "0%" : `${((Number(part) / Number(whole)) * 100).toFixed(1)}%`;

/** How the vault books `result` (a gain, or a loss when negative) on book `s`. */
function bookResult(s: VaultState, result: bigint, bonusBps: bigint) {
  if (result >= 0n) {
    const weigh = (shares: bigint, value: bigint) => (shares === 0n ? 0n : value);
    let wS = weigh(s.seniorShares, s.seniorValue);
    let wJ = weigh(s.juniorShares, s.juniorValue);
    if (wS + wJ === 0n) [wS, wJ] = [s.seniorShares, s.juniorShares];
    const proRata = wS + wJ === 0n ? 0n : (result * wS) / (wS + wJ);
    const senior = yieldSeniorShare(s, result, bonusBps);
    const junior = result - senior;
    const lines = [
      `A gain of ${adaText(result)} is split by the vault's yield script.`,
      `Pro-rata by tranche value, seniors hold ${pctText(wS, wS + wJ)} of the book, so their share would be ${adaText(proRata)}.`,
      `Juniors take the first loss, so ${Number(bonusBps) / 100}% of the seniors' share (${adaText(proRata - senior)}) moves to them as a bonus.`,
      `Result: seniors +${adaText(senior)}, juniors +${adaText(junior)}.`,
    ];
    return { senior, junior, lines };
  }
  const loss = -result;
  const junior = loss < s.juniorValue ? loss : s.juniorValue;
  const senior = loss - junior;
  const lines = [
    `A loss of ${adaText(loss)}.`,
    senior === 0n
      ? `Juniors absorb losses first: they lose ${adaText(junior)} of their ${adaText(s.juniorValue)} buffer, and seniors are untouched.`
      : `Juniors absorb losses first: their whole ${adaText(junior)} buffer is wiped out.`,
    ...(senior === 0n ? [] : [`Only then do seniors lose the remaining ${adaText(senior)}.`]),
  ];
  return { senior: -senior, junior: -junior, lines };
}

function trancheTable(s: VaultState, dSenior: bigint, dJunior: bigint): Explanation["table"] {
  return [
    {
      tranche: "senior",
      before: s.seniorValue,
      after: s.seniorValue + dSenior,
      priceBefore: priceOf(s.seniorValue, s.seniorShares),
      priceAfter: priceOf(s.seniorValue + dSenior, s.seniorShares),
    },
    {
      tranche: "junior",
      before: s.juniorValue,
      after: s.juniorValue + dJunior,
      priceBefore: priceOf(s.juniorValue, s.juniorShares),
      priceAfter: priceOf(s.juniorValue + dJunior, s.juniorShares),
    },
  ];
}

async function liveState(): Promise<{ vault: DemoVault; state: VaultState } | null> {
  const vault = store.vault;
  if (vault === undefined || vault.phase !== "live") return null;
  const read = await readVault(provider, await scriptsOf(vault), networkId);
  return read === undefined ? null : { vault, state: read.state };
}

async function vaultStatus(vault: DemoVault) {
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
    },
    clients: vault.clients,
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
    client: moveFor(vault, o.utxo.input.txHash)?.client,
  }));
  const queue: Record<Tranche, unknown[]> = { senior: [], junior: [] };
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
      client: requestMoveFor(vault, n.entry)?.client,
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
  const clients = vault.clients.map((c) => {
    const mine = vault.moves.filter((m) => m.client === c.name);
    const sum = (f: (m: ClientMove) => bigint) => mine.reduce((t, m) => t + f(m), 0n);
    const invested = sum((m) => (m.kind === "order" && m.status === "filled" ? m.amount : 0n));
    const pendingIn = sum((m) => (m.kind === "order" && m.status === "placed" ? m.amount : 0n));
    const bought = sum((m) => (m.kind === "order" && m.status === "filled" ? (m.shares ?? 0n) : 0n));
    const queued = sum((m) => (m.kind === "request" && m.status === "placed" ? m.amount : 0n));
    const redeemed = sum((m) => (m.kind === "request" && m.status === "paid" ? m.amount : 0n));
    const paidOut = sum((m) => (m.kind === "request" && m.status === "paid" ? (m.payout ?? 0n) : 0n));
    const units = bought - queued - redeemed;
    const p = price[c.tranche];
    const value = BigInt(Math.floor(Number(units) * p));
    const queuedValue = BigInt(Math.floor(Number(queued) * p));
    return {
      ...c,
      invested,
      pendingIn,
      units,
      queued,
      value,
      paidOut,
      yield: value + queuedValue + paidOut - invested,
    };
  });
  return {
    ...summary,
    contracts,
    clients,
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

async function status() {
  const [teamAda, pool, now] = await Promise.all([
    walletAda(teamAddress),
    poolStatus(),
    chainTime(provider),
  ]);
  let vault: unknown = null;
  let vaultError: string | undefined;
  if (store.vault !== undefined) {
    try {
      vault = await vaultStatus(store.vault);
    } catch (error) {
      vaultError = errorText(error);
      vault = { phase: store.vault.phase, moves: store.vault.moves };
    }
  }
  return {
    network: env.network,
    chainTime: now,
    team: { address: teamAddress, lovelace: teamAda },
    busy,
    pool,
    vault,
    vaultError,
    log: store.log.filter((e) => e.at >= (store.logSince ?? 0)).slice(0, 60),
  };
}

/** The sponsor wallet as the dashboard shows it: address, ADA and vault units. */
async function walletInfo(snapshot: WalletSnapshot | undefined) {
  // For the header only: never fail, fall back to what the wallet says.
  const sponsor = await liveSponsorWallet(snapshot).catch(() => sponsorWallet(snapshot));
  const total = (unit: string) =>
    sponsor.utxos.reduce((t, u) => t + BigInt(u.output.amount.find((a) => a.unit === unit)?.quantity ?? "0"), 0n);
  let units: Record<Tranche, bigint> | null = null;
  if (store.vault !== undefined && store.vault.phase !== "publishing" && store.vault.phase !== "failed") {
    const { vaultHash } = await scriptsOf(store.vault);
    units = {
      senior: total(vaultHash + Buffer.from("senior").toString("hex")),
      junior: total(vaultHash + Buffer.from("junior").toString("hex")),
    };
  }
  return { address: sponsor.address, lovelace: total("lovelace"), units, isSponsor: store.vault?.sponsor === sponsor.address };
}

// ## Vault setup: our key publishes and registers, the sponsor signs Create

async function pickStakePool(): Promise<string> {
  const configured = (process.env.DEMO_STAKE_POOL ?? "").trim();
  if (configured) return configured.startsWith("pool") ? deserializePoolId(configured) : configured;
  const pools = (await (provider as { get(url: string): Promise<unknown> }).get("pools?count=5")) as string[];
  if (!Array.isArray(pools) || pools.length === 0) throw new Error("No stake pool found; set DEMO_STAKE_POOL.");
  return deserializePoolId(pools[0]!);
}

type SetupForm = {
  sponsorLockAda?: number;
  minJuniorBps?: number;
  juniorBonusBps?: number;
  minReserveBps?: number;
  juniorNoticeMin?: number;
};

const bps = (v: unknown, fallback: number) => {
  const n = Number(v ?? fallback);
  if (!Number.isInteger(n) || n < 0 || n > 10_000) throw new HttpError(400, "Ratios are 0–10,000 bps.");
  return BigInt(n);
};

async function setupVault(body: { wallet?: WalletSnapshot; form?: SetupForm }) {
  if (store.vault !== undefined && store.vault.phase !== "failed")
    throw new HttpError(409, "A vault already exists. Reset the demo to create another.");
  const sponsor = await liveSponsorWallet(body.wallet);
  const form = body.form ?? {};
  const sponsorLock = BigInt(Math.round(Number(form.sponsorLockAda ?? 100))) * ADA;
  if (sponsorLock < 0n) throw new HttpError(400, "The sponsor lock can't be negative.");
  const pool = await poolStatus();
  if (!pool.launched) throw new HttpError(409, "Launch the strategy pool first.");

  // The seed is the sponsor's largest UTxO; the sponsor must not spend it before Create.
  const seed = [...sponsor.utxos].sort((a, b) => (lovelaceIn(b) > lovelaceIn(a) ? 1 : -1))[0];
  if (seed === undefined || lovelaceIn(seed) < sponsorLock + 20n * ADA)
    throw new HttpError(400, "The sponsor wallet needs a UTxO of at least the sponsor lock + 20 ADA.");

  const juniorBonusBps = bps(form.juniorBonusBps, 2_000);
  const config: VaultConfig = {
    seed: { txHash: seed.input.txHash, outputIndex: seed.input.outputIndex },
    params: {
      asset: LOVELACE,
      minJuniorBps: bps(form.minJuniorBps, 2_000),
      minReserveBps: bps(form.minReserveBps, 1_000),
      yieldScript: yieldScriptHash(blueprint, juniorBonusBps),
      adapters: [{ adapterHash: fake.adapterHash, receipt: fake.receipt, cap: 1_000_000n * ADA }],
      settings: null,
      maturity: BigInt(Date.now() + 14 * 86_400_000),
      juniorNotice: BigInt(Math.round(Number(form.juniorNoticeMin ?? 2) * 60_000)),
      maxValidityWidth: BigInt(MAX_WINDOW_MS),
      admitDelay: 30_000n,
      operator: { kind: "key", hash: teamKeyHash },
      fillBatch: 3n,
      maxDeployedEntries: 1n,
    },
    stakePool: await pickStakePool(),
    juniorBonusBps,
  };
  const vault: DemoVault = {
    config,
    sponsor: sponsor.address,
    sponsorLock,
    refs: {},
    phase: "publishing",
    clients: [
      { name: "Ana Pereira", tranche: "senior" },
      { name: "Bruno Costa", tranche: "senior" },
      { name: "Carla Méndez", tranche: "junior" },
      { name: "Diego Ramos", tranche: "junior" },
    ],
    moves: [],
  };
  store.vault = vault;
  scriptsCache = null;
  persist();

  void publishAndRegister(vault);
  return { phase: vault.phase };
}

/**
 * Publish the vault's scripts and register its credentials with our key.
 * Resumable: batches already published are skipped.
 */
async function publishAndRegister(vault: DemoVault): Promise<void> {
  vault.phase = "publishing";
  persist();
  const scripts = vaultScripts(blueprint, vault.config, networkId);
  try {
    let n = 0;
    for (const names of PUBLISH_BATCHES) {
      n++;
      if (names.every((name) => vault.refs[name] !== undefined)) continue;
      const { confirmed } = await operatorTx(
        "Publish contracts",
        `${n}/${PUBLISH_BATCHES.length}: ${names.join(", ")}`,
        async () => ({ built: await publishScripts(asTeam, scripts, names) }),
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
    await serial("Register contracts", async () => {
      const entry = addLog("operator", "Register contracts", "withdraw-0 credentials of the vault, yield and adapter");
      try {
        await registerVaultSkipping(asTeam, await scriptsOf(vault), [fake.adapterHash]);
        entry.status = "confirmed";
        persist();
      } catch (error) {
        fail(entry, error);
        throw error;
      }
    });
    vault.phase = "ready";
    persist();
  } catch (error) {
    const entry = addLog("operator", "Fund setup stopped", "retry to resume from the last published step");
    fail(entry, error);
    vault.phase = "failed";
    persist();
  }
}

// ## Sponsor transactions

type SponsorBody = {
  wallet?: WalletSnapshot;
  kind?: string;
  tranche?: Tranche;
  amountAda?: number;
  shares?: string;
  client?: string;
  order?: { txHash: string; outputIndex: number };
};

const trancheOf = (t: unknown): Tranche => {
  if (t !== "senior" && t !== "junior") throw new HttpError(400, "Pick a tranche.");
  return t;
};

/** The client an order or request is for, and their tranche slot. */
function clientOf(vault: DemoVault, body: SponsorBody): { client: string; tranche: Tranche } {
  const found = vault.clients.find((c) => c.name === body.client);
  if (found !== undefined) return { client: found.name, tranche: found.tranche };
  return { client: (body.client ?? "").trim() || "Sponsor", tranche: trancheOf(body.tranche) };
}

function addClient(body: { name?: unknown; tranche?: unknown }): Client {
  const vault = requireVault();
  const name = String(body.name ?? "").trim().slice(0, 40);
  if (name === "") throw new HttpError(400, "Enter the client's name.");
  if (vault.clients.some((c) => c.name.toLowerCase() === name.toLowerCase()))
    throw new HttpError(409, `${name} is already a client.`);
  const client: Client = { name, tranche: trancheOf(body.tranche) };
  vault.clients.push(client);
  persist();
  return client;
}

async function buildForSponsor(body: SponsorBody) {
  const sponsor = await liveSponsorWallet(body.wallet);
  const input = { ...base, wallet: sponsor.wallet };
  switch (body.kind) {
    case "create": {
      const vault = requireVault("ready");
      const scripts = await scriptsOf(vault);
      const built = await createVault({
        ...input,
        scripts,
        config: vault.config,
        sponsor: vault.sponsor,
        sponsorLock: vault.sponsorLock,
      });
      return offer({
        built,
        action: "Create vault",
        detail: `sponsor locks ${vault.sponsorLock / ADA} ADA as junior`,
        onSubmitted: (txHash) => {
          vault.phase = "live";
          vault.createTx = txHash;
        },
      });
    }
    case "order": {
      const vault = requireVault("live");
      const { client, tranche } = clientOf(vault, body);
      const amount = BigInt(Math.round(Number(body.amountAda ?? 0) * 1_000_000));
      if (amount <= 0n) throw new HttpError(400, "Enter an amount.");
      const { built } = await placeOrder({
        ...input,
        scripts: await scriptsOf(vault),
        params: vault.config.params,
          ...timing(vault),
        tranche,
        amount,
      });
      return offer({
        built,
        action: "Subscribe",
        detail: `${client}: ${Number(amount) / 1e6} ADA into ${tranche}`,
        onSubmitted: (txHash) =>
          vault.moves.push({ client, tranche, kind: "order", amount, txHash, status: "placed" }),
      });
    }
    case "request": {
      const vault = requireVault("live");
      const { client, tranche } = clientOf(vault, body);
      const shares = BigInt(body.shares ?? "0");
      if (shares <= 0n) throw new HttpError(400, "Enter a number of units.");
      // Any UTxO without shares serves as the seed of the node's key.
      const seed = sponsor.utxos.find((u) => u.output.amount.length === 1 && lovelaceIn(u) >= 3n * ADA);
      if (seed === undefined) throw new HttpError(400, "The sponsor wallet needs a plain ADA UTxO of at least 3 ADA.");
      const { built, entry } = await requestWithdrawal({
        ...input,
        scripts: await scriptsOf(vault),
        params: vault.config.params,
          ...timing(vault),
        tranche,
        shares,
        owner: sponsor.address,
        seed,
        ...timing(vault, REQUEST_WINDOW_MS),
      });
      return offer({
        built,
        action: "Redeem",
        detail: `${client}: ${(Number(shares) / 1e6).toLocaleString("en-US")} ${tranche} units`,
        onSubmitted: (txHash) =>
          vault.moves.push({
            client,
            tranche,
            kind: "request",
            amount: shares,
            txHash,
            status: "placed",
            insertedAt: entry.insertedAt,
          }),
      });
    }
    case "cancel": {
      const vault = requireVault("live");
      const scripts = await scriptsOf(vault);
      const items = await readOrders(provider, scripts, vault.config.params, networkId);
      const item = items.find(
        (i) => i.utxo.input.txHash === body.order?.txHash && i.utxo.input.outputIndex === body.order?.outputIndex,
      );
      if (item === undefined) throw new HttpError(404, "Order not found (already filled?).");
      const built = await cancelOrder({ ...input, scripts, item, ...timing(vault) });
      return offer({
        built,
        action: "Cancel order",
        detail: `${Number(item.amount) / 1e6} ADA ${item.order.tranche}`,
        onSubmitted: () => {
          const move = moveFor(vault, item.utxo.input.txHash);
          if (move !== undefined) move.status = "cancelled";
        },
      });
    }
    default:
      throw new HttpError(400, `Unknown transaction "${body.kind}".`);
  }
}

async function submitForSponsor(body: { txHash?: string; witness?: string }) {
  const p = body.txHash === undefined ? undefined : pending.get(body.txHash);
  if (p === undefined) throw new HttpError(404, "That transaction expired. Build it again.");
  if (typeof body.witness !== "string") throw new HttpError(400, "Missing the wallet's signature.");
  const entry = addLog("sponsor", p.action, p.detail);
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
  sponsorInFlight.set(p.built.txHash, flight);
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
        built: await launchPool({ ...asTeam, fake, adminKeyHash: teamKeyHash }),
      }));
    }
    case "faucet": {
      const address = toBech32(String(body.address ?? ""));
      const lovelace = BigInt(Math.round(Number(body.amountAda ?? 1000))) * ADA;
      const available = await walletAda(teamAddress);
      // Keep a little back for our own fees: fills, deploys and recalls.
      if (available < lovelace + 50n * ADA)
        throw new HttpError(
          409,
          `Our operator wallet has only ${adaText(available)}, not enough to send ${adaText(lovelace)}. ` +
            `Refill it from the preview faucet: ${teamAddress}`,
        );
      return operatorTx("Send test ADA", `${(lovelace / ADA).toLocaleString("en-US")} ADA to the sponsor wallet`, async () => {
        const builder = new TxBuilder({ network, provider });
        return { built: await builder.build([output({ address, value: { lovelace } })], { payer: teamWallet }) };
      });
    }
    case "fill": {
      const vault = requireVault("live");
      return operatorTx("Fill orders", "mint units at today's price, then pay the queue", async () => {
        const scripts = await scriptsOf(vault);
        const orders = (await readOrders(provider, scripts, vault.config.params, networkId)).filter(
          (o) => o.order.expiresAt > BigInt(Date.now() + MAX_WINDOW_MS),
        );
        const before = (await readVault(provider, scripts, networkId))!.state;
        const { built, filled, paid } = await fillOrders({
          ...asTeam,
          scripts,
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
              const move = moveFor(vault, o.utxo.input.txHash);
              if (move !== undefined) {
                move.status = "filled";
                move.shares = f.shares;
              }
              const who = move?.client ?? "An order";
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
            built: (await admitNodes({ ...asTeam, scripts, tranche })).built,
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
          ...asTeam,
          scripts: await scriptsOf(vault),
          params: vault.config.params,
          ...timing(vault),
        });
        return {
          built,
          after: (entry) => {
            const names = paid.map((e) => requestMoveFor(vault, e)?.client);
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
            ...asTeam,
            scripts: await scriptsOf(vault),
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
          ...asTeam,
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
          ...asTeam,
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
          const built = await adjustPool({ ...asTeam, fake, adminKeyHash: teamKeyHash, claim, liquid: newLiquid });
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

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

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
  const rel = normalize(urlPath === "/" ? "/index.html" : urlPath).replace(/^(\.\.[/\\])+/, "");
  const file = join(WEB_ROOT, rel);
  if (!file.startsWith(WEB_ROOT) || !existsSync(file)) {
    res.writeHead(404).end("Not found");
    return;
  }
  res.writeHead(200, { "content-type": MIME[extname(file)] ?? "application/octet-stream", "cache-control": "no-store" });
  let body = readFileSync(file);
  if (demoWallet && rel.endsWith("index.html"))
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
    if (route === "GET /api/status") return send(res, 200, await status());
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
      if (busy !== null) throw new HttpError(409, `Wait for "${busy}" to finish.`);
      store.vault = undefined;
      store.logSince = Date.now();
      scriptsCache = null;
      persist();
      return send(res, 200, { ok: true });
    }
    if (route === "POST /api/wallet") return send(res, 200, await walletInfo(body.wallet as WalletSnapshot | undefined));
    if (route === "POST /api/clients") return send(res, 200, addClient(body));
    if (route === "POST /api/sponsor/build") {
      try {
        return send(res, 200, await buildForSponsor(body as SponsorBody));
      } catch (error) {
        const waiting = confirming();
        if (waiting === undefined || error instanceof HttpError) throw error;
        throw new HttpError(409, `"${waiting.action}" is still confirming and holds some of this wallet's coins, so there isn't enough free to build this. Try again once it shows as done. (${errorText(error)})`);
      }
    }
    if (route === "POST /api/sponsor/submit") return send(res, 200, await submitForSponsor(body));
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

server.listen(PORT, "127.0.0.1", () => {
  console.log(`weir demo on http://localhost:${PORT}  (network ${env.network})`);
  console.log(`  operator / keeper wallet: ${teamAddress}`);
});
