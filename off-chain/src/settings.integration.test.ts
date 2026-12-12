import { existsSync } from "node:fs";

import { config as loadDotenv } from "dotenv";
import { MeshWallet, YaciProvider } from "@meshsdk/core";
import type { BuiltTx } from "@meshsdk/core";
import { describe, expect, it } from "vitest";

import { resolveNetwork, waitForTx, waitUntil } from "./node.js";
import { launchSettings, VaultSettingsInstance, type VaultSettings } from "./settings.js";

// Launch a VaultSettings instance on a Yaci devnet, pause deposits through
// propose + apply, and read it back. Runs only when INDEXER_URL is set
// (devnet `just test` or `just dev`); skips otherwise. The Settings
// validator is precompiled in @contracts-library/meshjs, so no blueprint
// is needed.

for (const path of ["../.env", ".env.local", ".env"]) {
  if (existsSync(path)) loadDotenv({ path, override: false });
}

const indexerUrl = (process.env.INDEXER_URL ?? "").trim();
const adminUrl = (process.env.YACI_ADMIN_URL ?? "http://localhost:10000").trim();

async function signAndSubmit(built: BuiltTx): Promise<string> {
  await built.sign();
  await built.submit();
  return built.txHash;
}

const initial: VaultSettings = {
  depositsPaused: false,
  adapters: [],
  windDown: false,
  stakePool: "33".repeat(28),
  operator: { kind: "key", hash: "44".repeat(28) },
};

(indexerUrl !== "" ? describe : describe.skip)("VaultSettings on a Yaci devnet", () => {
  it("launches, then pauses deposits after propose + apply", async () => {
    const provider = new YaciProvider(indexerUrl, adminUrl);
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

    // Yaci tops up in ADA. A small UTxO for collateral, a large one to spend.
    await provider.addressTopup(address, "10");
    await provider.addressTopup(address, "10000");
    for (let i = 0; (await provider.fetchAddressUTxOs(address)).length < 2; i++) {
      if (i > 60) throw new Error("faucet top-up not seen");
      await new Promise((r) => setTimeout(r, 1000));
    }

    const network = await resolveNetwork(
      {
        network: "preview",
        networkId: 0,
        provider: { kind: "yaci", url: indexerUrl, adminUrl },
        mnemonic: words,
      },
      provider,
    );
    const input = { provider, wallet, network };

    const launch = await launchSettings({ ...input, applyDelay: 0, initial });
    await waitForTx(provider, await signAndSubmit(launch.built));
    const settings = new VaultSettingsInstance({ ...input, deployment: launch.deployment });
    expect(await settings.read()).toEqual({ current: initial, pending: null });

    const paused = { ...initial, depositsPaused: true };
    // A short window: the earliest apply is its end.
    const proposal = await settings.propose(paused, undefined, 20_000);
    await waitForTx(provider, await signAndSubmit(proposal.built));
    expect((await settings.read()).pending?.next).toEqual(paused);

    await waitUntil(provider, proposal.applyAfter);
    await waitForTx(provider, await signAndSubmit(await settings.apply()));
    expect(await settings.read()).toEqual({ current: paused, pending: null });
  }, 600_000);
});
