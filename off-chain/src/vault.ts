import { inspect } from "node:util";

import {
  applyParamsToScript,
  type BuiltTx,
  certificate,
  type Data,
  deserializeDatum,
  type IFetcher,
  mConStr0,
  mConStr1,
  mConStr2,
  mConStr,
  mConStr3,
  deserializeAddress,
  minCoin,
  mint,
  networkConfig,
  output,
  type PartEntry,
  type PlutusScript,
  referenceInput,
  resolveScriptHash,
  serializeAddressObj,
  serializePlutusScript,
  serializeRewardAddress,
  spend,
  stringToHex,
  toMeshUtxo,
  TxBuilder,
  type UTxO,
  validity,
  withdrawal,
} from "@meshsdk/core";
import { blake2b, HexBlob } from "@meshsdk/core-cst";
import {
  addressToData,
  authorizationParts,
  type Credential,
  credentialToData,
  type ScriptAuthorizer,
  outputRefToData,
  slotStart,
} from "@contracts-library/meshjs";

import {
  type Blueprint,
  findValidator,
  LANGUAGE_VERSION,
} from "./blueprint.js";
import {
  chainTime,
  decodeSettings,
  findSettingsUtxo,
  type SettingsInput,
  type SettingsRef,
} from "./settings.js";
import { type NodeProvider, waitForTx } from "./node.js";

// Off-chain side of the vault scripts (spec/vault.md, *Script wiring*,
// *Create*, *Fill*). Field order of every Data encoding must match
// on-chain `weir/types`.
//
// No Node-only dependencies: safe to import from a browser bundle.

export type OutRef = { txHash: string; outputIndex: number };

/** A policy id and hex asset name. Lovelace is two empty strings. */
export type AssetId = { policyId: string; assetName: string };

export const LOVELACE: AssetId = { policyId: "", assetName: "" };

/** On-chain `VaultParams`. Times are POSIX ms. */
export type VaultParams = {
  asset: AssetId;
  minJuniorBps: bigint;
  minReserveBps: bigint;
  /** Hash of the yield script; see `yieldScriptHash`. */
  yieldScript: string;
  /** The only adapters the vault may ever use. Settings can only narrow. */
  adapters: AdapterEntry[];
  /** The Settings NFT, or null for a vault with no admin. */
  settings: AssetId | null;
  maturity: bigint;
  juniorNotice: bigint;
  /** Minimum age (ms) of a node before Settle may pay it. */
  admitDelay: bigint;
  maxValidityWidth: bigint;
  /** Who may fill deposit orders; Settings' operator replaces it. */
  operator: Credential;
  /** Queue entries a Fill or Recall must pay, when that many are payable. */
  fillBatch: bigint;
  /** Most positions `deployed` may hold. */
  maxDeployedEntries: bigint;
};

/** One lending adapter a vault may use. Mirrors on-chain `AdapterEntry`. */
export type AdapterEntry = {
  /** The adapter's withdraw-0 script hash (hex). */
  adapterHash: string;
  /** The protocol's receipt token; positions are held as these. */
  receipt: AssetId;
  /** Most principal the vault may hold at this adapter. */
  cap: bigint;
};

/** Everything that fixes a vault's script hashes. */
export type VaultConfig = {
  /** One-shot seed of the state NFT; spent by Create. */
  seed: OutRef;
  params: VaultParams;
  /** Initial pool for the reserve's stake (hex pool id). */
  stakePool: string;
  /** Share of senior yield moved to junior (a yield-script parameter). */
  juniorBonusBps: bigint;
};

/** On-chain `QueueEntry`: what a node pays out. */
export type QueueEntry = {
  /** Bech32 payout address. */
  owner: string;
  tranche: Tranche;
  shares: bigint;
  insertedAt: bigint;
  minUtxo: bigint;
};

/**
 * A node's position `(at, key)`, and as a link the position of the next
 * node. `at` is in [2^32, 2^64) and `key` is 28 bytes, so every link has
 * the same encoded size (on-chain `QueueLink`).
 */
export type QueueLink = { at: bigint; key: string };

/** The tail's link (on-chain `queue_end`). Sorts after every position. */
export const QUEUE_END: QueueLink = {
  at: 2n ** 64n - 1n,
  key: "ff".repeat(28),
};

/** The link of a node not yet admitted (on-chain `queue_unlinked`). */
export const QUEUE_UNLINKED: QueueLink = {
  at: 2n ** 32n,
  key: "00".repeat(28),
};

export const sameLink = (a: QueueLink, b: QueueLink): boolean =>
  a.at === b.at && a.key === b.key;

/** `a < b` by `(at, key)`, like on-chain `sorts_before`. */
export const sortsBefore = (a: QueueLink, b: QueueLink): boolean =>
  a.at === b.at ? a.key < b.key : a.at < b.at;

/** The position of node `key` holding `entry`. */
export const positionOf = (key: string, entry: QueueEntry): QueueLink => ({
  at: entry.insertedAt,
  key,
});

/** On-chain `QueueElement`: a queue's root, or one of its nodes. */
export type QueueElement =
  | { kind: "root"; tranche: Tranche; minUtxo: bigint; next: QueueLink }
  | { kind: "node"; key: string; entry: QueueEntry; next: QueueLink };

/** A position at one adapter: principal at cost, receipts held. */
export type Position = { principal: bigint; receipts: bigint };

/** On-chain `VaultState`. */
export type VaultState = {
  seniorShares: bigint;
  juniorShares: bigint;
  seniorValue: bigint;
  juniorValue: bigint;
  /** Positions by adapter hash, in on-chain order. */
  deployed: [string, Position][];
  /** Bech32 address. */
  sponsor: string;
  sponsorLocked: bigint;
  minUtxo: bigint;
  /** Deposit paid to register `vault_stake`; refunded to the sponsor at Close. */
  stakeDeposit: bigint;
  woundDown: boolean;
};

export type Tranche = "senior" | "junior";

export const STATE_TOKEN = stringToHex("state");
/** Genesis marker: minted once by Create, never spent, read by Deposit (F4). */
export const GENESIS_TOKEN = stringToHex("genesis");
export const SHARE_TOKEN: Record<Tranche, string> = {
  senior: stringToHex("senior"),
  junior: stringToHex("junior"),
};

// ## Data encodings

const boolData = (value: boolean): Data =>
  value ? mConStr1([]) : mConStr0([]);
const assetData = (a: AssetId): Data => mConStr0([a.policyId, a.assetName]);
const optionData = <T>(value: T | null, wrap: (v: T) => Data): Data =>
  value === null ? mConStr1([]) : mConStr0([wrap(value)]);

export function vaultParamsData(p: VaultParams): Data {
  return mConStr0([
    assetData(p.asset),
    p.minJuniorBps,
    p.minReserveBps,
    p.yieldScript,
    p.adapters.map((a) =>
      mConStr0([a.adapterHash, assetData(a.receipt), a.cap]),
    ),
    optionData(p.settings, assetData),
    p.maturity,
    p.juniorNotice,
    p.admitDelay,
    p.maxValidityWidth,
    credentialToData(p.operator),
    p.fillBatch,
    p.maxDeployedEntries,
  ]);
}

export function vaultStateData(s: VaultState): Data {
  return mConStr0([
    s.seniorShares,
    s.juniorShares,
    s.seniorValue,
    s.juniorValue,
    new Map<Data, Data>(
      s.deployed.map(([hash, p]) => [hash, mConStr0([p.principal, p.receipts])]),
    ),
    addressToData(s.sponsor),
    s.sponsorLocked,
    s.minUtxo,
    s.stakeDeposit,
    boolData(s.woundDown),
  ]);
}

export function queueEntryData(e: QueueEntry): Data {
  return mConStr0([
    addressToData(e.owner),
    trancheData(e.tranche),
    e.shares,
    e.insertedAt,
    e.minUtxo,
  ]);
}

const linkData = (l: QueueLink): Data => mConStr0([l.at, l.key]);

export function queueElementData(e: QueueElement): Data {
  return e.kind === "root"
    ? mConStr0([trancheData(e.tranche), e.minUtxo, linkData(e.next)])
    : mConStr1([e.key, queueEntryData(e.entry), linkData(e.next)]);
}

/** Root token name: `root` and a tranche byte. */
export function queueRootName(tranche: Tranche): string {
  return stringToHex("root") + (tranche === "senior" ? "00" : "01");
}

/** Node token name: `node` and the 28-byte key. */
export function queueNodeName(key: string): string {
  return stringToHex("node") + key;
}

/** Key of a node created by a Request that spends `seed`. */
export function queueNodeKey(seed: OutRef): string {
  const index = seed.outputIndex.toString(16).padStart(4, "0");
  return blake2b.hash(HexBlob(seed.txHash + index), 28);
}

const trancheData = (t: Tranche): Data =>
  t === "senior" ? mConStr0([]) : mConStr1([]);

/** `VaultAction` redeemers of the `vault` withdraw handler. */
export const createAction = (): Data => mConStr0([]);
export const fillAction = (): Data => mConStr1([]);
export const requestAction = (t: Tranche, seed: OutRef): Data =>
  mConStr2([trancheData(t), outputRefToData(seed)]);
export const admitAction = (t: Tranche): Data => mConStr3([trancheData(t)]);
export const settleAction = (t: Tranche): Data => mConStr(4, [trancheData(t)]);
export const windDownAction = (): Data => mConStr(5, []);
export const releaseAction = (): Data => mConStr(6, []);
export const closeAction = (): Data => mConStr(7, []);
export const harvestAction = (): Data => mConStr(8, []);
export const placeOrderAction = (): Data => mConStr(9, []);
export const cancelAction = (): Data => mConStr(10, []);
export const deployAction = (adapter: string): Data => mConStr(11, [adapter]);
export const recallAction = (adapter: string): Data => mConStr(12, [adapter]);

/** On-chain `YieldSplit`: the yield script's redeemer. */
export const yieldSplitData = (
  before: VaultState,
  amount: bigint,
  seniorPart: bigint,
): Data =>
  mConStr0([
    before.seniorShares,
    before.seniorValue,
    before.juniorShares,
    before.juniorValue,
    amount,
    seniorPart,
  ]);

const VOID = mConStr0([]);

// ## Scripts

/** The three vault scripts, parameterised in wiring order. */
/** The scripts a vault's transactions witness. */
export type ScriptName =
  | "state"
  | "stake"
  | "yield"
  | "queue"
  | "orders"
  | "lifecycle"
  | "capital"
  | "vault";

/** A script attached to a transaction, or held in a reference output. */
type ScriptInput = Parameters<typeof spend.plutus>[0]["script"];

/** Which logic script checks an action (on-chain `logic_for`). */
export type LogicGroup = "queue" | "orders" | "lifecycle" | "capital";

export type VaultScripts = {
  /** `vault_state(seed)`: the state NFT policy. */
  state: PlutusScript;
  statePolicy: string;
  /** `vault_stake(state_policy, settings, stake_pool)`. */
  stake: PlutusScript;
  stakeHash: string;
  /** `pro_rata_yield(junior_bonus_bps)`. */
  yield: PlutusScript;
  yieldHash: string;
  /** Logic scripts, each `(params, state_policy, stake_script)`. */
  queue: PlutusScript;
  queueHash: string;
  orders: PlutusScript;
  ordersHash: string;
  lifecycle: PlutusScript;
  lifecycleHash: string;
  capital: PlutusScript;
  capitalHash: string;
  /** `vault(state_policy, stake_script, logic)`. */
  vault: PlutusScript;
  vaultHash: string;
  /**
   * What transaction parts use for each script: attached by default,
   * or a reference UTxO (see `withReferences`).
   */
  sources: Record<ScriptName, ScriptInput>;
  /** Payment `vault`, stake `vault_stake`. */
  address: string;
};

function applied(
  blueprint: Blueprint,
  title: string,
  params: Data[],
): PlutusScript {
  const code = applyParamsToScript(
    findValidator(blueprint, title),
    params,
    "Mesh",
  );
  return { code, version: LANGUAGE_VERSION };
}

export function vaultScripts(
  blueprint: Blueprint,
  config: VaultConfig,
  networkId: number,
): VaultScripts {
  const state = applied(blueprint, "vault_state.mint", [
    outputRefToData(config.seed),
  ]);
  const statePolicy = resolveScriptHash(state.code, state.version);
  const stake = applied(blueprint, "vault_stake.withdraw", [
    statePolicy,
    optionData(config.params.settings, assetData),
    config.stakePool,
  ]);
  const stakeHash = resolveScriptHash(stake.code, stake.version);
  const yieldScript = yieldScriptFor(blueprint, config.juniorBonusBps);
  const yieldHash = resolveScriptHash(yieldScript.code, yieldScript.version);
  if (config.params.yieldScript !== yieldHash)
    throw new Error(
      `params.yieldScript must be ${yieldHash} (see yieldScriptHash)`,
    );
  const logic = (title: string) => {
    const script = applied(blueprint, title, [
      vaultParamsData(config.params),
      statePolicy,
      stakeHash,
    ]);
    return [script, resolveScriptHash(script.code, script.version)] as const;
  };
  const [queue, queueHash] = logic("queue_logic.withdraw");
  const [orders, ordersHash] = logic("order_logic.withdraw");
  const [lifecycle, lifecycleHash] = logic("lifecycle_logic.withdraw");
  const [capital, capitalHash] = logic("capital_logic.withdraw");
  const vault = applied(blueprint, "vault.withdraw", [
    statePolicy,
    stakeHash,
    mConStr0([queueHash, ordersHash, lifecycleHash, capitalHash]),
  ]);
  const vaultHash = resolveScriptHash(vault.code, vault.version);
  const { address } = serializePlutusScript(vault, stakeHash, networkId, true);
  return {
    state,
    statePolicy,
    stake,
    stakeHash,
    yield: yieldScript,
    yieldHash,
    queue,
    queueHash,
    orders,
    ordersHash,
    lifecycle,
    lifecycleHash,
    capital,
    capitalHash,
    vault,
    vaultHash,
    address,
    sources: {
      state,
      stake,
      yield: yieldScript,
      queue,
      orders,
      lifecycle,
      capital,
      vault,
    },
  };
}

/**
 * `pro_rata_yield(junior_bonus_bps)`. Out of `0..=10_000` the script
 * rejects every split, so every gainful Recall would fail and exits
 * waiting on one would stall. The vault cannot check this on-chain
 * (spec *Parameters*), so it is refused here.
 */
function yieldScriptFor(
  blueprint: Blueprint,
  juniorBonusBps: bigint,
): PlutusScript {
  if (juniorBonusBps < 0n || juniorBonusBps > 10_000n)
    throw new Error("juniorBonusBps must be in 0..=10_000");
  return applied(blueprint, "pro_rata_yield.withdraw", [juniorBonusBps]);
}

/** The yield script hash a vault's `params.yieldScript` must hold. */
export function yieldScriptHash(
  blueprint: Blueprint,
  juniorBonusBps: bigint,
): string {
  const script = yieldScriptFor(blueprint, juniorBonusBps);
  return resolveScriptHash(script.code, script.version);
}

// ## Accounting (mirrors on-chain `weir/vault_logic`)

/** `floor(amount * shares / value)`; `amount` for an empty tranche; null if unpriced. */
export function sharesForDeposit(
  amount: bigint,
  shares: bigint,
  value: bigint,
): bigint | null {
  if (shares === 0n && value === 0n) return amount;
  if (shares > 0n && value > 0n) return (amount * shares) / value;
  return null;
}

/** `senior_value + junior_value - sum(deployed)`. */
function trancheBook(s: VaultState, t: Tranche): [bigint, bigint] {
  return t === "senior"
    ? [s.seniorShares, s.seniorValue]
    : [s.juniorShares, s.juniorValue];
}

function withTranche(
  s: VaultState,
  t: Tranche,
  shares: bigint,
  value: bigint,
): VaultState {
  return t === "senior"
    ? { ...s, seniorShares: shares, seniorValue: value }
    : { ...s, juniorShares: shares, juniorValue: value };
}

export function reserveOf(s: VaultState): bigint {
  const deployed = s.deployed.reduce((sum, [, p]) => sum + p.principal, 0n);
  return s.seniorValue + s.juniorValue - deployed;
}

/** `reserve * 10_000 >= min_reserve_bps * total`. */
export function reserveFloorHolds(params: VaultParams, s: VaultState): boolean {
  return (
    reserveOf(s) * 10_000n >=
    params.minReserveBps * (s.seniorValue + s.juniorValue)
  );
}

export function juniorFloorHolds(params: VaultParams, s: VaultState): boolean {
  return (
    s.juniorValue * 10_000n >=
    params.minJuniorBps * (s.seniorValue + s.juniorValue)
  );
}

// ## Transactions

/** The state UTxO's exact value. */
function stateValue(scripts: VaultScripts, params: VaultParams, s: VaultState) {
  const reserve = reserveOf(s);
  const value: Record<string, bigint> = {
    lovelace: s.minUtxo,
    [scripts.statePolicy + STATE_TOKEN]: 1n,
  };
  if (params.asset.policyId === "") value.lovelace = s.minUtxo + reserve;
  else if (reserve > 0n)
    value[params.asset.policyId + params.asset.assetName] = reserve;
  for (const [hash, p] of s.deployed) {
    const entry = params.adapters.find((a) => a.adapterHash === hash);
    if (entry === undefined) throw new Error(`Unknown adapter ${hash}`);
    value[entry.receipt.policyId + entry.receipt.assetName] = p.receipts;
  }
  return value;
}

function stateOutput(
  scripts: VaultScripts,
  params: VaultParams,
  s: VaultState,
) {
  return output({
    label: "state",
    address: scripts.address,
    value: stateValue(scripts, params, s),
    datum: { type: "inline", data: vaultStateData(s) },
  });
}

/**
 * Run the `vault` withdraw handler with `action`, and `group`'s logic
 * script with `LogicCall { vault, action }`, which `vault` requires.
 */
const vaultLogic = (
  scripts: VaultScripts,
  group: LogicGroup,
  action: Data,
): PartEntry[] => [
  withdrawal.plutus({
    script: scripts.sources.vault,
    redeemer: { data: action },
    amount: 0n,
  }),
  withdrawal.plutus({
    script: scripts.sources[group],
    redeemer: { data: mConStr0([scripts.vaultHash, action]) },
    amount: 0n,
  }),
];

/** Scripts small enough to publish together; each logic script alone. */
export const PUBLISH_BATCHES: ScriptName[][] = [
  ["vault", "state", "stake", "yield"],
  ["queue"],
  ["orders"],
  ["lifecycle"],
  ["capital"],
];

/**
 * Build a transaction putting `names`' scripts in reference outputs at
 * the payer's address, output `i` holding `names[i]`. Anyone can
 * publish the same scripts again, so no party controls their
 * availability.
 */
export async function publishScripts(
  input: SettingsInput,
  scripts: VaultScripts,
  names: ScriptName[],
): Promise<BuiltTx> {
  const address = await input.wallet.getChangeAddress();
  const builder = new TxBuilder({
    network: input.network,
    provider: input.provider,
  });
  return builder.build(
    names.map((name) =>
      output({ label: name, address, value: {}, scriptRef: scripts[name] }),
    ),
    { payer: input.wallet },
  );
}

/** The reference UTxOs a `publishScripts(names)` transaction made. */
export async function publishedReferences(
  fetcher: IFetcher,
  txHash: string,
  names: ScriptName[],
): Promise<Partial<Record<ScriptName, UTxO>>> {
  const utxos = await fetcher.fetchUTxOs(txHash);
  const refs: Partial<Record<ScriptName, UTxO>> = {};
  names.forEach((name, i) => {
    const utxo = utxos.find((u) => u.input.outputIndex === i);
    if (utxo === undefined) throw new Error(`Reference output ${i} not found`);
    refs[name] = utxo;
  });
  return refs;
}

/** `scripts` with the given scripts used from reference UTxOs. */
export function withReferences(
  scripts: VaultScripts,
  refs: Partial<Record<ScriptName, UTxO>>,
): VaultScripts {
  const sources = { ...scripts.sources };
  for (const [name, utxo] of Object.entries(refs) as [ScriptName, UTxO][])
    sources[name] = { reference: utxo };
  return { ...scripts, sources };
}

/**
 * Register the `vault` and yield-script withdraw-0 credentials. Must
 * land before Create, in a separate transaction that does not spend
 * the seed. (`vault_stake` is registered by Create itself.)
 */
export async function registerVault(
  input: SettingsInput,
  scripts: VaultScripts,
  /** Script hashes already registered (see `alreadyRegistered`). */
  registered: string[] = [],
  /** Adapter withdraw-0 scripts to register too, if not yet. */
  adapters: string[] = [],
): Promise<BuiltTx | null> {
  // Registration needs no witness, so someone may have done it already.
  // Indexers do not report it reliably; the ledger's rejection does.
  const missing = [
    scripts.vaultHash,
    scripts.yieldHash,
    scripts.queueHash,
    scripts.ordersHash,
    scripts.lifecycleHash,
    scripts.capitalHash,
    ...adapters,
  ].filter((hash) => !registered.includes(hash));
  if (missing.length === 0) return null;
  const builder = new TxBuilder({
    network: input.network,
    provider: input.provider,
  });
  // Legacy registration needs no witness, so no script is attached and
  // the transaction stays small.
  return builder.build(
    missing.map((value) =>
      certificate.legacyStakeRegistration({ stake: { type: "SCRIPT", value } }),
    ),
    { payer: input.wallet },
  );
}

/**
 * The lovelace the state UTxO must hold for the sponsor: the ledger
 * minimum for a state output whose datum records that same amount.
 */
/** Integers in the sizing draft: an upper bound while below 2^64. */
const SIZING_INT = 2n ** 64n - 1n;

/**
 * The state UTxO's `min_utxo`, sized at Create for the largest state
 * it can reach (spec *State UTxO headroom*): `max_deployed_entries`
 * positions, each holding a receipt token under its own policy with
 * the longest allowed asset names, the vault asset held, and every
 * integer at `SIZING_INT`. The draft is for sizing only.
 */
export async function sponsorMinUtxo(
  fetcher: IFetcher,
  scripts: VaultScripts,
  params: VaultParams,
  state: VaultState,
): Promise<bigint> {
  const names = params.adapters
    .map((a) => a.receipt.assetName)
    .sort((x, y) => y.length - x.length)
    .slice(0, Number(params.maxDeployedEntries));
  const policy = (i: number) => i.toString(16).padStart(56, "0");
  const largest = (minUtxo: bigint) => {
    const value: Record<string, bigint> = {
      lovelace: minUtxo,
      [scripts.statePolicy + STATE_TOKEN]: 1n,
    };
    if (params.asset.policyId !== "")
      value[params.asset.policyId + params.asset.assetName] = SIZING_INT;
    names.forEach((name, i) => {
      value[policy(i + 1) + name] = SIZING_INT;
    });
    const draft: VaultState = {
      ...state,
      seniorShares: SIZING_INT,
      juniorShares: SIZING_INT,
      seniorValue: SIZING_INT,
      juniorValue: SIZING_INT,
      sponsorLocked: SIZING_INT,
      stakeDeposit: SIZING_INT,
      deployed: names.map((_, i) => [
        policy(i + 1),
        { principal: SIZING_INT, receipts: SIZING_INT },
      ]),
      minUtxo,
    };
    return output({
      address: scripts.address,
      value,
      datum: { type: "inline", data: vaultStateData(draft) },
    });
  };
  return fixedPointMinUtxo(fetcher, largest);
}

/**
 * Build Create: spend `config.seed`, mint the state NFT and lock
 * `sponsorLock` of the vault asset as booked junior shares; mint the
 * two empty queue roots. The sponsor funds every min-UTxO.
 */
export async function createVault(
  input: SettingsInput & {
    scripts: VaultScripts;
    config: VaultConfig;
    sponsor: string;
    sponsorLock: bigint;
    /** Required when the vault has Settings: `vault_stake` reads its pool. */
    settings?: SettingsRef;
    /**
     * `vault_stake` is already registered by someone else (no witness
     * is needed): Create only delegates and records no deposit. If this
     * is wrong, the ledger rejects Create; see `alreadyRegistered`.
     */
    stakeRegistered?: boolean;
  },
): Promise<BuiltTx> {
  const { scripts, config } = input;
  const preRegistered = input.stakeRegistered ?? false;
  const protocol = await input.provider.fetchProtocolParameters(Number.NaN);
  const stakeDeposit = preRegistered ? 0n : BigInt(protocol.keyDeposit);
  let settingsUtxo: UTxO | undefined;
  let stakePool = config.stakePool;
  if (config.params.settings !== null) {
    if (input.settings === undefined)
      throw new Error("This vault needs its Settings ref");
    settingsUtxo = await findSettingsUtxo(input.provider, input.settings);
    if (settingsUtxo === undefined) throw new Error("Settings UTxO not found");
    stakePool = decodeSettings(settingsUtxo.output.plutusData!).state.current
      .stakePool;
  }
  const seed = (
    await input.provider.fetchUTxOs(config.seed.txHash, config.seed.outputIndex)
  )[0];
  if (seed === undefined)
    throw new Error("Seed UTxO not found (already spent?)");
  const draft: VaultState = {
    seniorShares: 0n,
    juniorShares: input.sponsorLock,
    seniorValue: 0n,
    juniorValue: input.sponsorLock,
    deployed: [],
    sponsor: input.sponsor,
    sponsorLocked: input.sponsorLock,
    minUtxo: 0n,
    stakeDeposit,
    woundDown: false,
  };
  const minUtxo = await sponsorMinUtxo(
    input.provider,
    scripts,
    config.params,
    draft,
  );
  const state = { ...draft, minUtxo };
  const root = async (tranche: Tranche): Promise<QueueElement> => {
    const empty = { kind: "root", tranche, next: QUEUE_END } as const;
    const m = await fixedPointMinUtxo(input.provider, (minUtxo) =>
      queueOutput(scripts, { ...empty, minUtxo }),
    );
    return { ...empty, minUtxo: m };
  };
  const genesis = (lovelace: bigint) =>
    output({
      label: "genesis",
      address: scripts.address,
      value: { lovelace, [scripts.vaultHash + GENESIS_TOKEN]: 1n },
    });
  const genesisLovelace = await fixedPointMinUtxo(input.provider, genesis);
  const parts: PartEntry[] = [
    spend.pubKey({ utxo: toMeshUtxo(seed) }),
    mint.plutus({
      script: scripts.sources.state,
      redeemer: { data: VOID },
      assets: { [STATE_TOKEN]: 1n },
    }),
    mint.plutus({
      script: scripts.sources.vault,
      redeemer: { data: VOID },
      assets: {
        [GENESIS_TOKEN]: 1n,
        [queueRootName("senior")]: 1n,
        [queueRootName("junior")]: 1n,
      },
    }),
    ...vaultLogic(scripts, "lifecycle", createAction()),
    // Staked from the start, voting Always Abstain; `vault_stake` checks
    // the pool. The deposit is recorded in the state.
    preRegistered
      ? certificate.stakeAndVoteDelegation({
          stake: { type: "SCRIPT", value: scripts.stakeHash },
          pool: stakePool,
          drep: "alwaysAbstain",
          witness: { plutus: scripts.sources.stake, redeemer: { data: VOID } },
        })
      : certificate.stakeVoteRegistrationAndDelegation({
          stake: { type: "SCRIPT", value: scripts.stakeHash },
          pool: stakePool,
          drep: "alwaysAbstain",
          deposit: stakeDeposit,
          witness: { plutus: scripts.sources.stake, redeemer: { data: VOID } },
        }),
    settingsUtxo !== undefined && referenceInput({ utxo: settingsUtxo }),
    // Positional: state, senior root, junior root, genesis.
    stateOutput(scripts, config.params, state),
    queueOutput(scripts, await root("senior")),
    queueOutput(scripts, await root("junior")),
    genesis(genesisLovelace),
  ];
  const builder = new TxBuilder({
    network: input.network,
    provider: input.provider,
  });
  return builder.build(parts, { payer: input.wallet });
}

/** The state UTxO and its decoded datum, or undefined before Create. */
export async function readVault(
  fetcher: IFetcher,
  scripts: VaultScripts,
  networkId: number,
): Promise<{ utxo: UTxO; state: VaultState } | undefined> {
  const utxos = await fetcher.fetchAddressUTxOs(
    scripts.address,
    scripts.statePolicy + STATE_TOKEN,
  );
  const utxo = utxos[0];
  if (utxo?.output.plutusData === undefined) return undefined;
  return { utxo, state: decodeVaultState(utxo.output.plutusData, networkId) };
}

/** Validity window of a deposit: from now, closing before `maturity`. */
// ## Deposit orders

export const ORDER_TOKEN = stringToHex("order");

/** On-chain `DepositOrder`. `owner` is a bech32 address. */
export type DepositOrder = {
  owner: string;
  tranche: Tranche;
  /** The owner's lovelace in the order UTxO, returned with the shares. */
  minUtxo: bigint;
  /** Fill only before this (POSIX ms); from it on anyone may cancel. */
  expiresAt: bigint;
};

/** One order UTxO, its datum and its amount of the vault asset. */
export type OrderItem = { utxo: UTxO; order: DepositOrder; amount: bigint };

export function depositOrderData(o: DepositOrder): Data {
  return mConStr0([
    addressToData(o.owner),
    trancheData(o.tranche),
    o.minUtxo,
    o.expiresAt,
  ]);
}

/** `minUtxo` lovelace plus `amount` of the vault asset (omitting 0 native tokens). */
export function assetValue(
  params: VaultParams,
  minUtxo: bigint,
  amount: bigint,
): Record<string, bigint> {
  if (params.asset.policyId === "") return { lovelace: minUtxo + amount };
  const value: Record<string, bigint> = { lovelace: minUtxo };
  if (amount > 0n)
    value[params.asset.policyId + params.asset.assetName] = amount;
  return value;
}

type ProtocolParams = Awaited<ReturnType<IFetcher["fetchProtocolParameters"]>>;

/** Payout output for `entry`, topped up to `minCoin` if `coinsPerUTxOByte` rose. */
function payoutOutput(
  params: VaultParams,
  protocol: ProtocolParams,
  entry: QueueEntry,
  amount: bigint,
) {
  const make = (lovelace: bigint) =>
    output({
      address: entry.owner,
      value: assetValue(params, lovelace, amount),
    });
  const required = minCoin(make(entry.minUtxo), protocol);
  const minLovelace =
    params.asset.policyId === ""
      ? required > amount
        ? required - amount
        : 0n
      : required;
  return make(minLovelace > entry.minUtxo ? minLovelace : entry.minUtxo);
}

/** First slot start at or after `time` (POSIX ms). */
export function slotAtOrAfter(
  builder: Pick<TxBuilder, "slotAt" | "timeAt">,
  time: number,
): number {
  const slot = builder.slotAt(time);
  const start = builder.timeAt(slot);
  return start >= time ? start : builder.timeAt(slot + 1);
}

/** Slot-aligned validity upper bound within `max_validity_width` and before `maturity`. */
export function boundedUntilBeforeMaturity(
  builder: Pick<TxBuilder, "slotAt" | "timeAt">,
  from: number,
  ttlMs: number,
  params: VaultParams,
): number {
  const width = Math.min(ttlMs, Number(params.maxValidityWidth));
  const until = slotStart(
    builder,
    Math.min(from + width, Number(params.maturity) - 1),
  );
  if (until <= from) throw new Error("Vault has reached maturity");
  return until;
}

function orderOutput(
  scripts: VaultScripts,
  params: VaultParams,
  o: DepositOrder,
  amount: bigint,
) {
  return output({
    label: "order",
    address: scripts.address,
    value: {
      ...assetValue(params, o.minUtxo, amount),
      [scripts.vaultHash + ORDER_TOKEN]: 1n,
    },
    datum: { type: "inline", data: depositOrderData(o) },
  });
}

/** Default order lifetime when no expiry is given. */
export const ORDER_LIFETIME_MS = 7 * 24 * 3_600_000;

/**
 * Build a deposit order of `amount` into `tranche`: an order UTxO the
 * operator fills (spec *PlaceOrder*). Touches no other vault UTxO.
 * Shares go to `owner` (default: the wallet's change address).
 */
export async function placeOrder(
  input: SettingsInput & {
    scripts: VaultScripts;
    params: VaultParams;
    tranche: Tranche;
    amount: bigint;
    owner?: string;
    expiresAt?: bigint;
    now?: number;
  },
): Promise<{ built: BuiltTx; order: DepositOrder }> {
  const { scripts, params, tranche, amount } = input;
  if (amount <= 0n) throw new Error("Order amount must be positive");
  const owner = input.owner ?? (await input.wallet.getChangeAddress());
  const now = input.now ?? (await chainTime(input.provider));
  const expiresAt = input.expiresAt ?? BigInt(now + ORDER_LIFETIME_MS);
  const draft = (minUtxo: bigint): DepositOrder => ({
    owner,
    tranche,
    minUtxo,
    expiresAt,
  });
  const minUtxo = await fixedPointMinUtxo(input.provider, (m) =>
    orderOutput(scripts, params, draft(m), amount),
  );
  const order = draft(minUtxo);
  const parts: PartEntry[] = [
    mint.plutus({
      script: scripts.sources.vault,
      redeemer: { data: VOID },
      assets: { [ORDER_TOKEN]: 1n },
    }),
    ...vaultLogic(scripts, "orders", placeOrderAction()),
    orderOutput(scripts, params, order, amount),
  ];
  const builder = new TxBuilder({
    network: input.network,
    provider: input.provider,
  });
  return { built: await builder.build(parts, { payer: input.wallet }), order };
}

/** Every order UTxO at the vault address, in ledger input order. */
export async function readOrders(
  fetcher: IFetcher,
  scripts: VaultScripts,
  params: VaultParams,
  networkId: number,
): Promise<OrderItem[]> {
  const unit = scripts.vaultHash + ORDER_TOKEN;
  const items: OrderItem[] = [];
  for (const utxo of await fetcher.fetchAddressUTxOs(scripts.address, unit)) {
    if (utxo.output.plutusData === undefined) continue;
    let order: DepositOrder;
    try {
      order = decodeDepositOrder(utxo.output.plutusData, networkId);
    } catch {
      continue;
    }
    const quantity = (u: string) =>
      BigInt(utxo.output.amount.find((a) => a.unit === u)?.quantity ?? "0");
    const amount =
      params.asset.policyId === ""
        ? quantity("lovelace") - order.minUtxo
        : quantity(params.asset.policyId + params.asset.assetName);
    items.push({ utxo, order, amount });
  }
  return sortByInput(items);
}

/** The ledger's input order: by transaction id, then output index. */
function sortByInput(items: OrderItem[]): OrderItem[] {
  return [...items].sort((a, b) =>
    a.utxo.input.txHash === b.utxo.input.txHash
      ? a.utxo.input.outputIndex - b.utxo.input.outputIndex
      : a.utxo.input.txHash < b.utxo.input.txHash
        ? -1
        : 1,
  );
}

/** Validity window of a Fill, capped at `max_validity_width`. */
export const FILL_TTL_MS = 180_000;

/**
 * Build a Fill (spec *Fill*): the operator fills `orders` (default: all
 * unexpired orders) into the state, then pays the queue as Settle
 * would, up to `fill_batch` entries of one tranche, stopping early only
 * at an entry that is not payable. The wallet must be the operator (or
 * pass `authorizer` for a script operator).
 */
export async function fillOrders(
  input: SettingsInput & {
    scripts: VaultScripts;
    params: VaultParams;
    settings?: SettingsRef;
    orders?: OrderItem[];
    authorizer?: ScriptAuthorizer;
    now?: number;
    /** Validity window length (ms); defaults to the builder's TTL. */
    ttlMs?: number;
  },
): Promise<{
  built: BuiltTx;
  filled: { order: DepositOrder; shares: bigint }[];
  paid: QueueEntry[];
}> {
  const { scripts, params } = input;
  const networkId = networkConfig(input.network).networkId;
  const current = await readVault(input.provider, scripts, networkId);
  if (current === undefined) throw new Error("Vault state UTxO not found");
  const builder = new TxBuilder({
    network: input.network,
    provider: input.provider,
  });
  const from = slotStart(
    builder,
    input.now ?? (await chainTime(input.provider)),
  );
  const until = boundedUntilBeforeMaturity(
    builder,
    from,
    input.ttlMs ?? FILL_TTL_MS,
    params,
  );
  const orders = sortByInput(
    (
      input.orders ??
      (await readOrders(input.provider, scripts, params, networkId))
    ).filter((o) => Number(o.order.expiresAt) > until),
  );
  if (orders.length === 0) throw new Error("No unexpired orders to fill");

  // Fill each order at the book left by the ones before it.
  let book = current.state;
  const filled: { order: DepositOrder; shares: bigint }[] = [];
  const minted: Record<Tranche, bigint> = { senior: 0n, junior: 0n };
  for (const { order, amount } of orders) {
    const [shares, value] = trancheBook(book, order.tranche);
    const got = sharesForDeposit(amount, shares, value);
    if (got === null || got <= 0n) throw new Error("An order mints no shares");
    book = withTranche(book, order.tranche, shares + got, value + amount);
    minted[order.tranche] += got;
    filled.push({ order, shares: got });
  }

  // Pay the queue on that book, exactly as the contract requires.
  const plan = await planPayment(
    input.provider,
    scripts,
    params,
    networkId,
    book,
    from,
    false,
  );
  const { tranche, nodes, amounts, final, proofs } = plan;
  let settingsUtxo: UTxO | undefined;
  let operator = params.operator;
  if (params.settings !== null) {
    if (input.settings === undefined)
      throw new Error("This vault needs its Settings ref");
    settingsUtxo = await findSettingsUtxo(input.provider, input.settings);
    if (settingsUtxo === undefined) throw new Error("Settings UTxO not found");
    operator = decodeSettingsOperator(settingsUtxo);
  }
  // Proof that Create ran; without it the vault refuses the fill.
  const genesis = (
    await input.provider.fetchAddressUTxOs(
      scripts.address,
      scripts.vaultHash + GENESIS_TOKEN,
    )
  )[0];
  if (genesis === undefined)
    throw new Error("No genesis marker: not a vault created by Create");

  const paid = nodes.map((n) => n.entry);
  const mints: Record<string, bigint> = {};
  const add = (name: string, q: bigint) => {
    const v = (mints[name] ?? 0n) + q;
    if (v === 0n) delete mints[name];
    else mints[name] = v;
  };
  add(SHARE_TOKEN.senior, minted.senior);
  add(SHARE_TOKEN.junior, minted.junior);
  add(ORDER_TOKEN, -BigInt(orders.length));
  add(SHARE_TOKEN[tranche], -paid.reduce((sum, e) => sum + e.shares, 0n));
  for (const n of nodes) add(queueNodeName(n.key), -1n);

  const protocol = await input.provider.fetchProtocolParameters(Number.NaN);
  const shareOutput = (o: DepositOrder, shares: bigint) => {
    const make = (lovelace: bigint) =>
      output({
        address: o.owner,
        value: { lovelace, [scripts.vaultHash + SHARE_TOKEN[o.tranche]]: shares },
      });
    const need = minCoin(make(o.minUtxo), protocol);
    return make(need > o.minUtxo ? need : o.minUtxo);
  };
  const spendVault = (utxo: UTxO) =>
    spend.plutus({ utxo, script: scripts.sources.vault, redeemer: { data: VOID } });
  const root = plan.root;
  const parts: PartEntry[] = [
    spendVault(current.utxo),
    ...orders.map((o) => spendVault(o.utxo)),
    ...(root !== undefined
      ? [
          spendVault(plan.queue.root.utxo),
          ...nodes.map((n) => spendVault(n.utxo)),
        ]
      : []),
    mint.plutus({
      script: scripts.sources.vault,
      redeemer: { data: VOID },
      assets: mints,
    }),
    ...vaultLogic(scripts, "orders", fillAction()),
    // Positional: state, root, payouts, then share outputs in input order.
    stateOutput(scripts, params, final),
    ...(root !== undefined ? [root.part] : []),
    ...paid.map((e, i) => payoutOutput(params, protocol, e, amounts[i]!)),
    ...filled.map((f) => shareOutput(f.order, f.shares)),
    referenceInput({ utxo: genesis }),
    settingsUtxo !== undefined && referenceInput({ utxo: settingsUtxo }),
    ...proofs.map((utxo) => referenceInput({ utxo })),
    ...authorizationParts(operator, input.authorizer),
    validity({ from, until }),
  ];
  const built = await builder.build(parts, { payer: input.wallet });
  return { built, filled, paid };
}

type PaymentPlan = {
  tranche: Tranche;
  queue: Awaited<ReturnType<typeof readQueue>>;
  nodes: QueueNodeItem[];
  amounts: bigint[];
  /** The book after paying. */
  final: VaultState;
  /** Reference inputs proving where paying stopped. */
  proofs: UTxO[];
  /** The root's continuation, when paying. */
  root?: Awaited<ReturnType<typeof continuedOutput>>;
};

/**
 * Plan paying the queue on `book` as the contract requires of Fill and
 * Recall: up to `fill_batch` entries of one tranche, stopping early
 * only at an entry that is not payable. `stalledOk`: an entry the
 * reserve cannot cover counts as not payable (Recall only).
 */
async function planPayment(
  provider: SettingsInput["provider"],
  scripts: VaultScripts,
  params: VaultParams,
  networkId: number,
  book: VaultState,
  from: number,
  stalledOk: boolean,
): Promise<PaymentPlan> {
  const seniors = await readQueue(provider, scripts, "senior", networkId);
  const tranche: Tranche = seniors.linked.length > 0 ? "senior" : "junior";
  const queue =
    tranche === "senior"
      ? seniors
      : await readQueue(provider, scripts, "junior", networkId);
  const payable = (n: QueueNodeItem, at: VaultState) => {
    const [shares, value] = trancheBook(at, tranche);
    const amount = (n.entry.shares * value) / shares;
    if (stalledOk && amount > reserveOf(at)) return false;
    if (tranche === "senior" || at.woundDown)
      return Number(n.entry.insertedAt + params.admitDelay) <= from;
    if (payableFrom(params, n.entry) > from) return false;
    return juniorFloorHolds(
      params,
      withTranche(at, tranche, shares - n.entry.shares, value - amount),
    );
  };
  const nodes: QueueNodeItem[] = [];
  const amounts: bigint[] = [];
  let final = book;
  for (const n of queue.linked) {
    if (nodes.length === Number(params.fillBatch) || !payable(n, final)) break;
    const [shares, value] = trancheBook(final, tranche);
    const amount = (n.entry.shares * value) / shares;
    final = withTranche(final, tranche, shares - n.entry.shares, value - amount);
    nodes.push(n);
    amounts.push(amount);
  }
  const proofs: UTxO[] = [];
  const nextUnpaid = queue.linked[nodes.length];
  if (nodes.length === 0) {
    proofs.push(seniors.root.utxo);
    if (tranche === "junior") proofs.push(queue.root.utxo);
    if (nextUnpaid !== undefined) proofs.push(nextUnpaid.utxo);
  } else {
    if (tranche === "junior") proofs.push(seniors.root.utxo);
    if (nodes.length < Number(params.fillBatch) && nextUnpaid !== undefined)
      proofs.push(nextUnpaid.utxo);
  }
  const root =
    nodes.length > 0
      ? await continuedOutput(
          provider,
          scripts,
          queue.root.element,
          nodes.at(-1)!.next,
        )
      : undefined;
  return { tranche, queue, nodes, amounts, final, proofs, root };
}

/** The parts spending and continuing the queue under a payment plan. */
function paymentParts(
  scripts: VaultScripts,
  params: VaultParams,
  protocol: ProtocolParams,
  plan: PaymentPlan,
): { inputs: PartEntry[]; outputs: PartEntry[]; burns: Record<string, bigint> } {
  const spendVault = (utxo: UTxO) =>
    spend.plutus({ utxo, script: scripts.sources.vault, redeemer: { data: VOID } });
  const burns: Record<string, bigint> = {};
  if (plan.root === undefined)
    return {
      inputs: [],
      outputs: [],
      burns,
    };
  const burned = plan.nodes.reduce((sum, n) => sum + n.entry.shares, 0n);
  burns[SHARE_TOKEN[plan.tranche]] = -burned;
  for (const n of plan.nodes) burns[queueNodeName(n.key)] = -1n;
  return {
    inputs: [
      spendVault(plan.queue.root.utxo),
      ...plan.nodes.map((n) => spendVault(n.utxo)),
    ],
    outputs: [
      plan.root.part,
      ...plan.nodes.map((n, i) =>
        payoutOutput(params, protocol, n.entry, plan.amounts[i]!),
      ),
    ],
    burns,
  };
}

// ## Deploy and Recall

/**
 * An adapter's off-chain side: the protocol parts of a Deploy or
 * Recall, including the adapter's withdrawal with its `AdapterCall`.
 */
export type OffChainAdapter = {
  /** The adapter's withdraw-0 script hash. */
  hash: string;
  /** Receipts the protocol mints now for supplying `amount`. */
  quoteSupply(amount: bigint): Promise<bigint>;
  /** What the protocol pays now for redeeming `receipts`. */
  quoteRedeem(receipts: bigint): Promise<bigint>;
  /** Parts supplying `amount` for `receipts`, for vault `vaultHash`. */
  supplyParts(
    vaultHash: string,
    amount: bigint,
    receipts: bigint,
  ): Promise<PartEntry[]>;
  /** Parts redeeming `receipts` for `amount`, for vault `vaultHash`. */
  redeemParts(
    vaultHash: string,
    receipts: bigint,
    amount: bigint,
  ): Promise<PartEntry[]>;
};

/** On-chain `AdapterCall`. */
export const adapterCallData = (
  vaultHash: string,
  action:
    | { kind: "supply"; amount: bigint; receipts: bigint }
    | { kind: "redeem"; receipts: bigint; amount: bigint },
): Data =>
  mConStr0([
    vaultHash,
    action.kind === "supply"
      ? mConStr0([action.amount, action.receipts])
      : mConStr1([action.receipts, action.amount]),
  ]);

/** Validity window of a Deploy or Recall, capped at `max_validity_width`. */
export const CAPITAL_TTL_MS = 180_000;

/** `deployed` with `adapter`'s position set; a new one goes last. */
function withPosition(
  deployed: [string, Position][],
  adapter: string,
  position: Position | null,
): [string, Position][] {
  if (position === null) return deployed.filter(([h]) => h !== adapter);
  return deployed.some(([h]) => h === adapter)
    ? deployed.map(([h, p]) => [h, h === adapter ? position : p])
    : [...deployed, [adapter, position]];
}

/**
 * Build a Deploy (spec *Deploy*): the operator moves `amount` of
 * reserve into `adapter`'s protocol. Refused on-chain while any queue
 * entry is payable or waiting on a Recall; the reference inputs here
 * prove none is. The wallet must be the operator (or pass `authorizer`).
 */
export async function deployToAdapter(
  input: SettingsInput & {
    scripts: VaultScripts;
    params: VaultParams;
    adapter: OffChainAdapter;
    amount: bigint;
    settings?: SettingsRef;
    authorizer?: ScriptAuthorizer;
    now?: number;
    ttlMs?: number;
  },
): Promise<{ built: BuiltTx; receipts: bigint }> {
  const { scripts, params, adapter, amount } = input;
  const networkId = networkConfig(input.network).networkId;
  const current = await readVault(input.provider, scripts, networkId);
  if (current === undefined) throw new Error("Vault state UTxO not found");
  const old = current.state;
  const builder = new TxBuilder({
    network: input.network,
    provider: input.provider,
  });
  const from = slotStart(
    builder,
    input.now ?? (await chainTime(input.provider)),
  );
  const until = boundedUntilBeforeMaturity(
    builder,
    from,
    input.ttlMs ?? CAPITAL_TTL_MS,
    params,
  );
  const receipts = await adapter.quoteSupply(amount);
  const held = old.deployed.find(([h]) => h === adapter.hash)?.[1] ?? {
    principal: 0n,
    receipts: 0n,
  };
  const next: VaultState = {
    ...old,
    deployed: withPosition(old.deployed, adapter.hash, {
      principal: held.principal + amount,
      receipts: held.receipts + receipts,
    }),
  };
  if (!reserveFloorHolds(params, next))
    throw new Error("Deploy would break the reserve floor");
  const plan = await planPayment(
    input.provider,
    scripts,
    params,
    networkId,
    next,
    from,
    false,
  );
  if (plan.nodes.length > 0)
    throw new Error("A queue entry is payable: settle before deploying");

  let settingsUtxo: UTxO | undefined;
  let operator = params.operator;
  if (params.settings !== null) {
    if (input.settings === undefined)
      throw new Error("This vault needs its Settings ref");
    settingsUtxo = await findSettingsUtxo(input.provider, input.settings);
    if (settingsUtxo === undefined) throw new Error("Settings UTxO not found");
    operator = decodeSettingsOperator(settingsUtxo);
  }
  const parts: PartEntry[] = [
    spendVaultUtxo(scripts, current.utxo),
    ...vaultLogic(scripts, "capital", deployAction(adapter.hash)),
    ...(await adapter.supplyParts(scripts.vaultHash, amount, receipts)),
    stateOutput(scripts, params, next),
    settingsUtxo !== undefined && referenceInput({ utxo: settingsUtxo }),
    ...plan.proofs.map((utxo) => referenceInput({ utxo })),
    ...authorizationParts(operator, input.authorizer),
    validity({ from, until }),
  ];
  return { built: await builder.build(parts, { payer: input.wallet }), receipts };
}

/**
 * Build a Recall (spec *Recall*): anyone redeems `receipts` (default:
 * the whole position) at `adapter`, books the gain or loss, and pays
 * the queue as Fill does. On-chain it needs the vault wound down, the
 * reserve below its floor, or the queue's head short of reserve.
 */
export async function recallFromAdapter(
  input: SettingsInput & {
    scripts: VaultScripts;
    params: VaultParams;
    adapter: OffChainAdapter;
    juniorBonusBps: bigint;
    receipts?: bigint;
    now?: number;
    ttlMs?: number;
  },
): Promise<{
  built: BuiltTx;
  amount: bigint;
  gain: bigint;
  paid: QueueEntry[];
}> {
  const { scripts, params, adapter } = input;
  const networkId = networkConfig(input.network).networkId;
  const current = await readVault(input.provider, scripts, networkId);
  if (current === undefined) throw new Error("Vault state UTxO not found");
  const old = current.state;
  const position = old.deployed.find(([h]) => h === adapter.hash)?.[1];
  if (position === undefined) throw new Error("Nothing deployed at adapter");
  const receipts = input.receipts ?? position.receipts;
  if (receipts <= 0n || receipts > position.receipts)
    throw new Error("Bad receipt amount");
  const amount = await adapter.quoteRedeem(receipts);
  const retired =
    receipts === position.receipts
      ? position.principal
      : (position.principal * receipts) / position.receipts;
  const moved: VaultState = {
    ...old,
    deployed: withPosition(
      old.deployed,
      adapter.hash,
      receipts === position.receipts
        ? null
        : {
            principal: position.principal - retired,
            receipts: position.receipts - receipts,
          },
    ),
  };
  const gain = amount - retired;
  let booked: VaultState;
  let seniorPart = 0n;
  if (gain > 0n) {
    seniorPart = yieldSeniorShare(moved, gain, input.juniorBonusBps);
    booked = {
      ...moved,
      seniorValue: moved.seniorValue + seniorPart,
      juniorValue: moved.juniorValue + gain - seniorPart,
    };
  } else {
    const loss = -gain;
    const junior = loss < moved.juniorValue ? loss : moved.juniorValue;
    booked = {
      ...moved,
      juniorValue: moved.juniorValue - junior,
      seniorValue: moved.seniorValue - (loss - junior),
    };
  }
  const builder = new TxBuilder({
    network: input.network,
    provider: input.provider,
  });
  const from = slotStart(
    builder,
    input.now ?? (await chainTime(input.provider)),
  );
  const width = Math.min(
    input.ttlMs ?? CAPITAL_TTL_MS,
    Number(params.maxValidityWidth),
  );
  const until = slotStart(builder, from + width);
  const plan = await planPayment(
    input.provider,
    scripts,
    params,
    networkId,
    booked,
    from,
    true,
  );
  const protocol = await input.provider.fetchProtocolParameters(Number.NaN);
  const queueParts = paymentParts(scripts, params, protocol, plan);
  // With nothing paid, the proofs include the head node, which the
  // contract also reads when the head being short is the reason.
  const parts: PartEntry[] = [
    spendVaultUtxo(scripts, current.utxo),
    ...queueParts.inputs,
    ...vaultLogic(scripts, "capital", recallAction(adapter.hash)),
    gain > 0n && yieldWithdrawal(scripts, moved, gain, seniorPart),
    Object.keys(queueParts.burns).length > 0 &&
      mint.plutus({
        script: scripts.sources.vault,
        redeemer: { data: VOID },
        assets: queueParts.burns,
      }),
    // Positional: state, root, payouts.
    stateOutput(scripts, params, plan.final),
    ...queueParts.outputs,
    // After the positional outputs: the protocol's own parts.
    ...(await adapter.redeemParts(scripts.vaultHash, receipts, amount)),
    ...plan.proofs.map((utxo) => referenceInput({ utxo })),
    validity({ from, until }),
  ];
  return {
    built: await builder.build(parts, { payer: input.wallet }),
    amount,
    gain,
    paid: plan.nodes.map((n) => n.entry),
  };
}

/**
 * Build a Cancel (spec *Cancel*): return `item` to its owner, exactly.
 * Before `expiresAt` the wallet must be the owner (or pass `authorizer`
 * for a script owner); from it on anyone may cancel.
 */
export async function cancelOrder(
  input: SettingsInput & {
    scripts: VaultScripts;
    item: OrderItem;
    authorizer?: ScriptAuthorizer;
    now?: number;
    /** Validity window length (ms); defaults to the builder's TTL. */
    ttlMs?: number;
  },
): Promise<BuiltTx> {
  const { scripts, item } = input;
  const builder = new TxBuilder({
    network: input.network,
    provider: input.provider,
  });
  const now = input.now ?? (await chainTime(input.provider));
  const expired = now >= Number(item.order.expiresAt);
  const orderUnit = scripts.vaultHash + ORDER_TOKEN;
  const refund: Record<string, bigint> = {};
  for (const a of item.utxo.output.amount)
    if (a.unit !== orderUnit) refund[a.unit] = BigInt(a.quantity);
  const owner = deserializeAddress(item.order.owner);
  const credential: Credential =
    owner.pubKeyHash !== ""
      ? { kind: "key", hash: owner.pubKeyHash }
      : { kind: "script", hash: owner.scriptHash };
  const parts: PartEntry[] = [
    spend.plutus({
      utxo: item.utxo,
      script: scripts.sources.vault,
      redeemer: { data: VOID },
    }),
    mint.plutus({
      script: scripts.sources.vault,
      redeemer: { data: VOID },
      assets: { [ORDER_TOKEN]: -1n },
    }),
    ...vaultLogic(scripts, "orders", cancelAction()),
    // Tagged with the order's outref: one refund cannot satisfy two
    // vaults' Cancels (spec *Cancel*).
    output({
      address: item.order.owner,
      value: refund,
      datum: {
        type: "inline",
        data: outputRefToData(item.utxo.input),
      },
    }),
    ...(expired
      ? (() => {
          const from = Math.max(
            slotStart(builder, now),
            slotAtOrAfter(builder, Number(item.order.expiresAt)),
          );
          return [
            validity({
              from,
              until: slotStart(builder, from + (input.ttlMs ?? FILL_TTL_MS)),
            }),
          ];
        })()
      : authorizationParts(credential, input.authorizer)),
  ];
  return builder.build(parts, { payer: input.wallet });
}

// ## Queue

/** The lovelace an output needs: the ledger minimum for `make(minUtxo)`. */
async function fixedPointMinUtxo(
  fetcher: IFetcher,
  make: (minUtxo: bigint) => ReturnType<typeof output>,
): Promise<bigint> {
  const protocol = await fetcher.fetchProtocolParameters(Number.NaN); // NaN = latest
  // `minCoin` ignores the draft's own lovelace, but Mesh refuses a part
  // holding 0, so the search starts at 1.
  let minUtxo = 1n;
  for (let i = 0; i < 4; i++) {
    const required = minCoin(make(minUtxo), protocol);
    if (required <= minUtxo) return minUtxo;
    minUtxo = required;
  }
  return minUtxo;
}

/** A queue UTxO's exact value. */
function queueValue(
  scripts: VaultScripts,
  e: QueueElement,
): Record<string, bigint> {
  return e.kind === "root"
    ? {
        lovelace: e.minUtxo,
        [scripts.vaultHash + queueRootName(e.tranche)]: 1n,
      }
    : {
        lovelace: e.entry.minUtxo,
        [scripts.vaultHash + SHARE_TOKEN[e.entry.tranche]]: e.entry.shares,
        [scripts.vaultHash + queueNodeName(e.key)]: 1n,
      };
}

function queueOutput(scripts: VaultScripts, e: QueueElement) {
  return output({
    label: e.kind,
    address: scripts.address,
    value: queueValue(scripts, e),
    datum: { type: "inline", data: queueElementData(e) },
  });
}

/** One queue UTxO and its element. */
export type QueueItem = { utxo: UTxO; element: QueueElement };

type QueueNodeItem = {
  utxo: UTxO;
  key: string;
  entry: QueueEntry;
  next: QueueLink;
};

/** `tranche`'s queue: the root, its linked nodes in list order, and its unlinked nodes. */
export type QueueView = {
  root: QueueItem;
  linked: QueueNodeItem[];
  /** Nodes awaiting Admit, sorted by position. */
  unlinked: QueueNodeItem[];
};

function asNode({ utxo, element }: QueueItem): QueueNodeItem {
  if (element.kind !== "node") throw new Error("Queue: a root inside the list");
  return { utxo, key: element.key, entry: element.entry, next: element.next };
}

const nodePosition = (n: QueueNodeItem): QueueLink =>
  positionOf(n.key, n.entry);

/**
 * Read `tranche`'s queue. Reads every UTxO at the vault address once and
 * keeps only those holding their own root or node token, so stray UTxOs
 * there are ignored.
 */
export async function readQueue(
  fetcher: IFetcher,
  scripts: VaultScripts,
  tranche: Tranche,
  networkId: number,
): Promise<QueueView> {
  let root: QueueItem | undefined;
  const nodes = new Map<string, QueueItem>();
  for (const utxo of await fetcher.fetchAddressUTxOs(scripts.address)) {
    if (utxo.output.plutusData === undefined) continue;
    let element: QueueElement;
    try {
      element = decodeQueueElement(utxo.output.plutusData, networkId);
    } catch {
      continue; // The state UTxO, or a stray datum.
    }
    const token =
      element.kind === "root"
        ? queueRootName(element.tranche)
        : queueNodeName(element.key);
    const unit = scripts.vaultHash + token;
    if (!utxo.output.amount.some((a) => a.unit === unit && a.quantity === "1"))
      continue;
    if (element.kind === "root") {
      if (element.tranche === tranche) root = { utxo, element };
    } else if (element.entry.tranche === tranche) {
      nodes.set(element.key, { utxo, element });
    }
  }
  if (root === undefined) throw new Error(`No ${tranche} queue root`);
  const linked: QueueNodeItem[] = [];
  for (let link = root.element.next; !sameLink(link, QUEUE_END);) {
    const item = nodes.get(link.key);
    if (item === undefined) throw new Error(`Queue node ${link.key} not found`);
    const node = asNode(item);
    linked.push(node);
    link = node.next;
  }
  const unlinked = [...nodes.values()]
    .map(asNode)
    .filter((n) => sameLink(n.next, QUEUE_UNLINKED))
    .sort((a, b) => (sortsBefore(nodePosition(a), nodePosition(b)) ? -1 : 1));
  return { root, linked, unlinked };
}

/**
 * The output continuing queue element `e` with link `next`, topped up
 * with lovelace if the ledger minimum has risen past its `min_utxo`
 * (spec *Queue UTxO top-up*). Returns the continued element too.
 */
async function continuedOutput(
  fetcher: IFetcher,
  scripts: VaultScripts,
  e: QueueElement,
  next: QueueLink,
) {
  const linked: QueueElement = { ...e, next };
  const withMin = (m: bigint): QueueElement =>
    linked.kind === "root"
      ? { ...linked, minUtxo: m }
      : { ...linked, entry: { ...linked.entry, minUtxo: m } };
  const current =
    linked.kind === "root" ? linked.minUtxo : linked.entry.minUtxo;
  const required = await fixedPointMinUtxo(fetcher, (m) =>
    queueOutput(scripts, withMin(m)),
  );
  const element = withMin(required > current ? required : current);
  return { element, part: queueOutput(scripts, element) };
}

/**
 * Validity window of a request, capped at `max_validity_width`. A node
 * cannot translate times past its forecast horizon, which is short on
 * a devnet, so keep this small.
 */
export const REQUEST_TTL_MS = 180_000;

/**
 * Build a withdrawal request: an unlinked node locking `shares` of
 * `tranche`, paying out to `owner` when settled. Spends `seed` (any UTxO
 * the payer owns), which fixes the node's key, and no vault UTxO.
 * `inserted_at` is the slot-aligned upper bound of the validity range.
 * The node joins the list when Admit links it.
 */
export async function requestWithdrawal(
  input: SettingsInput & {
    scripts: VaultScripts;
    params: VaultParams;
    tranche: Tranche;
    shares: bigint;
    owner: string;
    seed: UTxO;
    now?: number;
    /** Validity window length (ms); defaults to the builder's TTL. */
    ttlMs?: number;
  },
): Promise<{ built: BuiltTx; entry: QueueEntry; key: string }> {
  const { scripts, params, tranche, seed } = input;
  const seedRef = {
    txHash: seed.input.txHash,
    outputIndex: seed.input.outputIndex,
  };
  const key = queueNodeKey(seedRef);

  const builder = new TxBuilder({
    network: input.network,
    provider: input.provider,
  });
  const now = input.now ?? (await chainTime(input.provider));
  const from = slotStart(builder, now);
  const width = Math.min(
    input.ttlMs ?? REQUEST_TTL_MS,
    Number(params.maxValidityWidth),
  );
  const until = slotStart(builder, from + width);
  const draft: QueueEntry = {
    owner: input.owner,
    tranche,
    shares: input.shares,
    insertedAt: BigInt(until),
    minUtxo: 0n,
  };
  const minUtxo = await fixedPointMinUtxo(input.provider, (m) =>
    queueOutput(scripts, {
      kind: "node",
      key,
      entry: { ...draft, minUtxo: m },
      next: QUEUE_UNLINKED,
    }),
  );
  const entry = { ...draft, minUtxo };
  const parts: PartEntry[] = [
    spend.pubKey({ utxo: toMeshUtxo(seed) }),
    mint.plutus({
      script: scripts.sources.vault,
      redeemer: { data: VOID },
      assets: { [queueNodeName(key)]: 1n },
    }),
    ...vaultLogic(scripts, "queue", requestAction(tranche, seedRef)),
    queueOutput(scripts, { kind: "node", key, entry, next: QUEUE_UNLINKED }),
    validity({ from, until }),
  ];
  const built = await builder.build(parts, { payer: input.wallet });
  return { built, entry, key };
}

/**
 * Build an Admit linking `tranche`'s oldest unlinked nodes into its list:
 * the anchor is the last list element sorting before the oldest unlinked
 * node, and the run is every unlinked node (up to `limit`) sorting before
 * the anchor's old link. Throws if none is waiting.
 */
export async function admitNodes(
  input: SettingsInput & {
    scripts: VaultScripts;
    tranche: Tranche;
    limit?: number;
  },
): Promise<{ built: BuiltTx; keys: string[] }> {
  const { scripts, tranche } = input;
  const networkId = networkConfig(input.network).networkId;
  const { root, linked, unlinked } = await readQueue(
    input.provider,
    scripts,
    tranche,
    networkId,
  );
  const oldest = unlinked[0];
  if (oldest === undefined) throw new Error(`No unlinked ${tranche} node`);
  const before = linked.filter((n) =>
    sortsBefore(nodePosition(n), nodePosition(oldest)),
  );
  const anchorNode = before.at(-1);
  const anchor: QueueItem =
    anchorNode === undefined
      ? root
      : {
          utxo: anchorNode.utxo,
          element: {
            kind: "node",
            key: anchorNode.key,
            entry: anchorNode.entry,
            next: anchorNode.next,
          },
        };
  const oldLink = anchor.element.next;
  const run = unlinked
    .filter((n) => sortsBefore(nodePosition(n), oldLink))
    .slice(0, input.limit ?? 10);
  const links = [...run.slice(1).map(nodePosition), oldLink];

  const spendVault = (utxo: UTxO) =>
    spend.plutus({ utxo, script: scripts.sources.vault, redeemer: { data: VOID } });
  const continued = [
    await continuedOutput(
      input.provider,
      scripts,
      anchor.element,
      nodePosition(run[0]!),
    ),
    ...(await Promise.all(
      run.map((n, i) =>
        continuedOutput(
          input.provider,
          scripts,
          { kind: "node", key: n.key, entry: n.entry, next: n.next },
          links[i]!,
        ),
      ),
    )),
  ];
  const parts: PartEntry[] = [
    spendVault(anchor.utxo),
    ...run.map((n) => spendVault(n.utxo)),
    ...vaultLogic(scripts, "queue", admitAction(tranche)),
    // Positional: the anchor, then the run in position order.
    ...continued.map((c) => c.part),
  ];
  const builder = new TxBuilder({
    network: input.network,
    provider: input.provider,
  });
  const built = await builder.build(parts, { payer: input.wallet });
  return { built, keys: run.map((n) => n.key) };
}

/** Validity window of a settlement. */
export const SETTLE_TTL_MS = 180_000;

/** Earliest time (POSIX ms) a linked entry can be paid, before wind-down. */
export function payableFrom(params: VaultParams, e: QueueEntry): number {
  const notice = e.tranche === "junior" ? params.juniorNotice : 0n;
  const wait = notice > params.admitDelay ? notice : params.admitDelay;
  return Number(e.insertedAt + wait);
}

/**
 * Select the longest payable prefix of `linked` (up to `limit`) in strict
 * queue order, stopping at the first entry blocked by time, reserve, or
 * `min_junior_bps`.
 */
export function selectSettleBatch<T extends { entry: QueueEntry }>(
  params: VaultParams,
  old: VaultState,
  tranche: Tranche,
  linked: T[],
  from: number,
  limit = 10,
): { nodes: T[]; amounts: bigint[]; next: VaultState } {
  const nodes: T[] = [];
  const amounts: bigint[] = [];
  let next = old;
  for (const n of linked.slice(0, limit)) {
    const readyAt =
      old.woundDown && tranche === "junior"
        ? Number(n.entry.insertedAt + params.admitDelay)
        : payableFrom(params, n.entry);
    if (readyAt > from) break;
    const [shares, value] = trancheBook(next, tranche);
    const amount = (n.entry.shares * value) / shares;
    if (amount > reserveOf(next)) break;
    const candidate = withTranche(
      next,
      tranche,
      shares - n.entry.shares,
      value - amount,
    );
    if (tranche === "junior" && !old.woundDown && !juniorFloorHolds(params, candidate))
      break;
    nodes.push(n);
    amounts.push(amount);
    next = candidate;
  }
  return { nodes, amounts, next };
}

/**
 * Build a settlement of up to `limit` first linked nodes: seniors while
 * any are linked, else juniors. Strict order: it stops at the first node
 * blocked by `admit_delay`, `junior_notice`, reserve, or `min_junior_bps`.
 * Outputs: state, root, then one payout per node in list order.
 * Throws if nothing is payable.
 */
export async function settleQueue(
  input: SettingsInput & {
    scripts: VaultScripts;
    params: VaultParams;
    limit?: number;
    now?: number;
    /** Validity window length (ms); defaults to the builder's TTL. */
    ttlMs?: number;
  },
): Promise<{ built: BuiltTx; paid: QueueEntry[]; amounts: bigint[] }> {
  const { scripts, params } = input;
  const networkId = networkConfig(input.network).networkId;
  const current = await readVault(input.provider, scripts, networkId);
  if (current === undefined) throw new Error("Vault state UTxO not found");
  const old = current.state;
  const seniors = await readQueue(input.provider, scripts, "senior", networkId);
  const tranche: Tranche = seniors.linked.length > 0 ? "senior" : "junior";
  const queue =
    tranche === "senior"
      ? seniors
      : await readQueue(input.provider, scripts, "junior", networkId);
  if (queue.linked.length === 0) throw new Error("Nothing linked to settle");

  const builder = new TxBuilder({
    network: input.network,
    provider: input.provider,
  });
  const from = slotStart(
    builder,
    input.now ?? (await chainTime(input.provider)),
  );
  const { nodes, amounts, next } = selectSettleBatch(
    params,
    old,
    tranche,
    queue.linked,
    from,
    input.limit ?? 10,
  );
  if (nodes.length === 0) {
    const head = queue.linked[0]!.entry;
    const readyAt =
      old.woundDown && tranche === "junior"
        ? Number(head.insertedAt + params.admitDelay)
        : payableFrom(params, head);
    if (readyAt > from)
      throw new Error(`Head entry is not payable until ${readyAt}`);
    const [shares, value] = trancheBook(old, tranche);
    const amount = (head.shares * value) / shares;
    if (amount > reserveOf(old))
      throw new Error("Reserve cannot cover head entry: recall first");
    throw new Error("Head junior entry would break the junior floor");
  }
  const paid = nodes.map((n) => n.entry);

  const burn: Record<string, bigint> = {
    [SHARE_TOKEN[tranche]]: -paid.reduce((sum, e) => sum + e.shares, 0n),
  };
  for (const n of nodes) burn[queueNodeName(n.key)] = -1n;

  const protocol = await input.provider.fetchProtocolParameters(Number.NaN);
  const spendVault = (utxo: UTxO) =>
    spend.plutus({ utxo, script: scripts.sources.vault, redeemer: { data: VOID } });
  const root = await continuedOutput(
    input.provider,
    scripts,
    queue.root.element,
    nodes.at(-1)!.next,
  );
  const parts: PartEntry[] = [
    spendVault(current.utxo),
    spendVault(queue.root.utxo),
    ...nodes.map((n) => spendVault(n.utxo)),
    // Juniors are paid only while the senior queue is empty.
    tranche === "junior" && referenceInput({ utxo: seniors.root.utxo }),
    mint.plutus({
      script: scripts.sources.vault,
      redeemer: { data: VOID },
      assets: burn,
    }),
    ...vaultLogic(scripts, "queue", settleAction(tranche)),
    // Positional: state, root, then one payout per node in list order.
    stateOutput(scripts, params, next),
    root.part,
    ...paid.map((e, i) => payoutOutput(params, protocol, e, amounts[i]!)),
    validity({ from, until: from + (input.ttlMs ?? SETTLE_TTL_MS) }),
  ];
  const built = await builder.build(parts, { payer: input.wallet });
  return { built, paid, amounts };
}

// ## Wind-down

/** Validity window of WindDown, Release and Close. */
export const LIFECYCLE_TTL_MS = 180_000;

type LifecycleInput = SettingsInput & {
  scripts: VaultScripts;
  params: VaultParams;
  now?: number;
  /** Validity window length (ms); defaults to `LIFECYCLE_TTL_MS`. */
  ttlMs?: number;
};

async function lifecycleStart(input: LifecycleInput) {
  const networkId = networkConfig(input.network).networkId;
  const current = await readVault(input.provider, input.scripts, networkId);
  if (current === undefined) throw new Error("Vault state UTxO not found");
  const builder = new TxBuilder({
    network: input.network,
    provider: input.provider,
  });
  const from = slotStart(
    builder,
    input.now ?? (await chainTime(input.provider)),
  );
  return { current, builder, from, networkId };
}

const spendVaultUtxo = (scripts: VaultScripts, utxo: UTxO) =>
  spend.plutus({ utxo, script: scripts.sources.vault, redeemer: { data: VOID } });

/**
 * Build WindDown: latch `wound_down`. After `maturity` nothing else is
 * needed; before it, the vault's Settings must signal `wind_down`.
 */
export async function windDownVault(
  input: LifecycleInput & { settings?: SettingsRef },
): Promise<BuiltTx> {
  const { scripts, params } = input;
  const { current, builder, from } = await lifecycleStart(input);
  if (current.state.woundDown) throw new Error("Already wound down");
  const matured = from > Number(params.maturity);
  let settingsUtxo: UTxO | undefined;
  if (!matured) {
    if (params.settings === null || input.settings === undefined)
      throw new Error("Before maturity, wind-down needs the Settings signal");
    settingsUtxo = await findSettingsUtxo(input.provider, input.settings);
    if (settingsUtxo === undefined) throw new Error("Settings UTxO not found");
  }
  return builder.build(
    [
      spendVaultUtxo(scripts, current.utxo),
      ...vaultLogic(scripts, "lifecycle", windDownAction()),
      stateOutput(scripts, params, { ...current.state, woundDown: true }),
      settingsUtxo !== undefined && referenceInput({ utxo: settingsUtxo }),
      validity({ from, until: from + (input.ttlMs ?? LIFECYCLE_TTL_MS) }),
    ],
    { payer: input.wallet },
  );
}

/**
 * Build Release: mint the sponsor's locked junior shares to the
 * sponsor. Once wound down with nothing deployed.
 */
export async function releaseSponsorLock(
  input: LifecycleInput,
): Promise<BuiltTx> {
  const { scripts, params } = input;
  const { current, builder, from } = await lifecycleStart(input);
  const old = current.state;
  if (!old.woundDown) throw new Error("Not wound down");
  if (old.deployed.length > 0) throw new Error("Capital still deployed");
  if (old.sponsorLocked === 0n) throw new Error("Nothing locked");
  const unit = scripts.vaultHash + SHARE_TOKEN.junior;
  const paid = (lovelace: bigint) =>
    output({ address: old.sponsor, value: { lovelace, [unit]: old.sponsorLocked } });
  const lovelace = await fixedPointMinUtxo(input.provider, paid);
  return builder.build(
    [
      spendVaultUtxo(scripts, current.utxo),
      mint.plutus({
        script: scripts.sources.vault,
        redeemer: { data: VOID },
        assets: { [SHARE_TOKEN.junior]: old.sponsorLocked },
      }),
      ...vaultLogic(scripts, "lifecycle", releaseAction()),
      // Positional: state, then the sponsor's shares.
      stateOutput(scripts, params, { ...old, sponsorLocked: 0n }),
      paid(lovelace),
      validity({ from, until: from + (input.ttlMs ?? LIFECYCLE_TTL_MS) }),
    ],
    { payer: input.wallet },
  );
}

/**
 * Build Close: burn the state NFT, both roots and the genesis marker,
 * paying all their lovelace to the sponsor (`outputs[0]`, tagged with
 * the state policy). Only once every claim is paid.
 */
export async function closeVault(input: LifecycleInput): Promise<BuiltTx> {
  const { scripts } = input;
  const { current, builder, from, networkId } = await lifecycleStart(input);
  const s = current.state;
  if (!s.woundDown) throw new Error("Not wound down");
  if (
    s.seniorShares + s.juniorShares + s.seniorValue + s.juniorValue !== 0n ||
    s.deployed.length > 0
  )
    throw new Error("Claims remain; the vault cannot close");
  const senior = await readQueue(input.provider, scripts, "senior", networkId);
  const junior = await readQueue(input.provider, scripts, "junior", networkId);
  const genesis = (
    await input.provider.fetchAddressUTxOs(
      scripts.address,
      scripts.vaultHash + GENESIS_TOKEN,
    )
  )[0];
  if (genesis === undefined) throw new Error("Genesis marker not found");
  const utxos = [current.utxo, senior.root.utxo, junior.root.utxo, genesis];
  const rewards = await vaultRewards(input.provider, scripts, networkId);
  const lovelace = utxos.reduce(
    (sum, u) =>
      sum +
      BigInt(u.output.amount.find((a) => a.unit === "lovelace")?.quantity ?? 0),
    0n,
  );
  return builder.build(
    [
      ...utxos.map((u) => spendVaultUtxo(scripts, u)),
      mint.plutus({
        script: scripts.sources.state,
        redeemer: { data: VOID },
        assets: { [STATE_TOKEN]: -1n },
      }),
      mint.plutus({
        script: scripts.sources.vault,
        redeemer: { data: VOID },
        assets: {
          [GENESIS_TOKEN]: -1n,
          [queueRootName("senior")]: -1n,
          [queueRootName("junior")]: -1n,
        },
      }),
      ...vaultLogic(scripts, "lifecycle", closeAction()),
      // The last rewards and the stake deposit go to the sponsor.
      // Always present, so `vault_stake` runs even with no rewards left.
      withdrawal.plutus({
        script: scripts.sources.stake,
        redeemer: { data: VOID },
        amount: rewards,
      }),
      // Refund only a deposit the sponsor paid (see `createVault`).
      s.stakeDeposit > 0n &&
        certificate.stakeDeregistration({
          stake: { type: "SCRIPT", value: scripts.stakeHash },
          refund: s.stakeDeposit,
          witness: { plutus: scripts.sources.stake, redeemer: { data: VOID } },
        }),
      output({
        address: s.sponsor,
        value: { lovelace: lovelace + rewards + s.stakeDeposit },
        datum: { type: "inline", data: scripts.statePolicy },
      }),
      validity({ from, until: from + (input.ttlMs ?? LIFECYCLE_TTL_MS) }),
    ],
    { payer: input.wallet },
  );
}

// ## Harvest

/**
 * The senior part of booked yield `y`; junior gets the rest. Mirrors
 * on-chain `yield.senior_share`.
 */
export function yieldSeniorShare(
  old: VaultState,
  y: bigint,
  juniorBonusBps: bigint,
): bigint {
  const weigh = (shares: bigint, value: bigint) => (shares === 0n ? 0n : value);
  let wSenior = weigh(old.seniorShares, old.seniorValue);
  let wJunior = weigh(old.juniorShares, old.juniorValue);
  if (wSenior + wJunior === 0n) {
    wSenior = old.seniorShares;
    wJunior = old.juniorShares;
  }
  const proRata = (y * wSenior) / (wSenior + wJunior);
  const bonus =
    old.juniorShares === 0n ? 0n : (proRata * juniorBonusBps) / 10_000n;
  return proRata - bonus;
}

/** The `vault_stake` reward address. */
export const stakeRewardAddress = (scripts: VaultScripts, networkId: number) =>
  serializeRewardAddress(scripts.stakeHash, true, networkId === 1 ? 1 : 0);

/** The withdrawable `vault_stake` rewards. */
export async function vaultRewards(
  fetcher: IFetcher,
  scripts: VaultScripts,
  networkId: number,
): Promise<bigint> {
  const info = await accountInfo(
    fetcher,
    stakeRewardAddress(scripts, networkId),
  );
  return info === null ? 0n : BigInt(info.rewards ?? "0");
}

/**
 * Script hashes a ledger rejection reports as already registered
 * (`StakeKeyRegisteredDELEG`). Pass them back to `registerVault`, or
 * set `stakeRegistered` on `createVault`, and rebuild.
 */
export function alreadyRegistered(error: unknown): string[] {
  const text = inspect(error, { depth: 12 });
  const found = text.matchAll(
    /StakeKeyRegisteredDELEG \(ScriptHashObj \(ScriptHash \\*"([0-9a-f]{56})/g,
  );
  return [...new Set([...found].map((m) => m[1]!))];
}

/**
 * Register the vault's credentials and `adapters`, then wait for the
 * transaction. Credentials the ledger reports as already registered
 * are dropped and the registration is rebuilt: the yield script and
 * adapters are shared between vaults, and anyone may register a
 * credential. Any other rejection is rethrown.
 */
export async function registerVaultSkipping(
  input: SettingsInput,
  scripts: VaultScripts,
  adapters: string[] = [],
  registered: string[] = [],
): Promise<void> {
  for (;;) {
    const built = await registerVault(input, scripts, registered, adapters);
    if (built === null) return;
    await built.sign();
    try {
      await built.submit();
    } catch (error) {
      const skip = alreadyRegistered(error).filter(
        (h) => !registered.includes(h),
      );
      if (skip.length === 0) throw error;
      registered = [...registered, ...skip];
      continue;
    }
    await waitForTx(input.provider as NodeProvider, built.txHash);
    return;
  }
}

/**
 * The indexer's account record, or null if it has none (never
 * registered, or deregistered). Any other error is rethrown.
 */
export async function accountInfo(
  fetcher: IFetcher,
  rewardAddress: string,
): Promise<Awaited<ReturnType<IFetcher["fetchAccountInfo"]>> | null> {
  try {
    return await fetcher.fetchAccountInfo(rewardAddress);
  } catch (error) {
    // Mesh providers throw the HTTP error as a JSON string.
    const text = typeof error === "string" ? error : String(error);
    if (/"status":\s*404/.test(text)) return null;
    throw error;
  }
}

/**
 * Build Harvest: withdraw the full `vault_stake` reward balance into the
 * reserve, split by the yield script. ADA vaults only.
 */
export async function harvestVault(
  input: LifecycleInput & { juniorBonusBps: bigint },
): Promise<{ built: BuiltTx; rewards: bigint; seniorGain: bigint }> {
  const { scripts, params } = input;
  const { current, builder, from, networkId } = await lifecycleStart(input);
  const old = current.state;
  const rewards = await vaultRewards(input.provider, scripts, networkId);
  if (rewards === 0n) throw new Error("No rewards to harvest");
  const seniorGain = yieldSeniorShare(old, rewards, input.juniorBonusBps);
  const next: VaultState = {
    ...old,
    seniorValue: old.seniorValue + seniorGain,
    juniorValue: old.juniorValue + (rewards - seniorGain),
  };
  const built = await builder.build(
    [
      spendVaultUtxo(scripts, current.utxo),
      ...vaultLogic(scripts, "lifecycle", harvestAction()),
      withdrawal.plutus({
        script: scripts.sources.stake,
        redeemer: { data: VOID },
        amount: rewards,
      }),
      yieldWithdrawal(scripts, old, rewards, seniorGain),
      stateOutput(scripts, params, next),
      validity({ from, until: from + (input.ttlMs ?? LIFECYCLE_TTL_MS) }),
    ],
    { payer: input.wallet },
  );
  return { built, rewards, seniorGain };
}

/** Run the yield script on booking `amount`, `seniorPart` to senior. */
const yieldWithdrawal = (
  scripts: VaultScripts,
  before: VaultState,
  amount: bigint,
  seniorPart: bigint,
) =>
  withdrawal.plutus({
    script: scripts.sources.yield,
    redeemer: { data: yieldSplitData(before, amount, seniorPart) },
    amount: 0n,
  });

// ## Decoding

type PlutusJson = {
  constructor?: number | bigint;
  fields?: PlutusJson[];
  int?: number | bigint;
  bytes?: string;
  map?: { k: PlutusJson; v: PlutusJson }[];
};

function fields(
  value: PlutusJson | undefined,
  index: number,
  arity: number,
): PlutusJson[] {
  const c = value?.constructor;
  const f = value?.fields;
  if ((typeof c !== "number" && typeof c !== "bigint") || Number(c) !== index) {
    throw new Error(`Vault state: expected Constr ${index}`);
  }
  if (!Array.isArray(f) || f.length !== arity)
    throw new Error("Vault state: bad arity");
  return f;
}

const int = (v: PlutusJson | undefined): bigint => {
  if (typeof v?.int !== "number" && typeof v?.int !== "bigint") {
    throw new Error("Vault state: expected an integer");
  }
  return BigInt(v.int);
};

const bool = (v: PlutusJson | undefined): boolean => {
  const c = Number(v?.constructor);
  if ((c !== 0 && c !== 1) || (v?.fields?.length ?? 0) !== 0) {
    throw new Error("Vault state: expected a Bool");
  }
  return c === 1;
};

/** Decode a state datum (CBOR hex). */
export function decodeVaultState(
  datumCbor: string,
  networkId: number,
): VaultState {
  const json = deserializeDatum<PlutusJson>(datumCbor);
  const f = fields(json, 0, 10);
  return {
    seniorShares: int(f[0]),
    juniorShares: int(f[1]),
    seniorValue: int(f[2]),
    juniorValue: int(f[3]),
    deployed: (f[4]?.map ?? []).map(({ k, v }) => {
      const [principal, receipts] = fields(v, 0, 2);
      return [k.bytes ?? "", { principal: int(principal), receipts: int(receipts) }];
    }),
    sponsor: serializeAddressObj(f[5] as never, networkId),
    sponsorLocked: int(f[6]),
    minUtxo: int(f[7]),
    stakeDeposit: int(f[8]),
    woundDown: bool(f[9]),
  };
}

const tranche = (v: PlutusJson | undefined): Tranche =>
  bool(v) ? "junior" : "senior";

function link(v: PlutusJson | undefined): QueueLink {
  const [at, key] = fields(v, 0, 2);
  if (typeof key?.bytes !== "string" || key.bytes.length !== 56) {
    throw new Error("Queue: expected a 28-byte link key");
  }
  return { at: int(at), key: key.bytes };
}

function queueEntry(v: PlutusJson | undefined, networkId: number): QueueEntry {
  const f = fields(v, 0, 5);
  return {
    owner: serializeAddressObj(f[0] as never, networkId),
    tranche: tranche(f[1]),
    shares: int(f[2]),
    insertedAt: int(f[3]),
    minUtxo: int(f[4]),
  };
}

/** Decode an order datum (CBOR hex). */
export function decodeDepositOrder(
  datumCbor: string,
  networkId: number,
): DepositOrder {
  const f = fields(deserializeDatum<PlutusJson>(datumCbor), 0, 4);
  return {
    owner: serializeAddressObj(f[0] as never, networkId),
    tranche: tranche(f[1]),
    minUtxo: int(f[2]),
    expiresAt: int(f[3]),
  };
}

/** The operator in a Settings UTxO's current value. */
function decodeSettingsOperator(utxo: UTxO): Credential {
  return decodeSettings(utxo.output.plutusData!).state.current.operator;
}

/** Decode a queue datum (CBOR hex): a root or a node. */
export function decodeQueueElement(
  datumCbor: string,
  networkId: number,
): QueueElement {
  const json = deserializeDatum<PlutusJson>(datumCbor);
  if (Number(json?.constructor) === 0) {
    const f = fields(json, 0, 3);
    return {
      kind: "root",
      tranche: tranche(f[0]),
      minUtxo: int(f[1]),
      next: link(f[2]),
    };
  }
  const f = fields(json, 1, 3);
  if (typeof f[0]?.bytes !== "string") throw new Error("Queue: expected a key");
  return {
    kind: "node",
    key: f[0].bytes,
    entry: queueEntry(f[1], networkId),
    next: link(f[2]),
  };
}
