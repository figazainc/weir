import {
  applyParamsToScript,
  type BuiltTx,
  type Data,
  deserializeDatum,
  type IFetcher,
  mConStr0,
  mConStr1,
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
  spend,
  stringToHex,
  toMeshUtxo,
  TxBuilder,
  type UTxO,
  validity,
  withdrawal,
} from "@meshsdk/core";
import {
  addressToData,
  outputRefToData,
  registerWithdrawalScript,
} from "@contracts-library/meshjs";

import { type Blueprint, findValidator, LANGUAGE_VERSION } from "./blueprint.js";
import { chainTime, findSettingsUtxo, type SettingsInput, type SettingsRef } from "./settings.js";

// Off-chain side of the vault scripts (spec/vault.md, *Script wiring*,
// *Create*, *Deposit*). Field order of every Data encoding must match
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
  juniorBonusBps: bigint;
  minReserveBps: bigint;
  yieldScript: string;
  /** The Settings NFT, or null for a vault with no admin. */
  settings: AssetId | null;
  maturity: bigint;
  minRequest: bigint;
  juniorNotice: bigint;
  maxValidityWidth: bigint;
};

/** Everything that fixes a vault's script hashes. */
export type VaultConfig = {
  /** One-shot seed of the state NFT; spent by Create. */
  seed: OutRef;
  params: VaultParams;
  /** Initial pool for the reserve's stake (hex pool id). */
  stakePool: string;
};

/** On-chain `VaultState`. `deployed` stays empty until deployments exist. */
export type VaultState = {
  seniorShares: bigint;
  juniorShares: bigint;
  seniorValue: bigint;
  juniorValue: bigint;
  deployed: [string, bigint][];
  /** Bech32 address. */
  sponsor: string;
  sponsorLocked: bigint;
  minUtxo: bigint;
  woundDown: boolean;
};

export type Tranche = "senior" | "junior";

export const STATE_TOKEN = stringToHex("state");
export const SHARE_TOKEN: Record<Tranche, string> = {
  senior: stringToHex("senior"),
  junior: stringToHex("junior"),
};

// ## Data encodings

const boolData = (value: boolean): Data => (value ? mConStr1([]) : mConStr0([]));
const assetData = (a: AssetId): Data => mConStr0([a.policyId, a.assetName]);
const optionData = <T>(value: T | null, wrap: (v: T) => Data): Data =>
  value === null ? mConStr1([]) : mConStr0([wrap(value)]);

export function vaultParamsData(p: VaultParams): Data {
  return mConStr0([
    assetData(p.asset),
    p.minJuniorBps,
    p.juniorBonusBps,
    p.minReserveBps,
    p.yieldScript,
    optionData(p.settings, assetData),
    p.maturity,
    p.minRequest,
    p.juniorNotice,
    p.maxValidityWidth,
  ]);
}

export function vaultStateData(s: VaultState): Data {
  return mConStr0([
    s.seniorShares,
    s.juniorShares,
    s.seniorValue,
    s.juniorValue,
    new Map<Data, Data>(s.deployed),
    addressToData(s.sponsor),
    s.sponsorLocked,
    s.minUtxo,
    boolData(s.woundDown),
  ]);
}

const trancheData = (t: Tranche): Data => (t === "senior" ? mConStr0([]) : mConStr1([]));

/** `VaultAction` redeemers of the `vault` withdraw handler. */
export const createAction = (): Data => mConStr0([]);
export const depositAction = (t: Tranche): Data => mConStr1([trancheData(t)]);

const VOID = mConStr0([]);

// ## Scripts

/** The three vault scripts, parameterised in wiring order. */
export type VaultScripts = {
  /** `vault_state(seed)`: the state NFT policy. */
  state: PlutusScript;
  statePolicy: string;
  /** `vault_stake(state_policy, settings, stake_pool)`. */
  stake: PlutusScript;
  stakeHash: string;
  /** `vault(params, state_policy, stake_script)`. */
  vault: PlutusScript;
  vaultHash: string;
  /** Payment `vault`, stake `vault_stake`. */
  address: string;
};

function applied(blueprint: Blueprint, title: string, params: Data[]): PlutusScript {
  const code = applyParamsToScript(findValidator(blueprint, title), params, "Mesh");
  return { code, version: LANGUAGE_VERSION };
}

export function vaultScripts(
  blueprint: Blueprint,
  config: VaultConfig,
  networkId: number,
): VaultScripts {
  const state = applied(blueprint, "vault_state.mint", [outputRefToData(config.seed)]);
  const statePolicy = resolveScriptHash(state.code, state.version);
  const stake = applied(blueprint, "vault_stake.withdraw", [
    statePolicy,
    optionData(config.params.settings, assetData),
    config.stakePool,
  ]);
  const stakeHash = resolveScriptHash(stake.code, stake.version);
  const vault = applied(blueprint, "vault.withdraw", [
    vaultParamsData(config.params),
    statePolicy,
    stakeHash,
  ]);
  const vaultHash = resolveScriptHash(vault.code, vault.version);
  const { address } = serializePlutusScript(vault, stakeHash, networkId, true);
  return { state, statePolicy, stake, stakeHash, vault, vaultHash, address };
}

// ## Accounting (mirrors on-chain `weir/vault_logic`)

/** `floor(amount * shares / value)`; `amount` for an empty tranche; null if unpriced. */
export function sharesForDeposit(amount: bigint, shares: bigint, value: bigint): bigint | null {
  if (shares === 0n && value === 0n) return amount;
  if (shares > 0n && value > 0n) return (amount * shares) / value;
  return null;
}

/** `senior_value + junior_value - sum(deployed)`. */
export function reserveOf(s: VaultState): bigint {
  const deployed = s.deployed.reduce((sum, [, amount]) => sum + amount, 0n);
  return s.seniorValue + s.juniorValue - deployed;
}

export function juniorFloorHolds(params: VaultParams, s: VaultState): boolean {
  return s.juniorValue * 10_000n >= params.minJuniorBps * (s.seniorValue + s.juniorValue);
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
  else if (reserve > 0n) value[params.asset.policyId + params.asset.assetName] = reserve;
  return value;
}

function stateOutput(scripts: VaultScripts, params: VaultParams, s: VaultState) {
  return output({
    label: "state",
    address: scripts.address,
    value: stateValue(scripts, params, s),
    datum: { type: "inline", data: vaultStateData(s) },
  });
}

/** Run the `vault` withdraw handler with `action`. */
const vaultLogic = (scripts: VaultScripts, action: Data) =>
  withdrawal.plutus({ script: scripts.vault, redeemer: { data: action }, amount: 0n });

/**
 * Register the `vault` withdraw-0 credential. Must land before Create,
 * in a separate transaction that does not spend the seed.
 */
export async function registerVault(
  input: SettingsInput,
  scripts: VaultScripts,
): Promise<BuiltTx> {
  const builder = new TxBuilder({ network: input.network, provider: input.provider });
  return builder.build([registerWithdrawalScript(scripts.vault)], { payer: input.wallet });
}

/**
 * The lovelace the state UTxO must hold for the sponsor: the ledger
 * minimum for a state output whose datum records that same amount.
 */
async function sponsorMinUtxo(
  fetcher: IFetcher,
  scripts: VaultScripts,
  params: VaultParams,
  state: VaultState,
): Promise<bigint> {
  const protocol = await fetcher.fetchProtocolParameters(Number.NaN); // NaN = latest
  let minUtxo = 0n;
  for (let i = 0; i < 4; i++) {
    const required = minCoin(stateOutput(scripts, params, { ...state, minUtxo }), protocol);
    if (required === minUtxo) return minUtxo;
    minUtxo = required;
  }
  return minUtxo;
}

/**
 * Build Create: spend `config.seed`, mint the state NFT and lock
 * `sponsorLock` of the vault asset as booked junior shares.
 */
export async function createVault(
  input: SettingsInput & {
    scripts: VaultScripts;
    config: VaultConfig;
    sponsor: string;
    sponsorLock: bigint;
  },
): Promise<BuiltTx> {
  const { scripts, config } = input;
  const seed = (await input.provider.fetchUTxOs(config.seed.txHash, config.seed.outputIndex))[0];
  if (seed === undefined) throw new Error("Seed UTxO not found (already spent?)");
  const draft: VaultState = {
    seniorShares: 0n,
    juniorShares: input.sponsorLock,
    seniorValue: 0n,
    juniorValue: input.sponsorLock,
    deployed: [],
    sponsor: input.sponsor,
    sponsorLocked: input.sponsorLock,
    minUtxo: 0n,
    woundDown: false,
  };
  const minUtxo = await sponsorMinUtxo(input.provider, scripts, config.params, draft);
  const state = { ...draft, minUtxo };
  const parts: PartEntry[] = [
    spend.pubKey({ utxo: toMeshUtxo(seed) }),
    mint.plutus({
      script: scripts.state,
      redeemer: { data: VOID },
      assets: { [STATE_TOKEN]: 1n },
    }),
    vaultLogic(scripts, createAction()),
    stateOutput(scripts, config.params, state),
  ];
  const builder = new TxBuilder({ network: input.network, provider: input.provider });
  return builder.build(parts, { payer: input.wallet });
}

/** The state UTxO and its decoded datum, or undefined before Create. */
export async function readVault(
  fetcher: IFetcher,
  scripts: VaultScripts,
  networkId: number,
): Promise<{ utxo: UTxO; state: VaultState } | undefined> {
  const utxos = await fetcher.fetchAddressUTxOs(scripts.address, scripts.statePolicy + STATE_TOKEN);
  const utxo = utxos[0];
  if (utxo?.output.plutusData === undefined) return undefined;
  return { utxo, state: decodeVaultState(utxo.output.plutusData, networkId) };
}

/** Validity window of a deposit: from now, closing before `maturity`. */
export const DEPOSIT_TTL_MS = 180_000;

/**
 * Build a deposit of `amount` into `tranche`. The minted shares go to
 * the wallet's change. Fails to build if the vault rejects it (e.g. the
 * junior floor, a pause, or maturity).
 */
export async function depositToVault(
  input: SettingsInput & {
    scripts: VaultScripts;
    params: VaultParams;
    tranche: Tranche;
    amount: bigint;
    settings?: SettingsRef;
    now?: number;
  },
): Promise<{ built: BuiltTx; shares: bigint }> {
  const { scripts, params, tranche, amount } = input;
  const networkId = networkConfig(input.network).networkId;
  const current = await readVault(input.provider, scripts, networkId);
  if (current === undefined) throw new Error("Vault state UTxO not found");
  const old = current.state;
  const [shares, value] =
    tranche === "senior" ? [old.seniorShares, old.seniorValue] : [old.juniorShares, old.juniorValue];
  const minted = sharesForDeposit(amount, shares, value);
  if (minted === null || minted <= 0n) throw new Error("Deposit mints no shares");
  const next: VaultState =
    tranche === "senior"
      ? { ...old, seniorShares: shares + minted, seniorValue: value + amount }
      : { ...old, juniorShares: shares + minted, juniorValue: value + amount };

  const from = input.now ?? (await chainTime(input.provider));
  const until = Math.min(from + DEPOSIT_TTL_MS, Number(params.maturity) - 1);
  let settingsUtxo: UTxO | undefined;
  if (params.settings !== null) {
    if (input.settings === undefined) throw new Error("This vault needs its Settings ref");
    settingsUtxo = await findSettingsUtxo(input.provider, input.settings);
    if (settingsUtxo === undefined) throw new Error("Settings UTxO not found");
  }
  const parts: PartEntry[] = [
    spend.plutus({ utxo: current.utxo, script: scripts.vault, redeemer: { data: VOID } }),
    mint.plutus({
      script: scripts.vault,
      redeemer: { data: VOID },
      assets: { [SHARE_TOKEN[tranche]]: minted },
    }),
    vaultLogic(scripts, depositAction(tranche)),
    stateOutput(scripts, params, next),
    settingsUtxo !== undefined && referenceInput({ utxo: settingsUtxo }),
    validity({ from, until }),
  ];
  const builder = new TxBuilder({ network: input.network, provider: input.provider });
  const built = await builder.build(parts, { payer: input.wallet });
  return { built, shares: minted };
}

// ## Decoding

type PlutusJson = {
  constructor?: number | bigint;
  fields?: PlutusJson[];
  int?: number | bigint;
  bytes?: string;
  map?: { k: PlutusJson; v: PlutusJson }[];
};

function fields(value: PlutusJson | undefined, index: number, arity: number): PlutusJson[] {
  const c = value?.constructor;
  const f = value?.fields;
  if ((typeof c !== "number" && typeof c !== "bigint") || Number(c) !== index) {
    throw new Error(`Vault state: expected Constr ${index}`);
  }
  if (!Array.isArray(f) || f.length !== arity) throw new Error("Vault state: bad arity");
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
export function decodeVaultState(datumCbor: string, networkId: number): VaultState {
  const json = deserializeDatum<PlutusJson>(datumCbor);
  const f = fields(json, 0, 9);
  return {
    seniorShares: int(f[0]),
    juniorShares: int(f[1]),
    seniorValue: int(f[2]),
    juniorValue: int(f[3]),
    deployed: (f[4]?.map ?? []).map(({ k, v }) => [k.bytes ?? "", int(v)]),
    sponsor: serializeAddressObj(f[5] as never, networkId),
    sponsorLocked: int(f[6]),
    minUtxo: int(f[7]),
    woundDown: bool(f[8]),
  };
}
