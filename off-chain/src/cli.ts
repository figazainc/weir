// Vault CLI, for testnet end-to-end testing: one command per transaction,
// plus read-only views. Each command signs with a role's wallet
// (`MNEMONIC_<ROLE>`, falling back to `MNEMONIC`; `--as <role>` picks
// another). What it deploys is saved in `deployment.<network>.json`.
//
//   npx tsx src/cli.ts help
//   npx tsx src/cli.ts <command> [args] [--as <role>] [--dry-run] [--expect-fail]

import { parseArgs } from "node:util";

import { hasBundledBlueprint } from "./blueprint.js";
import { loadEnv, waitUntil } from "./node.js";
import { VaultSettingsInstance } from "./settings.js";
import { adminCommands } from "./cli/admin.js";
import { type Command } from "./cli/command.js";
import {
  connect,
  describeError,
  type GlobalOptions,
  iso,
  NotSubmitted,
  requireSettings,
  submit,
  txInput,
} from "./cli/context.js";
import { inspectCommands } from "./cli/inspect.js";
import { vaultCommands } from "./cli/vault.js";
import { walletNew } from "./cli/wallet-new.js";

/** Propose `deposits_paused = paused`, wait out the delay, apply. */
const setPaused = (paused: boolean): Command => ({
  name: paused ? "pause" : "unpause",
  usage: "",
  summary: `${paused ? "Pause" : "Unpause"} deposits and deployments: propose, wait, apply.`,
  role: "admin",
  async run(ctx) {
    const settings = new VaultSettingsInstance({
      ...txInput(ctx),
      deployment: requireSettings(ctx),
    });
    const state = await settings.read();
    let applyAfter: number;
    if (state.pending?.next.depositsPaused === paused) {
      applyAfter = state.pending.applyAfter;
    } else {
      if (state.current.depositsPaused === paused && state.pending === null) {
        console.log(`Already deposits_paused = ${paused}.`);
        return;
      }
      const proposal = await settings.propose({ ...state.current, depositsPaused: paused });
      await submit(ctx, proposal.built, `propose deposits_paused = ${paused}`);
      applyAfter = proposal.applyAfter;
    }
    console.log(`Waiting until ${iso(applyAfter)}…`);
    await waitUntil(ctx.provider, applyAfter);
    await submit(ctx, await settings.apply(), `apply deposits_paused = ${paused}`);
  },
});

const COMMANDS: Command[] = [
  ...inspectCommands,
  ...adminCommands,
  setPaused(true),
  setPaused(false),
  ...vaultCommands,
];

const GLOBAL = {
  as: { type: "string" },
  deployment: { type: "string" },
  "dry-run": { type: "boolean" },
  "expect-fail": { type: "boolean" },
  verbose: { type: "boolean" },
  help: { type: "boolean" },
} as const;

function help(): void {
  console.log(`Usage: cli <command> [args] [options]

Global options:
  --as <role>          sign with MNEMONIC_<ROLE> (else MNEMONIC)
  --deployment <file>  default deployment.<network>.json
  --dry-run            build and evaluate, do not submit
  --expect-fail        succeed only if the transaction is rejected; never submits
  --verbose            full error output

Commands (default role in brackets):`);
  for (const c of COMMANDS) {
    console.log(`  ${c.name} ${c.usage}`.trimEnd());
    console.log(`      ${c.summary} [${c.role}]`);
  }
  console.log("  wallet-new\n      Generate a test wallet into .env.local as MNEMONIC (no chain needed).");
  if (!hasBundledBlueprint()) console.log("\nNo blueprint bundled: run `just build` first.");
}

async function main(): Promise<number> {
  const [name, ...rest] = process.argv.slice(2);
  if (name === undefined || name === "help" || name === "--help") {
    help();
    return 0;
  }
  if (name === "wallet-new") {
    await walletNew();
    return 0;
  }
  const command = COMMANDS.find((c) => c.name === name);
  if (command === undefined) {
    console.error(`Unknown command "${name}". Run: cli help`);
    return 2;
  }
  const { values, positionals } = parseArgs({
    args: rest,
    options: { ...GLOBAL, ...(command.options ?? {}) },
    allowPositionals: true,
  });
  if (values.help === true) {
    console.log(`${command.name} ${command.usage}\n  ${command.summary}`);
    return 0;
  }
  const opts: GlobalOptions = {
    as: values.as as string | undefined,
    deployment: values.deployment as string | undefined,
    dryRun: values["dry-run"] === true,
    expectFail: values["expect-fail"] === true,
    verbose: values.verbose === true,
  };

  loadEnv(); // Load the dotenv files, so roles are visible.
  try {
    const ctx = await connect(opts, command.role);
    await command.run(ctx, positionals, values);
  } catch (error) {
    if (error instanceof NotSubmitted) {
      if (!opts.expectFail) return 0;
      console.error("UNEXPECTED: the transaction was accepted (not submitted).");
      return 1;
    }
    if (opts.expectFail) {
      console.log(`Rejected as expected:\n  ${describeError(error, opts.verbose)}`);
      return 0;
    }
    console.error(describeError(error, opts.verbose));
    return 1;
  }
  if (opts.expectFail) {
    console.error("UNEXPECTED: the command succeeded.");
    return 1;
  }
  return 0;
}

main().then(
  (code) => process.exit(code),
  (error) => {
    console.error(describeError(error, true));
    process.exit(1);
  },
);
