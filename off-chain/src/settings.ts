import {
  type BuiltTx,
  type Data,
  deserializeAddress,
  deserializeDatum,
  type IFetcher,
  type ISubmitter,
  mConStr0,
  minCoin,
  mConStr1,
  networkConfig,
  type NetworkInput,
  type PartEntry,
  resolveScriptHash,
  toMeshUtxo,
  TxBuilder,
  type TxWallet,
  type UTxO,
} from "@meshsdk/core";
import {
  type Credential,
  credentialToData,
  applyParts,
  launchParts,
  proposalTiming,
  proposeParts,
  SETTINGS_TOKEN_NAME,
  type SettingsDatum,
  type SettingsParams,
  settingsScriptAddress,
  settingsTypedScript,
} from "@contracts-library/meshjs";

// Version note: @contracts-library/meshjs (package.json) ships the Settings
// validator that the on-chain code reads through contracts-library-aiken
// (../on-chain/aiken.toml). Bump the two together.
//
// The vault's Settings instance, driven through @contracts-library/meshjs
// (beta). It holds `VaultSettings` (spec/vault.md, *Settings*), which the
// on-chain `weir/settings.read` decodes. Changing it takes two transactions:
// `propose` writes the new value as pending, and `apply` makes it current once
// `applyDelay` ms have passed since the proposal's validity window closed.
//
// No Node-only dependencies: safe to import from a browser bundle.

/**
 * Where transactions read the chain and are sent. Every Mesh provider
 * (BlockfrostProvider, YaciProvider, ...) is both. Give a MeshWallet the same
 * provider object: its UTxO reads are cached for 10 s, and a submit clears
 * that cache.
 */
export type ChainProvider = IFetcher & ISubmitter;

/** The settings NFT (policy id + hex token name) and the address holding it. */
export type SettingsRef = {
  policyId: string;
  tokenName: string;
  address: string;
};

/** The UTxO holding the settings NFT, or undefined if it isn't on chain. */
export async function findSettingsUtxo(
  fetcher: IFetcher,
  settings: SettingsRef,
): Promise<UTxO | undefined> {
  const utxos = await fetcher.fetchAddressUTxOs(
    settings.address,
    settings.policyId + settings.tokenName,
  );
  return utxos.find((u) => u.output.plutusData !== undefined);
}

/**
 * An adapter the admin enabled, with the admin's cap. Mirrors on-chain
 * `AdapterLimit`. Usable only if also in the vault's `adapters` parameter,
 * at the lower cap.
 */
export type AdapterLimit = {
  /** The adapter's withdraw-0 script hash (hex). */
  adapterHash: string;
  /** Admin cap on principal at this adapter. */
  cap: bigint;
};

/** What the admin controls. Mirrors on-chain `VaultSettings`. */
export type VaultSettings = {
  /** Blocks deposits and deployments only. Never blocks exits. */
  depositsPaused: boolean;
  /** Narrows the vault's `adapters` parameter; never widens it. */
  adapters: AdapterLimit[];
  /** Latched by the vault when first seen. Irreversible. */
  windDown: boolean;
  /** Stake pool id (hex). */
  stakePool: string;
  /** Who may fill deposit orders. */
  operator: Credential;
};

/**
 * How long a propose transaction stays valid. It must outlast block production
 * (about 20 s on public networks) plus submission; apply waits for it to end.
 */
export const PROPOSE_TTL_MS = 180_000;

/**
 * The chain's "now": the latest block's time (POSIX ms). Validity ranges built
 * from it never start ahead of the slot the node checks them against, as the
 * local clock can while the next block is pending.
 */
export async function chainTime(fetcher: IFetcher): Promise<number> {
  const block = await fetcher.get("blocks/latest");
  return Number(block.time) * 1000;
}

/**
 * Everything needed to re-derive a Settings instance: its one-shot seed UTxO,
 * the key that may propose and apply changes, and the apply delay. Persist it
 * (see `saveDeployment` in ./node.ts); a vault is bound to it.
 */
export type SettingsDeployment = {
  seedUtxo: { txHash: string; outputIndex: number };
  /** Payment key hash allowed to propose and apply changes. */
  authKeyHash: string;
  /** Minimum ms between a proposal's validity window and its apply. */
  applyDelay: number;
};

/** The current value and any pending proposal. */
export type SettingsState = {
  current: VaultSettings;
  pending: { next: VaultSettings; applyAfter: number } | null;
};

/** The contracts-library parameters of a deployment. */
export function settingsParams(deployment: SettingsDeployment): SettingsParams {
  const auth = { kind: "key", hash: deployment.authKeyHash } as const;
  return {
    seedUtxo: deployment.seedUtxo,
    proposeAuth: auth,
    applyAuth: auth,
    applyDelay: deployment.applyDelay,
    settingsTokenName: SETTINGS_TOKEN_NAME,
  };
}

/**
 * The parameterised settings script. The typed variant only accepts values
 * shaped `Constr(0, [_])`, which `StoredSettings` is.
 */
export function settingsScriptFor(deployment: SettingsDeployment) {
  return settingsTypedScript(settingsParams(deployment));
}

/** The settings NFT and address the vault reads. */
export function settingsRefFor(
  deployment: SettingsDeployment,
  networkId: number,
): SettingsRef {
  const script = settingsScriptFor(deployment);
  return {
    policyId: resolveScriptHash(script.code, script.version),
    tokenName: SETTINGS_TOKEN_NAME,
    address: settingsScriptAddress(script, networkId),
  };
}

const boolData = (value: boolean): Data => (value ? mConStr1([]) : mConStr0([]));

/**
 * `StoredSettings { vault: VaultSettings { .. } }` as Plutus data. Settings'
 * typed validator only accepts `Constr(0, [_])`, hence the outer wrapper.
 * Field order must match on-chain `weir/types.VaultSettings`.
 */
export function storedSettingsData(settings: VaultSettings): Data {
  const adapters = settings.adapters.map((a) =>
    mConStr0([a.adapterHash, a.cap]),
  );
  const vault = mConStr0([
    boolData(settings.depositsPaused),
    adapters,
    boolData(settings.windDown),
    settings.stakePool,
    credentialToData(settings.operator),
  ]);
  return mConStr0([vault]);
}

/** Plutus data in the JSON form `deserializeDatum` returns. */
type PlutusJson = {
  constructor?: number | bigint;
  fields?: PlutusJson[];
  int?: number | bigint;
  bytes?: string;
  list?: PlutusJson[];
};

/**
 * A Plutus constructor index, or null for any other value. Every JS object
 * inherits a `constructor` property, so check its type, not its presence.
 */
function constrIndex(value: PlutusJson | undefined): number | null {
  const index = value?.constructor;
  return typeof index === "number" || typeof index === "bigint" ? Number(index) : null;
}

/** The fields of `Constr(index, fields)` with exactly `arity` fields. */
function expectConstr(value: PlutusJson | undefined, index: number, arity: number) {
  const fields = value?.fields;
  if (constrIndex(value) !== index || !Array.isArray(fields) || fields.length !== arity) {
    throw new Error(`Settings value: expected Constr ${index} with ${arity} fields`);
  }
  return fields;
}

function expectBool(value: PlutusJson | undefined): boolean {
  const index = constrIndex(value);
  if ((index !== 0 && index !== 1) || (value?.fields?.length ?? 0) !== 0) {
    throw new Error("Settings value: expected a Bool");
  }
  return index === 1;
}

function expectBytes(value: PlutusJson | undefined): string {
  if (typeof value?.bytes !== "string") throw new Error("Settings value: expected bytes");
  return value.bytes;
}

function expectInt(value: PlutusJson | undefined): bigint {
  if (typeof value?.int !== "number" && typeof value?.int !== "bigint") {
    throw new Error("Settings value: expected an integer");
  }
  return BigInt(value.int);
}

function decodeStoredSettings(value: PlutusJson | undefined): VaultSettings {
  const [vault] = expectConstr(value, 0, 1);
  const [paused, adapters, windDown, stakePool, operator] = expectConstr(vault, 0, 5);
  if (!Array.isArray(adapters?.list)) throw new Error("Settings value: expected a list");
  return {
    depositsPaused: expectBool(paused),
    adapters: adapters.list.map((entry) => {
      const [hash, cap] = expectConstr(entry, 0, 2);
      return { adapterHash: expectBytes(hash), cap: expectInt(cap) };
    }),
    windDown: expectBool(windDown),
    stakePool: expectBytes(stakePool),
    operator: decodeCredential(operator),
  };
}

/** Plutus `Credential`: `Constr 0 [hash]` a key, `Constr 1 [hash]` a script. */
export function decodeCredential(value: PlutusJson | undefined): Credential {
  const kind = constrIndex(value) === 0 ? "key" : "script";
  const [hash] = expectConstr(value, kind === "key" ? 0 : 1, 1);
  return { kind, hash: expectBytes(hash) };
}

/** Plutus `Option`: `Constr 0 [x]` is Some(x), `Constr 1 []` is None. */
function decodeOption(value: PlutusJson | undefined): PlutusJson | null {
  return constrIndex(value) === 0 ? (value?.fields?.[0] ?? null) : null;
}

/** Decode the Settings UTxO's inline datum. */
export function decodeSettings(datumCbor: string): {
  state: SettingsState;
  datum: SettingsDatum;
} {
  const json = deserializeDatum<PlutusJson>(datumCbor);
  const [current, next, nextApply] = json.fields ?? [];
  const currentValue = decodeStoredSettings(current);
  const nextValue = decodeOption(next);
  const nextApplyValue = decodeOption(nextApply);
  const pending =
    nextValue && nextApplyValue?.int !== undefined
      ? { next: decodeStoredSettings(nextValue), applyAfter: Number(nextApplyValue.int) }
      : null;
  return {
    state: { current: currentValue, pending },
    datum: {
      current: storedSettingsData(currentValue),
      next: pending ? storedSettingsData(pending.next) : null,
      nextApply: pending ? pending.applyAfter : null,
    },
  };
}

/** The payment key hash behind a change address. */
function paymentKeyHash(address: string): string {
  const { pubKeyHash } = deserializeAddress(address);
  if (!pubKeyHash) throw new Error("The wallet's change address has no payment key");
  return pubKeyHash;
}

export type SettingsInput = {
  /**
   * Reads chain state (UTxOs, protocol parameters, cost models) and submits.
   * Give the wallet the same provider object (see `ChainProvider`).
   */
  provider: ChainProvider;
  /** The wallet that pays, signs, and holds the key that may change Settings. */
  wallet: TxWallet;
  /**
   * "preview", "preprod", "mainnet", or a devnet's `customNetwork(...)` (see
   * `resolveNetwork` in ./node.ts). Its slot clock turns the propose/apply
   * validity ranges into slots, and the local evaluator runs the scripts on it.
   */
  network: NetworkInput;
};

/**
 * Build the transaction that launches a new Settings instance owned by the
 * wallet's key: it spends a wallet UTxO as the one-shot seed, mints the settings
 * NFT and locks it with `initial`. Returns the built, UNSIGNED transaction
 * (`await built.sign()` then `await built.submit()`) and the deployment to
 * persist once it is submitted.
 */
export async function launchSettings(
  input: SettingsInput & {
    applyDelay?: number;
    initial: VaultSettings;
    /** The one-shot seed to spend; defaults to the wallet's first UTxO. */
    seed?: { txHash: string; outputIndex: number };
  },
): Promise<{ built: BuiltTx; deployment: SettingsDeployment }> {
  const builder = new TxBuilder({ network: input.network, provider: input.provider });
  const { utxos, changeAddress } = await builder.readPayer(input.wallet);
  const want = input.seed;
  const seed =
    want === undefined
      ? utxos[0]
      : utxos.find((u) => u.txHash === want.txHash && u.outputIndex === want.outputIndex);
  if (seed === undefined) throw new Error(want === undefined ? "No UTxOs found in wallet" : "Seed UTxO not in wallet");

  const authKeyHash = paymentKeyHash(changeAddress);
  const deployment: SettingsDeployment = {
    seedUtxo: { txHash: seed.txHash, outputIndex: seed.outputIndex },
    authKeyHash,
    applyDelay: input.applyDelay ?? 0,
  };

  const parts = launchParts({
    script: settingsScriptFor(deployment),
    seedUtxo: toMeshUtxo(seed),
    datum: {
      current: storedSettingsData(input.initial),
      next: null,
      nextApply: null,
    },
    applyAuth: { kind: "key", hash: authKeyHash },
    networkId: networkConfig(input.network).networkId === 1 ? 1 : 0,
  });
  const funded = await fundSettingsOutput(parts, input.provider);
  const built = await builder.build(funded, { payer: input.wallet });
  return { built, deployment };
}

/**
 * Lift the Settings output to the minimum its datum needs. The library
 * launches it with a fixed 1.5 ADA and copies the input value on propose
 * and apply, but `VaultSettings` grows with the adapter list, and a
 * proposal holds two values. The validator allows the lovelace to grow.
 */
export async function fundSettingsOutput(
  parts: PartEntry[],
  fetcher: IFetcher,
): Promise<PartEntry[]> {
  const params = await fetcher.fetchProtocolParameters(Number.NaN); // NaN = latest
  return parts.map((part) => {
    if (!part || Array.isArray(part)) return part;
    const p = part as Exclude<PartEntry, readonly PartEntry[] | false | null | undefined>;
    if (p.kind !== "output" || p.label !== "settings") return p;
    const required = minCoin(p, params);
    if (BigInt(p.output.amount.coin ?? "0") >= required) return p;
    return {
      ...p,
      output: { ...p.output, amount: { ...p.output.amount, coin: required.toString() } },
    };
  });
}

/** A launched Settings instance: read it, propose a change, apply it. */
export class VaultSettingsInstance {
  readonly ref: SettingsRef;
  private readonly input: SettingsInput;
  private readonly deployment: SettingsDeployment;
  private readonly builder: TxBuilder;

  constructor(input: SettingsInput & { deployment: SettingsDeployment }) {
    this.input = input;
    this.deployment = input.deployment;
    this.ref = settingsRefFor(input.deployment, networkConfig(input.network).networkId);
    this.builder = new TxBuilder({ network: input.network, provider: input.provider });
  }

  /** The Settings UTxO and its decoded datum. */
  async fetch(): Promise<{ utxo: UTxO; state: SettingsState; datum: SettingsDatum }> {
    const utxo = await findSettingsUtxo(this.input.provider, this.ref);
    if (utxo === undefined) {
      throw new Error(
        `Settings UTxO not found at ${this.ref.address}. ` +
          "Launch it first (`just settings-init`).",
      );
    }
    return { utxo, ...decodeSettings(utxo.output.plutusData!) };
  }

  /** The current value and any pending proposal. */
  async read(): Promise<SettingsState> {
    return (await this.fetch()).state;
  }

  /**
   * Build the transaction that proposes `next`, valid from `now` (default: the
   * chain's). Returns the built, UNSIGNED transaction and the earliest time
   * (POSIX ms) it can be applied.
   */
  async propose(
    next: VaultSettings,
    now?: number,
    /** Validity window length (ms); the earliest apply is its end. */
    ttlMs: number = PROPOSE_TTL_MS,
  ): Promise<{ built: BuiltTx; applyAfter: number }> {
    const validFrom = now ?? (await chainTime(this.input.provider));
    const { utxo, datum } = await this.fetch();
    const timing = {
      validFrom,
      applyDelay: this.deployment.applyDelay,
      ttlMs,
    };
    const parts = proposeParts({
      ...timing,
      script: settingsScriptFor(this.deployment),
      settingsUtxo: utxo,
      datum,
      newValue: storedSettingsData(next),
      proposeAuth: { kind: "key", hash: this.deployment.authKeyHash },
    });
    const funded = await fundSettingsOutput(parts, this.input.provider);
    const built = await this.builder.build(funded, { payer: this.input.wallet });
    return { built, applyAfter: proposalTiming(timing).nextApply };
  }

  /**
   * Build the transaction that makes the pending proposal current, valid from
   * `now` (default: the chain's). Fails if there is none, or if that time has
   * not reached its `applyAfter`. Returns the built, UNSIGNED transaction.
   */
  async apply(now?: number): Promise<BuiltTx> {
    const validFrom = now ?? (await chainTime(this.input.provider));
    const { utxo, datum } = await this.fetch();
    const parts = applyParts({
      script: settingsScriptFor(this.deployment),
      settingsUtxo: utxo,
      datum,
      validFrom,
      applyAuth: { kind: "key", hash: this.deployment.authKeyHash },
    });
    const funded = await fundSettingsOutput(parts, this.input.provider);
    return this.builder.build(funded, { payer: this.input.wallet });
  }
}
