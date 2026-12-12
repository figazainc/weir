// TEST ONLY. Off-chain side of the fake lending protocol
// (`on-chain/validators/fake_lending.ak`) and its adapter, for devnet
// and testnet. Never allow-list them on mainnet: the admin can mint
// receipts and set the pool's books at will.

import {
  type BuiltTx,
  deserializeDatum,
  mConStr0,
  mConStr1,
  mConStr2,
  mint,
  output,
  type PartEntry,
  type PlutusScript,
  resolveScriptHash,
  serializePlutusScript,
  spend,
  stringToHex,
  TxBuilder,
  type UTxO,
  withdrawal,
} from "@meshsdk/core";
import { applyParamsToScript } from "@meshsdk/core";
import { authorizationParts } from "@contracts-library/meshjs";

import { type Blueprint, findValidator, LANGUAGE_VERSION } from "./blueprint.js";
import { type SettingsInput } from "./settings.js";
import { adapterCallData, type AssetId, type OffChainAdapter } from "./vault.js";

export const POOL_TOKEN = stringToHex("pool");
export const RECEIPT_TOKEN = stringToHex("receipt");

/** On-chain `PoolState`. */
export type PoolState = { receipts: bigint; claim: bigint; minUtxo: bigint };

const poolStateData = (p: PoolState) =>
  mConStr0([p.receipts, p.claim, p.minUtxo]);

const VOID = mConStr0([]);

/** Receipts minted for supplying `amount` (on-chain `receipts_for`). */
export const receiptsFor = (p: PoolState, amount: bigint): bigint =>
  p.receipts === 0n ? amount : (amount * p.receipts) / p.claim;

/** Lovelace paid for `receipts` (on-chain `value_of`). */
export const valueOf = (p: PoolState, receipts: bigint): bigint =>
  (receipts * p.claim) / p.receipts;

export type FakeLending = {
  pool: PlutusScript;
  poolHash: string;
  poolAddress: string;
  adapter: PlutusScript;
  adapterHash: string;
  /** The receipt token, for the vault's `AdapterEntry`. */
  receipt: AssetId;
};

function applied(blueprint: Blueprint, title: string, params: unknown[]) {
  const code = applyParamsToScript(
    findValidator(blueprint, title),
    params as never,
    "Mesh",
  );
  return { code, version: LANGUAGE_VERSION } as PlutusScript;
}

/** The pool for `adminKeyHash`, and its adapter. */
export function fakeLending(
  blueprint: Blueprint,
  adminKeyHash: string,
  networkId: number,
): FakeLending {
  const pool = applied(blueprint, "fake_lending.spend", [adminKeyHash]);
  const poolHash = resolveScriptHash(pool.code, pool.version);
  const adapter = applied(blueprint, "fake_adapter.withdraw", [poolHash]);
  return {
    pool,
    poolHash,
    poolAddress: serializePlutusScript(pool, undefined, networkId).address,
    adapter,
    adapterHash: resolveScriptHash(adapter.code, adapter.version),
    receipt: { policyId: poolHash, assetName: RECEIPT_TOKEN },
  };
}

/** The pool UTxO and its state. */
export async function readPool(
  provider: SettingsInput["provider"],
  fake: FakeLending,
): Promise<{ utxo: UTxO; state: PoolState }> {
  const [utxo] = await provider.fetchAddressUTxOs(
    fake.poolAddress,
    fake.poolHash + POOL_TOKEN,
  );
  if (utxo === undefined) throw new Error("Fake pool not found");
  const json = deserializeDatum<{ fields: { int: bigint | number }[] }>(
    utxo.output.plutusData!,
  );
  const [receipts, claim, minUtxo] = json.fields.map((f) => BigInt(f.int));
  return { utxo, state: { receipts: receipts!, claim: claim!, minUtxo: minUtxo! } };
}

const lovelaceOf = (utxo: UTxO) =>
  BigInt(utxo.output.amount.find((a) => a.unit === "lovelace")?.quantity ?? 0);

const poolOutput = (fake: FakeLending, state: PoolState, lovelace: bigint) =>
  output({
    address: fake.poolAddress,
    value: { lovelace, [fake.poolHash + POOL_TOKEN]: 1n },
    datum: { type: "inline", data: poolStateData(state) },
  });

/** Create the pool, empty. The wallet must be the admin. */
export async function launchPool(
  input: SettingsInput & { fake: FakeLending; adminKeyHash: string },
  minUtxo = 2_000_000n,
): Promise<BuiltTx> {
  const builder = new TxBuilder({
    network: input.network,
    provider: input.provider,
  });
  return builder.build(
    [
      mint.plutus({
        script: input.fake.pool,
        redeemer: { data: VOID },
        assets: { [POOL_TOKEN]: 1n },
      }),
      poolOutput(input.fake, { receipts: 0n, claim: 0n, minUtxo }, minUtxo),
      ...authorizationParts({ kind: "key", hash: input.adminKeyHash }, undefined),
    ],
    { payer: input.wallet },
  );
}

/**
 * Admin: set the pool's `claim` and liquid lovelace. Lower the
 * liquidity to force a shortage, lower `claim` to force a loss, raise
 * both to pay a gain.
 */
export async function adjustPool(
  input: SettingsInput & {
    fake: FakeLending;
    adminKeyHash: string;
    claim: bigint;
    liquid: bigint;
  },
): Promise<BuiltTx> {
  const { utxo, state } = await readPool(input.provider, input.fake);
  const builder = new TxBuilder({
    network: input.network,
    provider: input.provider,
  });
  return builder.build(
    [
      spend.plutus({
        utxo,
        script: input.fake.pool,
        redeemer: { data: mConStr2([]) },
      }),
      poolOutput(
        input.fake,
        { ...state, claim: input.claim },
        state.minUtxo + input.liquid,
      ),
      ...authorizationParts({ kind: "key", hash: input.adminKeyHash }, undefined),
    ],
    { payer: input.wallet },
  );
}

/** The vault-side adapter for this pool. */
export function fakeAdapter(
  provider: SettingsInput["provider"],
  fake: FakeLending,
): OffChainAdapter {
  const adapterRun = (vaultHash: string, action: Parameters<typeof adapterCallData>[1]) =>
    withdrawal.plutus({
      script: fake.adapter,
      redeemer: { data: adapterCallData(vaultHash, action) },
      amount: 0n,
    });
  return {
    hash: fake.adapterHash,
    async quoteSupply(amount) {
      return receiptsFor((await readPool(provider, fake)).state, amount);
    },
    async quoteRedeem(receipts) {
      return valueOf((await readPool(provider, fake)).state, receipts);
    },
    async supplyParts(vaultHash, amount, receipts): Promise<PartEntry[]> {
      const { utxo, state } = await readPool(provider, fake);
      const minted = receiptsFor(state, amount);
      return [
        spend.plutus({ utxo, script: fake.pool, redeemer: { data: mConStr0([]) } }),
        mint.plutus({
          script: fake.pool,
          redeemer: { data: VOID },
          assets: { [RECEIPT_TOKEN]: minted },
        }),
        poolOutput(
          fake,
          {
            ...state,
            receipts: state.receipts + minted,
            claim: state.claim + amount,
          },
          lovelaceOf(utxo) + amount,
        ),
        adapterRun(vaultHash, { kind: "supply", amount, receipts }),
      ];
    },
    async redeemParts(vaultHash, receipts, amount): Promise<PartEntry[]> {
      const { utxo, state } = await readPool(provider, fake);
      const paid = valueOf(state, receipts);
      return [
        spend.plutus({ utxo, script: fake.pool, redeemer: { data: mConStr1([]) } }),
        mint.plutus({
          script: fake.pool,
          redeemer: { data: VOID },
          assets: { [RECEIPT_TOKEN]: -receipts },
        }),
        poolOutput(
          fake,
          {
            ...state,
            receipts: state.receipts - receipts,
            claim: state.claim - paid,
          },
          lovelaceOf(utxo) - paid,
        ),
        adapterRun(vaultHash, { kind: "redeem", receipts, amount }),
      ];
    },
  };
}
