import { existsSync } from "node:fs";
import { inspect } from "node:util";

import { config as loadDotenv } from "dotenv";
import {
  type BuiltTx,
  certificate,
  deserializeAddress,
  deserializePoolId,
  TxBuilder,
  MeshWallet,
  YaciProvider,
} from "@meshsdk/core";
import { describe, expect, it } from "vitest";

import { bundledBlueprint } from "./blueprint.js";
import { resolveNetwork, waitForTx, waitUntil } from "./node.js";
import { chainTime } from "./settings.js";
import {
  adjustPool,
  fakeAdapter,
  fakeLending,
  launchPool,
} from "./fake_lending.js";
import {
  admitNodes,
  closeVault,
  deployToAdapter,
  recallFromAdapter,
  cancelOrder,
  createVault,
  fillOrders,
  placeOrder,
  readOrders,
  payableFrom,
  PUBLISH_BATCHES,
  publishedReferences,
  publishScripts,
  type VaultScripts,
  withReferences,
  LOVELACE,
  readQueue,
  readVault,
  registerVault,
  releaseSponsorLock,
  requestWithdrawal,
  settleQueue,
  SHARE_TOKEN,
  type VaultConfig,
  vaultScripts,
  windDownVault,
  alreadyRegistered,
  registerVaultSkipping,
  stakeRewardAddress,
  yieldScriptHash,
} from "./vault.js";

// Lifecycle stages 1, 3 and 4 (docs/lifecycle.txt) on a Yaci devnet:
// register the vault's withdraw-0 credential, Create with a 100 ADA
// sponsor lock, deposit 300 junior and 1,000 senior (orders the
// operator fills), see a 700 senior fill rejected by the 20% junior
// floor and its order cancelled, request two seniors and a junior
// (unlinked nodes), admit them, pay the seniors in one Fill, then
// settle the junior.
// Runs only with INDEXER_URL set and a bundled blueprint; skips
// otherwise.

for (const path of ["../.env", ".env.local", ".env"]) {
  if (existsSync(path)) loadDotenv({ path, override: false });
}

const indexerUrl = (process.env.INDEXER_URL ?? "").trim();
/** Yaci DevKit's default pool (yaci-devkit docs, *Default Pool ID*). */
const DEVNET_POOL = deserializePoolId(
  "pool1wvqhvyrgwch4jq9aa84hc8q4kzvyq2z3xr6mpafkqmx9wce39zy",
);
const adminUrl = (
  process.env.YACI_ADMIN_URL ?? "http://localhost:10000"
).trim();
const canRun = indexerUrl !== "" && bundledBlueprint !== null;

const ADA = 1_000_000n;

/**
 * Validity window for devnet transactions. Requests and proposals
 * record its end as their time, so tests wait about this long.
 */
const TTL_MS = 20_000;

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

type DepositInput = Parameters<typeof fillOrders>[0];

/**
 * Publish every script as a reference UTxO and use them from there,
 * so no transaction carries a script inline.
 */
async function useReferences(
  input: Pick<DepositInput, "provider" | "wallet" | "network">,
  scripts: VaultScripts,
): Promise<VaultScripts> {
  let refs = {};
  for (const names of PUBLISH_BATCHES) {
    const built = await publishScripts(input, scripts, names);
    await submit(built, input.provider as YaciProvider);
    refs = {
      ...refs,
      ...(await publishedReferences(input.provider, built.txHash, names)),
    };
  }
  return withReferences(scripts, refs);
}

const register = registerVaultSkipping;

/** Place an order and fill it as the operator (the same wallet). */
async function deposit(
  input: DepositInput,
  tranche: "senior" | "junior",
  amount: bigint,
) {
  const placed = await placeOrder({ ...input, tranche, amount });
  await submit(placed.built, input.provider as YaciProvider);
  const { built, filled, paid } = await fillOrders(input);
  return { built, shares: filled[0]!.shares, paid };
}

const keyOf = (address: string) => ({
  kind: "key" as const,
  hash: deserializeAddress(address).pubKeyHash,
});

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
        minReserveBps: 3_000n,
        yieldScript: "",
        adapters: [],
        settings: null,
        maturity: BigInt(Date.now() + 86_400_000),
        juniorNotice: 0n,
        maxValidityWidth: 60_000n,
        admitDelay: 0n,
        operator: keyOf(depositor.address),
        fillBatch: 3n,
        maxDeployedEntries: 1n,
      },
      stakePool: DEVNET_POOL,
      juniorBonusBps: 2_000n,
    };
    config.params.yieldScript = yieldScriptHash(
      bundledBlueprint!,
      config.juniorBonusBps,
    );
    const asDepositor = { provider, wallet: depositor.wallet, network, ttlMs: TTL_MS };
    const scripts = await useReferences(
      asDepositor,
      vaultScripts(bundledBlueprint!, config, 0),
    );
    const asSponsor = { provider, wallet: sponsor.wallet, network, ttlMs: TTL_MS };

    await register(asDepositor, scripts);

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
    // Create registered `vault_stake` and delegated it to the pool.
    expect(created.stakeDeposit).toBeGreaterThan(0n);
    const account = await provider.fetchAccountInfo(
      stakeRewardAddress(scripts, 0),
    );
    expect(account.poolId).toBeDefined();

    const fillOpts = { ...asDepositor, scripts, params: config.params };
    const junior = await deposit(fillOpts, "junior", 300n * ADA);
    expect(junior.shares).toBe(300n * ADA);
    await submit(junior.built, provider);

    const senior = await deposit(fillOpts, "senior", 1_000n * ADA);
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

    // 400 / 2,100 = 19% < 20%: the validator rejects the fill at
    // evaluation. The order stays until its owner cancels it.
    await expect(deposit(fillOpts, "senior", 700n * ADA)).rejects.toThrow();
    const [left] = await readOrders(provider, scripts, config.params, 0);
    expect(left!.amount).toBe(700n * ADA);
    await submit(
      await cancelOrder({ ...asDepositor, scripts, item: left! }),
      provider,
    );
    expect(await readOrders(provider, scripts, config.params, 0)).toEqual([]);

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
    // A 10 ADA junior Fill must also pay both payable seniors.
    const settleOpts = { ...asDepositor, scripts, params: config.params };
    const seniors = await deposit(fillOpts, "junior", 10n * ADA);
    expect(seniors.paid.map((e) => e.shares)).toEqual([200n * ADA, 100n * ADA]);
    expect(seniors.paid.every((e) => e.tranche === "senior")).toBe(true);
    await submit(seniors.built, provider);

    await waitUntil(provider, payableFrom(config.params, j0));
    const juniors = await settleQueue(settleOpts);
    expect(juniors.paid.map((e) => e.tranche)).toEqual(["junior"]);
    await submit(juniors.built, provider);

    const settled = (await readVault(provider, scripts, 0))!.state;
    expect(settled).toMatchObject({
      seniorShares: 700n * ADA,
      seniorValue: 700n * ADA,
      juniorShares: 360n * ADA,
      juniorValue: 360n * ADA,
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

  // Stage 10 (docs/lifecycle.txt): wind-down at maturity, Release, the
  // sponsor exits as a junior, then Close.
  it("winds down at maturity, releases the lock and closes", async () => {
    const provider = new YaciProvider(indexerUrl, adminUrl);
    const sponsor = await fundedWallet(provider, ["10", "500"]);
    const depositor = await fundedWallet(provider, ["10", "1000"]);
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
    )!;
    const maturity = (await chainTime(provider)) + 60_000;
    const config: VaultConfig = {
      seed: { txHash: seed.input.txHash, outputIndex: seed.input.outputIndex },
      params: {
        asset: LOVELACE,
        minJuniorBps: 2_000n,
        minReserveBps: 3_000n,
        yieldScript: "",
        adapters: [],
        settings: null,
        maturity: BigInt(maturity),
        juniorNotice: 0n,
        maxValidityWidth: 60_000n,
        admitDelay: 0n,
        operator: keyOf(depositor.address),
        fillBatch: 3n,
        maxDeployedEntries: 1n,
      },
      stakePool: DEVNET_POOL,
      juniorBonusBps: 2_000n,
    };
    config.params.yieldScript = yieldScriptHash(
      bundledBlueprint!,
      config.juniorBonusBps,
    );
    const asDepositor = { provider, wallet: depositor.wallet, network, ttlMs: TTL_MS };
    const scripts = await useReferences(
      asDepositor,
      vaultScripts(bundledBlueprint!, config, 0),
    );
    const asSponsor = { provider, wallet: sponsor.wallet, network, ttlMs: TTL_MS };
    const opts = { ...asDepositor, scripts, params: config.params };

    // A third party registers `vault_stake` and `vault` first. That needs
    // no witness, so no script can stop it; Create must still work.
    await submit(
      await new TxBuilder({ network, provider }).build(
        [scripts.stakeHash, scripts.vaultHash].map((value) =>
          certificate.legacyStakeRegistration({
            stake: { type: "SCRIPT", value },
          }),
        ),
        { payer: depositor.wallet },
      ),
      provider,
    );
    // The ledger's rejection names what is already registered; rebuild.
    const rejected = async (built: BuiltTx) => {
      await built.sign();
      return built.submit().then(
        () => [],
        (error: unknown) => alreadyRegistered(error),
      );
    };
    // The yield script depends only on `junior_bonus_bps`, so an earlier
    // test may have registered it too.
    expect(
      (await rejected((await registerVault(asDepositor, scripts))!)).filter(
        (h) => h !== config.params.yieldScript,
      ),
    ).toEqual([scripts.vaultHash]);
    await register(asDepositor, scripts, [], [scripts.vaultHash]);
    const create = (stakeRegistered: boolean) =>
      createVault({
        ...asSponsor,
        scripts,
        config,
        sponsor: sponsor.address,
        sponsorLock: 50n * ADA,
        stakeRegistered,
      });
    expect(await rejected(await create(false))).toEqual([scripts.stakeHash]);
    await submit(await create(true), provider);
    // The deposit is not the sponsor's, so none is recorded.
    expect((await readVault(provider, scripts, 0))!.state.stakeDeposit).toBe(
      0n,
    );
    for (const [tranche, ada] of [["junior", 100n], ["senior", 200n]] as const) {
      const d = await deposit(opts, tranche, ada * ADA);
      await submit(d.built, provider);
    }

    const exit = async (
      who: typeof depositor,
      tranche: "senior" | "junior",
      ada: bigint,
    ) => {
      const seed = (await provider.fetchAddressUTxOs(who.address))[0]!;
      const { built, entry } = await requestWithdrawal({
        provider,
        wallet: who.wallet,
        ttlMs: TTL_MS,
        network,
        scripts,
        params: config.params,
        tranche,
        shares: ada * ADA,
        owner: who.address,
        seed,
      });
      await submit(built, provider);
      await submit(
        (await admitNodes({ ...asDepositor, scripts, tranche })).built,
        provider,
      );
      // Payable once its time (the request's upper bound) has passed.
      await waitUntil(provider, Number(entry.insertedAt) + 1_000);
      await submit((await settleQueue(opts)).built, provider);
    };
    await exit(depositor, "senior", 200n);

    // Release must wait for wind-down.
    await expect(releaseSponsorLock(opts)).rejects.toThrow();
    await waitUntil(provider, maturity + 1_000);
    await submit(await windDownVault(opts), provider);
    await expect(windDownVault(opts)).rejects.toThrow();
    await submit(await releaseSponsorLock(opts), provider);
    expect((await readVault(provider, scripts, 0))!.state).toMatchObject({
      woundDown: true,
      sponsorLocked: 0n,
      juniorShares: 150n * ADA,
    });

    await exit(depositor, "junior", 100n);
    // A claim remains (the sponsor's 50 shares): Close must fail.
    await expect(closeVault(opts)).rejects.toThrow();
    await exit(sponsor, "junior", 50n);

    const lovelaceAt = async (address: string) =>
      (await provider.fetchAddressUTxOs(address)).reduce(
        (sum, u) =>
          sum +
          BigInt(
            u.output.amount.find((a) => a.unit === "lovelace")?.quantity ?? "0",
          ),
        0n,
      );
    const { stakeDeposit } = (await readVault(provider, scripts, 0))!.state;
    const vaultLovelace = await lovelaceAt(scripts.address);
    const sponsorBefore = await lovelaceAt(sponsor.address);
    await submit(await closeVault(opts), provider);
    expect(await provider.fetchAddressUTxOs(scripts.address)).toEqual([]);
    // The depositor pays the fee; the sponsor gets every vault lovelace
    // back, plus any `vault_stake` deposit they paid (none here).
    expect((await lovelaceAt(sponsor.address)) - sponsorBefore).toBe(
      vaultLovelace + stakeDeposit,
    );
  }, 900_000);

  it("deploys, books a loss to junior first, and recalls to pay an exit", async () => {
    const provider = new YaciProvider(indexerUrl, adminUrl);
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
    const asDepositor = { provider, wallet: depositor.wallet, network, ttlMs: TTL_MS };
    const asSponsor = { provider, wallet: sponsor.wallet, network, ttlMs: TTL_MS };
    // The depositor also runs the fake pool (TEST ONLY).
    const admin = keyOf(depositor.address).hash;
    const fake = fakeLending(bundledBlueprint!, admin, 0);
    await submit(
      await launchPool({ ...asDepositor, fake, adminKeyHash: admin }),
      provider,
    );

    const seed = (await provider.fetchAddressUTxOs(sponsor.address)).find(
      (u) =>
        u.output.amount.find((a) => a.unit === "lovelace")?.quantity ===
        "500000000",
    )!;
    const config: VaultConfig = {
      seed: { txHash: seed.input.txHash, outputIndex: seed.input.outputIndex },
      params: {
        asset: LOVELACE,
        minJuniorBps: 2_000n,
        minReserveBps: 3_000n,
        yieldScript: yieldScriptHash(bundledBlueprint!, 2_000n),
        adapters: [
          { adapterHash: fake.adapterHash, receipt: fake.receipt, cap: 600n * ADA },
        ],
        settings: null,
        maturity: BigInt(Date.now() + 86_400_000),
        juniorNotice: 0n,
        maxValidityWidth: 60_000n,
        admitDelay: 0n,
        operator: keyOf(depositor.address),
        fillBatch: 3n,
        maxDeployedEntries: 1n,
      },
      stakePool: DEVNET_POOL,
      juniorBonusBps: 2_000n,
    };
    const scripts = await useReferences(
      asDepositor,
      vaultScripts(bundledBlueprint!, config, 0),
    );
    await register(asDepositor, scripts, [fake.adapterHash]);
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
    const opts = { ...asDepositor, scripts, params: config.params };
    await submit((await deposit(opts, "junior", 100n * ADA)).built, provider);
    await submit((await deposit(opts, "senior", 800n * ADA)).built, provider);

    // Reserve 1,000 -> 500; the 30% floor (300) holds.
    const adapter = fakeAdapter(provider, fake);
    const deployed = await deployToAdapter({ ...opts, adapter, amount: 500n * ADA });
    expect(deployed.receipts).toBe(500n * ADA);
    await submit(deployed.built, provider);
    expect((await readVault(provider, scripts, 0))!.state.deployed).toEqual([
      [fake.adapterHash, { principal: 500n * ADA, receipts: 500n * ADA }],
    ]);

    // A default at the pool: receipts are now worth 380.
    await submit(
      await adjustPool({
        ...asDepositor,
        fake,
        adminKeyHash: admin,
        claim: 380n * ADA,
        liquid: 500n * ADA,
      }),
      provider,
    );

    // A 600 senior exit: more than the 500 reserve, so Recall may run.
    const payee = await (await fundedWallet(provider, [])).wallet.getChangeAddress();
    const requestSeed = (await provider.fetchAddressUTxOs(depositor.address))[0]!;
    const { built: requested, entry } = await requestWithdrawal({
      ...opts,
      tranche: "senior",
      shares: 600n * ADA,
      owner: payee,
      seed: requestSeed,
    });
    await submit(requested, provider);
    await submit(
      (await admitNodes({ ...asDepositor, scripts, tranche: "senior" })).built,
      provider,
    );
    await waitUntil(provider, Number(entry.insertedAt) + 1_000);
    // Deploy is refused while an exit is payable.
    await expect(
      deployToAdapter({ ...opts, adapter, amount: 1n * ADA }),
    ).rejects.toThrow();

    const recalled = await recallFromAdapter({
      ...opts,
      adapter,
      juniorBonusBps: 2_000n,
    });
    expect(recalled.amount).toBe(380n * ADA);
    expect(recalled.gain).toBe(-120n * ADA);
    expect(recalled.paid.map((e) => e.shares)).toEqual([600n * ADA]);
    await submit(recalled.built, provider);

    // The 120 loss came out of junior (200 -> 80); senior paid 600 at par.
    expect((await readVault(provider, scripts, 0))!.state).toMatchObject({
      seniorShares: 200n * ADA,
      seniorValue: 200n * ADA,
      juniorShares: 200n * ADA,
      juniorValue: 80n * ADA,
      deployed: [],
    });
    const received = (await provider.fetchAddressUTxOs(payee))
      .flatMap((u) => u.output.amount)
      .filter((a) => a.unit === "lovelace")
      .reduce((sum, a) => sum + BigInt(a.quantity), 0n);
    expect(received).toBe(600n * ADA + entry.minUtxo);

    // The heaviest Recall: a gain through the yield script plus
    // `fill_batch` (3) payouts. Reserve 280 -> 90 after deploying 190.
    await submit(
      (await deployToAdapter({ ...opts, adapter, amount: 190n * ADA })).built,
      provider,
    );
    // The pool earns: 190 of receipts are now worth 250.
    await submit(
      await adjustPool({
        ...asDepositor,
        fake,
        adminKeyHash: admin,
        claim: 250n * ADA,
        liquid: 250n * ADA,
      }),
      provider,
    );
    let last = 0n;
    for (const shares of [100n, 50n, 40n]) {
      const seed = (await provider.fetchAddressUTxOs(depositor.address))[0]!;
      const made = await requestWithdrawal({
        ...opts,
        tranche: "senior",
        shares: shares * ADA,
        owner: payee,
        seed,
      });
      await submit(made.built, provider);
      last = made.entry.insertedAt;
    }
    await submit(
      (await admitNodes({ ...asDepositor, scripts, tranche: "senior" })).built,
      provider,
    );
    await waitUntil(provider, Number(last) + 1_000);
    // The head (100) exceeds the 90 reserve, so Recall may run.
    const heavy = await recallFromAdapter({
      ...opts,
      adapter,
      juniorBonusBps: 2_000n,
    });
    expect(heavy.gain).toBe(60n * ADA);
    expect(heavy.paid.map((e) => e.shares)).toEqual(
      [100n, 50n, 40n].map((x) => x * ADA),
    );
    await submit(heavy.built, provider);
    const after = (await readVault(provider, scripts, 0))!.state;
    expect(after.deployed).toEqual([]);
    expect(after.seniorShares).toBe(10n * ADA);
  }, 900_000);
});
