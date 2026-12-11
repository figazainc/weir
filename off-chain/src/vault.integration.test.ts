import { existsSync } from "node:fs";
import { inspect } from "node:util";

import { config as loadDotenv } from "dotenv";
import { type BuiltTx, MeshWallet, YaciProvider } from "@meshsdk/core";
import { describe, expect, it } from "vitest";

import { bundledBlueprint } from "./blueprint.js";
import { resolveNetwork, waitForTx, waitUntil } from "./node.js";
import {
  admitNodes,
  createVault,
  depositToVault,
  payableFrom,
  LOVELACE,
  readQueue,
  readVault,
  registerVault,
  requestWithdrawal,
  settleQueue,
  SHARE_TOKEN,
  type VaultConfig,
  vaultScripts,
} from "./vault.js";

// Lifecycle stages 1, 3 and 4 (docs/lifecycle.txt) on a Yaci devnet:
// register the vault's withdraw-0 credential, Create with a 100 ADA
// sponsor lock, deposit 300 junior and 1,000 senior, see a 700 senior
// deposit rejected by the 20% junior floor, request two seniors and a
// junior (unlinked nodes), admit them, settle the seniors in one batch,
// then the junior.
// Runs only with INDEXER_URL set and a bundled blueprint; skips
// otherwise.

for (const path of ["../.env", ".env.local", ".env"]) {
  if (existsSync(path)) loadDotenv({ path, override: false });
}

const indexerUrl = (process.env.INDEXER_URL ?? "").trim();
const adminUrl = (
  process.env.YACI_ADMIN_URL ?? "http://localhost:10000"
).trim();
const canRun = indexerUrl !== "" && bundledBlueprint !== null;

const ADA = 1_000_000n;

async function submit(built: BuiltTx, provider: YaciProvider): Promise<void> {
  await built.sign();
  try {
    await built.submit();
  } catch (error) {
    // Surface the ledger's reason, which Mesh keeps in the error's cause.
    console.error(inspect(error, { depth: 8 }));
    throw error;
  }
  await waitForTx(provider, built.txHash);
}

async function fundedWallet(provider: YaciProvider, ada: string[]) {
  const brewed = MeshWallet.brew();
  const words = Array.isArray(brewed) ? brewed : String(brewed).split(" ");
  const wallet = new MeshWallet({
    networkId: 0,
    fetcher: provider,
    submitter: provider,
    key: { type: "mnemonic", words },
  });
  await wallet.init();
  const address = await wallet.getChangeAddress();
  // The faucet refuses concurrent top-ups (test files run in parallel): retry.
  for (const amount of ada) {
    for (let attempt = 1; ; attempt++) {
      try {
        await provider.addressTopup(address, amount);
        break;
      } catch (error) {
        if (attempt === 10) throw error;
        await new Promise((r) => setTimeout(r, 2000));
      }
    }
  }
  for (
    let i = 0;
    (await provider.fetchAddressUTxOs(address)).length < ada.length;
    i++
  ) {
    if (i > 60) throw new Error("faucet top-up not seen");
    await new Promise((r) => setTimeout(r, 1000));
  }
  return { wallet, words, address };
}

(canRun ? describe : describe.skip)("Vault on a Yaci devnet", () => {
  it("creates, takes deposits, and enforces the junior floor", async () => {
    const provider = new YaciProvider(indexerUrl, adminUrl);
    // The sponsor's UTxOs include the seed; the depositor pays everything else,
    // so no transaction before Create can spend the seed.
    const sponsor = await fundedWallet(provider, ["10", "500"]);
    const depositor = await fundedWallet(provider, ["10", "5000"]);
    const network = await resolveNetwork(
      {
        network: "preview",
        networkId: 0,
        provider: { kind: "yaci", url: indexerUrl, adminUrl },
        mnemonic: depositor.words,
      },
      provider,
    );

    const seed = (await provider.fetchAddressUTxOs(sponsor.address)).find(
      (u) =>
        u.output.amount.find((a) => a.unit === "lovelace")?.quantity ===
        "500000000",
    );
    expect(seed, "the 500 ADA sponsor UTxO").toBeDefined();
    const config: VaultConfig = {
      seed: {
        txHash: seed!.input.txHash,
        outputIndex: seed!.input.outputIndex,
      },
      params: {
        asset: LOVELACE,
        minJuniorBps: 2_000n,
        juniorBonusBps: 2_000n,
        minReserveBps: 3_000n,
        yieldScript: "ff".repeat(28),
        adapters: [],
        settings: null,
        maturity: BigInt(Date.now() + 86_400_000),
        juniorNotice: 0n,
        maxValidityWidth: 60_000n,
        admitDelay: 0n,
      },
      stakePool: "33".repeat(28),
    };
    const scripts = vaultScripts(bundledBlueprint!, config, 0);
    const asDepositor = { provider, wallet: depositor.wallet, network };
    const asSponsor = { provider, wallet: sponsor.wallet, network };

    await submit(await registerVault(asDepositor, scripts), provider);

    await submit(
      await createVault({
        ...asSponsor,
        scripts,
        config,
        sponsor: sponsor.address,
        sponsorLock: 100n * ADA,
      }),
      provider,
    );
    const created = (await readVault(provider, scripts, 0))!.state;
    expect(created.juniorValue).toBe(100n * ADA);
    expect(created.sponsorLocked).toBe(100n * ADA);
    expect(created.minUtxo).toBeGreaterThan(0n);

    const deposit = (tranche: "senior" | "junior", ada: bigint) =>
      depositToVault({
        ...asDepositor,
        scripts,
        params: config.params,
        tranche,
        amount: ada * ADA,
      });

    const junior = await deposit("junior", 300n);
    expect(junior.shares).toBe(300n * ADA);
    await submit(junior.built, provider);

    const senior = await deposit("senior", 1_000n);
    await submit(senior.built, provider);

    const state = (await readVault(provider, scripts, 0))!.state;
    expect(state).toMatchObject({
      seniorShares: 1_000n * ADA,
      seniorValue: 1_000n * ADA,
      juniorShares: 400n * ADA,
      juniorValue: 400n * ADA,
      sponsorLocked: 100n * ADA,
    });
    const seniorUnit = scripts.vaultHash + SHARE_TOKEN.senior;
    const held = (await provider.fetchAddressUTxOs(depositor.address))
      .flatMap((u) => u.output.amount)
      .filter((a) => a.unit === seniorUnit)
      .reduce((sum, a) => sum + BigInt(a.quantity), 0n);
    expect(held).toBe(senior.shares);

    // 400 / 2,100 = 19% < 20%: the validator rejects it at evaluation.
    await expect(deposit("senior", 700n)).rejects.toThrow();

    // Payouts go to a fresh, unfunded address so they are easy to count.
    const payee = await (
      await fundedWallet(provider, [])
    ).wallet.getChangeAddress();
    const request = async (tranche: "senior" | "junior", ada: bigint) => {
      // Any depositor UTxO can seed the node's key; it is spent.
      const seed = (await provider.fetchAddressUTxOs(depositor.address))[0]!;
      const { built, entry, key } = await requestWithdrawal({
        ...asDepositor,
        scripts,
        params: config.params,
        tranche,
        shares: ada * ADA,
        owner: payee,
        seed,
      });
      await submit(built, provider);
      return { ...entry, key };
    };
    const s0 = await request("senior", 200n);
    const s1 = await request("senior", 100n);
    const j0 = await request("junior", 50n);
    const view = async (tranche: "senior" | "junior") => {
      const q = await readQueue(provider, scripts, tranche, 0);
      return {
        linked: q.linked.map((n) => n.key),
        unlinked: q.unlinked.map((n) => n.key),
      };
    };
    // Requests join as unlinked nodes; nothing is linked or payable yet.
    expect(await view("senior")).toEqual({
      linked: [],
      unlinked: [s0.key, s1.key],
    });
    expect(await view("junior")).toEqual({ linked: [], unlinked: [j0.key] });

    const admitted = await admitNodes({
      ...asDepositor,
      scripts,
      tranche: "senior",
    });
    expect(admitted.keys).toEqual([s0.key, s1.key]);
    await submit(admitted.built, provider);
    const juniorAdmit = await admitNodes({
      ...asDepositor,
      scripts,
      tranche: "junior",
    });
    await submit(juniorAdmit.built, provider);
    expect(await view("senior")).toEqual({
      linked: [s0.key, s1.key],
      unlinked: [],
    });
    expect(await view("junior")).toEqual({ linked: [j0.key], unlinked: [] });

    // A node is payable once `inserted_at + admit_delay` has passed;
    // `inserted_at` is the request's validity upper bound.
    await waitUntil(provider, payableFrom(config.params, s1));
    const settleOpts = { ...asDepositor, scripts, params: config.params };
    const seniors = await settleQueue(settleOpts);
    expect(seniors.paid.map((e) => e.shares)).toEqual([200n * ADA, 100n * ADA]);
    expect(seniors.paid.every((e) => e.tranche === "senior")).toBe(true);
    expect(seniors.amounts).toEqual([200n * ADA, 100n * ADA]);
    await submit(seniors.built, provider);

    await waitUntil(provider, payableFrom(config.params, j0));
    const juniors = await settleQueue(settleOpts);
    expect(juniors.paid.map((e) => e.tranche)).toEqual(["junior"]);
    await submit(juniors.built, provider);

    const settled = (await readVault(provider, scripts, 0))!.state;
    expect(settled).toMatchObject({
      seniorShares: 700n * ADA,
      seniorValue: 700n * ADA,
      juniorShares: 350n * ADA,
      juniorValue: 350n * ADA,
    });
    expect(await view("senior")).toEqual({ linked: [], unlinked: [] });
    expect(await view("junior")).toEqual({ linked: [], unlinked: [] });
    const received = (await provider.fetchAddressUTxOs(payee))
      .map((u) =>
        BigInt(u.output.amount.find((a) => a.unit === "lovelace")!.quantity),
      )
      .sort((a, b) => (a < b ? -1 : 1));
    expect(received).toEqual([
      50n * ADA + j0.minUtxo,
      100n * ADA + s1.minUtxo,
      200n * ADA + s0.minUtxo,
    ]);
  }, 600_000);
});
