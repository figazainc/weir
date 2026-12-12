import { deserializeAddress } from "@meshsdk/core";

import { bundledBlueprint, hasBundledBlueprint } from "./blueprint.js";
import {
  type ChainEnv,
  createSettingsFromEnv,
  createWalletFromEnv,
  DEPLOYMENT_FILE,
  loadDeployment,
  loadEnv,
  resolveNetwork,
  saveDeployment,
  topupOnDevnet,
  waitForTx,
  waitUntil,
} from "./node.js";
import { launchSettings, type VaultSettings } from "./settings.js";

// Runnable entry point for `just dev` / `npm start` and the Settings commands.
// It submits real transactions when the required environment variables are
// present, and degrades to guidance otherwise.
//
//   npm start                                              # status
//   npx tsx src/cli.ts settings-init <stakePoolHex> [delayMs]
//   npx tsx src/cli.ts pause | unpause                     # deposits_paused

function printBlueprint(): void {
  if (!hasBundledBlueprint()) {
    console.log("No blueprint bundled.");
    console.log("Build the on-chain component first:  just -f ../on-chain/Justfile build");
    return;
  }
  const titles = bundledBlueprint!.validators.map((v) => v.title);
  console.log(`Bundled blueprint: ${titles.length} validator(s)`);
  for (const title of titles) console.log(`  ${title}`);
}

function describe(settings: VaultSettings): string {
  return [
    `deposits_paused = ${settings.depositsPaused}`,
    `wind_down = ${settings.windDown}`,
    `stake_pool = ${settings.stakePool}`,
    `adapters = ${settings.adapters.length}`,
  ].join(", ");
}

async function printStatus(): Promise<void> {
  printBlueprint();
  console.log("");

  const env = loadEnv();
  if (!env.ok) {
    console.log("To submit transactions, set the following (see .env.example):");
    for (const key of env.missing) console.log(`  - ${key}`);
    return;
  }

  const deployment = loadDeployment();
  if (deployment === null) {
    console.log("Environment ready. No Settings instance yet; launch one with:");
    console.log("  npx tsx src/cli.ts settings-init <stakePoolHex>");
    return;
  }
  const { settings } = await createSettingsFromEnv({ env: env.env, deployment });
  try {
    const state = await settings.read();
    console.log(`Settings: ${describe(state.current)}`);
    if (state.pending) {
      const at = new Date(state.pending.applyAfter).toISOString();
      console.log(`  pending (apply after ${at}): ${describe(state.pending.next)}`);
    }
  } catch (err) {
    console.log(err instanceof Error ? err.message : String(err));
  }
}

function requireEnv(): ChainEnv {
  const env = loadEnv();
  if (!env.ok) {
    throw new Error(
      `Missing required configuration: ${env.missing.join(", ")}. See .env.example.`,
    );
  }
  return env.env;
}

async function connect() {
  const env = requireEnv();
  const deployment = loadDeployment();
  if (deployment === null) {
    throw new Error(
      `No Settings instance (${DEPLOYMENT_FILE} missing). Launch one first: ` +
        "npx tsx src/cli.ts settings-init <stakePoolHex>",
    );
  }
  return createSettingsFromEnv({ env, deployment });
}

async function settingsInit(stakePool: string, applyDelay: number): Promise<void> {
  const env = requireEnv();
  const { wallet, provider } = await createWalletFromEnv(env);

  // On a local devnet, top the wallet up from the faucet so a fresh wallet has
  // funds + collateral. Amount is in ADA. No-op (and not needed) on Blockfrost.
  const address = await wallet.getChangeAddress();
  if (await topupOnDevnet(provider, address, "10000")) {
    console.log(`Funded ${address.slice(0, 20)}… from the devnet faucet.`);
  }

  const initial: VaultSettings = {
    depositsPaused: false,
    adapters: [],
    windDown: false,
    stakePool,
    // The admin wallet fills deposit orders until Settings names another.
    operator: { kind: "key", hash: deserializeAddress(address).pubKeyHash },
  };
  const { built, deployment } = await launchSettings({
    provider,
    wallet,
    network: await resolveNetwork(env, provider),
    applyDelay,
    initial,
  });
  await built.sign();
  await built.submit();
  const { txHash } = built;
  await waitForTx(provider, txHash, address);
  saveDeployment(deployment);

  console.log(`Settings launched: ${describe(initial)}.`);
  console.log(`  tx: ${txHash}`);
  console.log(`  saved to ${DEPLOYMENT_FILE}.`);
}

async function setDepositsPaused(paused: boolean): Promise<void> {
  const { settings, provider, wallet } = await connect();
  const address = await wallet.getChangeAddress();

  // The settings validator rejects a proposal that doesn't change the value.
  const state = await settings.read();
  if (state.current.depositsPaused === paused && state.pending === null) {
    console.log(`Already deposits_paused = ${paused}; nothing to do.`);
    return;
  }

  let applyAfter: number;
  if (state.pending?.next.depositsPaused === paused) {
    applyAfter = state.pending.applyAfter;
    console.log(`deposits_paused = ${paused} is already proposed; applying it.`);
  } else {
    const next = { ...state.current, depositsPaused: paused };
    const proposal = await settings.propose(next);
    await proposal.built.sign();
    await proposal.built.submit();
    const proposeTx = proposal.built.txHash;
    console.log(`Proposed deposits_paused = ${paused}.`);
    console.log(`  tx: ${proposeTx}`);
    await waitForTx(provider, proposeTx, address);
    applyAfter = proposal.applyAfter;
  }

  console.log(`Waiting until ${new Date(applyAfter).toISOString()} to apply it…`);
  await waitUntil(provider, applyAfter);

  const apply = await settings.apply();
  await apply.sign();
  await apply.submit();
  const applyTx = apply.txHash;
  await waitForTx(provider, applyTx, address);
  console.log(`Applied: deposits_paused = ${paused}.`);
  console.log(`  tx: ${applyTx}`);
}

const POOL_ID_HEX = /^[0-9a-f]{56}$/;

async function main(): Promise<void> {
  const [command, ...args] = process.argv.slice(2);

  switch (command) {
    case undefined:
    case "status":
      await printStatus();
      break;
    case "settings-init": {
      const stakePool = (args[0] ?? "").toLowerCase();
      const delay = Number(args[1] ?? "0");
      if (!POOL_ID_HEX.test(stakePool) || !Number.isSafeInteger(delay) || delay < 0) {
        throw new Error("usage: settings-init <stakePoolHex (56 hex chars)> [applyDelayMs]");
      }
      await settingsInit(stakePool, delay);
      break;
    }
    case "pause":
      await setDepositsPaused(true);
      break;
    case "unpause":
      await setDepositsPaused(false);
      break;
    default:
      throw new Error(
        `Unknown command "${command}". Use: status | settings-init | pause | unpause`,
      );
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
