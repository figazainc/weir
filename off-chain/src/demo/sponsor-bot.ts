import { appendFileSync, existsSync, readFileSync } from "node:fs";

import { config as loadDotenv } from "dotenv";
import { MeshWallet } from "@meshsdk/core";

// A headless stand-in for the sponsor's browser wallet, for rehearsing the
// demo without a browser. It drives the demo server's API exactly as the
// dashboard does: the server builds, this wallet signs.
//
//   npx tsx src/demo/sponsor-bot.ts address
//   npx tsx src/demo/sponsor-bot.ts setup '{"sponsorLockAda":100}'
//   npx tsx src/demo/sponsor-bot.ts tx '{"kind":"order","client":"Ana Pereira","amountAda":200}'
//
// Its mnemonic is HEADLESS_DEMO_MNEMONIC in .env.local, created on first use.

const SERVER = process.env.DEMO_URL ?? "http://localhost:8787";
for (const path of [".env.local", ".env"]) if (existsSync(path)) loadDotenv({ path, override: false });

let words = (process.env.HEADLESS_DEMO_MNEMONIC ?? "").trim();
if (!words) {
  words = (MeshWallet.brew(false, 256) as string[]).join(" ");
  const existing = existsSync(".env.local") ? readFileSync(".env.local", "utf8") : "";
  appendFileSync(".env.local", `${existing.endsWith("\n") || existing === "" ? "" : "\n"}HEADLESS_DEMO_MNEMONIC=${words}\n`);
}
const wallet = new MeshWallet({ networkId: 0, key: { type: "mnemonic", words: words.split(/\s+/) } });
await wallet.init();
const address = await wallet.getChangeAddress();

async function api(path: string, body?: unknown) {
  const res = await fetch(`${SERVER}/api/${path}`, body === undefined ? {} : {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const json = (await res.json()) as Record<string, unknown>;
  if (!res.ok) throw new Error(String(json.error ?? res.status));
  return json;
}

/** The wallet as a browser would send it, its UTxOs read through the server's chain view. */
async function snapshot() {
  const info = await fetch(`https://preview.koios.rest/api/v1/address_utxos`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ _addresses: [address], _extended: true }),
  }).then((r) => r.json() as Promise<KoiosUtxo[]>);
  const utxos = info.map((u) => ({
    input: { txHash: u.tx_hash, outputIndex: u.tx_index },
    output: {
      address,
      amount: [
        { unit: "lovelace", quantity: u.value },
        ...(u.asset_list ?? []).map((a) => ({ unit: a.policy_id + a.asset_name, quantity: a.quantity })),
      ],
    },
  }));
  return { address, utxos };
}

type KoiosUtxo = {
  tx_hash: string;
  tx_index: number;
  value: string;
  asset_list?: { policy_id: string; asset_name: string; quantity: string }[];
};

const [command, arg] = process.argv.slice(2);
const body = arg ? (JSON.parse(arg) as Record<string, unknown>) : {};
switch (command) {
  case "address":
    console.log(address);
    break;
  case "wallet":
    console.log(await api("wallet", { wallet: await snapshot() }));
    break;
  case "setup":
    console.log(await api("vault/setup", { wallet: await snapshot(), form: body }));
    break;
  case "tx": {
    const built = await api("sponsor/build", { ...body, wallet: await snapshot() });
    const witness = await wallet.signTx(String(built.tx), true, false);
    console.log(await api("sponsor/submit", { txHash: built.txHash, witness }));
    break;
  }
  default:
    console.log("usage: sponsor-bot.ts address | wallet | setup <form json> | tx <body json>");
}
