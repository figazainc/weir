import { existsSync, readFileSync, writeFileSync } from "node:fs";

import type { SettingsDeployment } from "../settings.js";
import type { OutRef, ScriptName, Tranche, VaultConfig } from "../vault.js";

// The demo's memory between restarts: which vault the dashboard shows,
// where its scripts were published, and its clients. The chain is the
// source of truth for balances: each client has its own wallet, so their
// holdings, orders and withdrawals are found by address. This only holds
// what the chain cannot tell us (names, cost basis, the log).

export type LogEntry = {
  id: number;
  at: number;
  /** Who signed: "operator" (the test wallet), a client's name, or "connected wallet". */
  actor: string;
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

/**
 * A mock client with a wallet of their own: account `account` of the test wallet's
 * mnemonic (MNEMONIC), so no extra secret is stored.
 */
export type Client = { id: number; name: string; address: string };

export type ClientMove = {
  /** The address that owns the order or request: how a move is tied to a holder. */
  owner: string;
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
  /** Bech32 address of the sponsor: the test wallet. */
  sponsor: string;
  sponsorLock: bigint;
  /** Reference UTxOs of the published scripts. */
  refs: Partial<Record<ScriptName, OutRef>>;
  phase: "publishing" | "ready" | "live" | "failed";
  createTx?: string;
  /** The vault's admin: a Settings instance the test wallet's key controls. */
  settings?: SettingsDeployment;
  /** Set once the Settings launch is confirmed; Create needs it. */
  settingsTx?: string;
  /** The fund's clients, each with their own wallet. */
  clients: Client[];
  moves: ClientMove[];
};

export type DemoStore = {
  vault?: DemoVault;
  log: LogEntry[];
  /** The dashboard shows only log entries from here on: the current fund's. */
  logSince?: number;
  /** The next MNEMONIC account to give a new client: every client gets a fresh wallet. */
  nextAccount?: number;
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
