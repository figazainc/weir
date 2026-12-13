import { existsSync, readFileSync, writeFileSync } from "node:fs";

import type { OutRef, ScriptName, Tranche, VaultConfig } from "../vault.js";

// The demo's memory between restarts: which vault the dashboard shows,
// where its scripts were published, and the sponsor's client labels. The
// chain stays the source of truth for balances; this only holds what the
// chain cannot tell us (which client an order was for, and the log).

export type LogEntry = {
  id: number;
  at: number;
  /** Who signed: the connected sponsor wallet, or our operator key. */
  actor: "sponsor" | "operator";
  action: string;
  detail?: string;
  txHash?: string;
  status: "pending" | "confirmed" | "failed";
  error?: string;
  /** A plain-language account of what the transaction did to each tranche. */
  explain?: Explanation;
};

export type Explanation = {
  title: string;
  lines: string[];
  /** Per tranche: book value (lovelace) and price (lovelace per unit, as a float). */
  table?: { tranche: string; before: bigint; after: bigint; priceBefore: number; priceAfter: number }[];
};

export type Client = { name: string; tranche: Tranche };

export type ClientMove = {
  client: string;
  tranche: Tranche;
  kind: "order" | "request";
  /** Lovelace for an order, shares for a request. */
  amount: bigint;
  /** Shares booked to the client once the order is filled. */
  shares?: bigint;
  txHash: string;
  status: "placed" | "filled" | "paid" | "cancelled";
  /** Request time of a withdrawal: how its queue node is matched. */
  insertedAt?: bigint;
  /** Lovelace paid out for a withdrawal. */
  payout?: bigint;
};

export type DemoVault = {
  config: VaultConfig;
  /** Bech32 address of the sponsor wallet that sponsors the vault. */
  sponsor: string;
  sponsorLock: bigint;
  /** Reference UTxOs of the published scripts. */
  refs: Partial<Record<ScriptName, OutRef>>;
  phase: "publishing" | "ready" | "live" | "failed";
  createTx?: string;
  /** The sponsor's clients: mock names, each in one tranche. */
  clients: Client[];
  moves: ClientMove[];
};

export type DemoStore = {
  vault?: DemoVault;
  log: LogEntry[];
  /** The dashboard shows only log entries from here on: the current fund's. */
  logSince?: number;
};

// JSON with bigints: written as {"$n": "123"}.
const replacer = (_key: string, value: unknown) =>
  typeof value === "bigint" ? { $n: value.toString() } : value;
const reviver = (_key: string, value: unknown) =>
  value !== null &&
  typeof value === "object" &&
  "$n" in value &&
  Object.keys(value).length === 1
    ? BigInt((value as { $n: string }).$n)
    : value;

export function loadStore(path: string): DemoStore {
  if (!existsSync(path)) return { log: [] };
  return JSON.parse(readFileSync(path, "utf8"), reviver) as DemoStore;
}

export function saveStore(path: string, store: DemoStore): void {
  writeFileSync(path, JSON.stringify(store, replacer, 2));
}

/** JSON for the browser: bigints as decimal strings. */
export const toWire = (value: unknown): string =>
  JSON.stringify(value, (_k, v) => (typeof v === "bigint" ? v.toString() : v));
