import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";

import { MeshWallet } from "@meshsdk/core";

import { loadEnv } from "../node.js";

// The file `wallet-new` writes the mnemonic to: gitignored, read by loadEnv.
const SECRETS_FILE = ".env.local";
const FAUCET_URL = "https://docs.cardano.org/cardano-testnets/tools/faucet";

/**
 * Generate a throwaway 24-word test wallet and save its mnemonic to
 * .env.local as MNEMONIC. Refuses if a MNEMONIC is already configured, so an
 * existing (possibly funded) wallet is never replaced. Never prints the
 * mnemonic. Needs no chain connection.
 */
export async function walletNew(): Promise<void> {
  loadEnv();
  if ((process.env.MNEMONIC ?? "").trim()) {
    throw new Error(
      "A MNEMONIC is already set (environment, .env.local or .env); not replacing it. " +
        "Run `just cli wallets` to see its address.",
    );
  }
  const words = MeshWallet.brew(false, 256) as string[];
  const line = `MNEMONIC=${words.join(" ")}\n`;
  if (existsSync(SECRETS_FILE)) {
    const existing = readFileSync(SECRETS_FILE, "utf8");
    appendFileSync(SECRETS_FILE, (existing.endsWith("\n") || existing === "" ? "" : "\n") + line);
  } else {
    writeFileSync(SECRETS_FILE, line, { mode: 0o600 });
  }
  const wallet = new MeshWallet({ networkId: 0, key: { type: "mnemonic", words } });
  await wallet.init();
  console.log(`New test wallet saved to off-chain/${SECRETS_FILE} (gitignored).`);
  console.log(`  address (preview and preprod): ${await wallet.getChangeAddress()}`);
  console.log(`Fund it from the faucet: ${FAUCET_URL}`);
}
