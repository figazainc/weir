import { existsSync } from "node:fs";

import { config as loadDotenv } from "dotenv";
import { type BuiltTx, MeshWallet, YaciProvider } from "@meshsdk/core";
import { describe, expect, it } from "vitest";

import { bundledBlueprint } from "./blueprint.js";
import { resolveNetwork, waitForTx } from "./node.js";
import {
  createVault,
  depositToVault,
  LOVELACE,
  readVault,
  registerVault,
  SHARE_TOKEN,
  type VaultConfig,
  vaultScripts,
} from "./vault.js";

// Lifecycle stage 1 (docs/lifecycle.txt) on a Yaci devnet: register the
// vault's withdraw-0 credential, Create with a 100 ADA sponsor lock,
// deposit 300 junior and 1,000 senior, then see a 700 senior deposit
// rejected by the 20% junior floor. Runs only with INDEXER_URL set and a
// bundled blueprint; skips otherwise.

for (const path of ["../.env", ".env.local", ".env"]) {
  if (existsSync(path)) loadDotenv({ path, override: false });
}

const indexerUrl = (process.env.INDEXER_URL ?? "").trim();
const adminUrl = (process.env.YACI_ADMIN_URL ?? "http://localhost:10000").trim();
const canRun = indexerUrl !== "" && bundledBlueprint !== null;

const ADA = 1_000_000n;

async function submit(built: BuiltTx, provider: YaciProvider): Promise<void> {
  await built.sign();
  await built.submit();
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
  for (let i = 0; (await provider.fetchAddressUTxOs(address)).length < ada.length; i++) {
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
      (u) => u.output.amount.find((a) => a.unit === "lovelace")?.quantity === "500000000",
    );
    expect(seed, "the 500 ADA sponsor UTxO").toBeDefined();
    const config: VaultConfig = {
      seed: { txHash: seed!.input.txHash, outputIndex: seed!.input.outputIndex },
      params: {
        asset: LOVELACE,
        minJuniorBps: 2_000n,
        juniorBonusBps: 2_000n,
        minReserveBps: 3_000n,
        yieldScript: "ff".repeat(28),
        settings: null,
        maturity: BigInt(Date.now() + 86_400_000),
        minRequest: 10n * ADA,
        juniorNotice: 0n,
        maxValidityWidth: 600_000n,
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
      depositToVault({ ...asDepositor, scripts, params: config.params, tranche, amount: ada * ADA });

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
  }, 600_000);
});
