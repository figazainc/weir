import type { UTxO } from "@meshsdk/core";

import { type QueueEntry, type Tranche, type VaultState, yieldSeniorShare } from "../vault.js";
import type { ClientMove, DemoStore, DemoVault, Explanation } from "./store.js";

// The demo server's bookkeeping, kept free of the chain so it can be unit
// tested: who owns what, how a result is split, and what a trade means.

export const ADA = 1_000_000n;

export class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}


export const lovelaceIn = (u: UTxO) =>
  BigInt(u.output.amount.find((a) => a.unit === "lovelace")?.quantity ?? "0");


export function moveFor(vault: DemoVault, txHash: string) {
  return vault.moves.find((m) => m.txHash === txHash);
}

export function requestMoveFor(vault: DemoVault, e: QueueEntry) {
  return vault.moves.find(
    (m) =>
      m.kind === "request" &&
      m.status === "placed" &&
      m.owner === e.owner &&
      m.amount === e.shares &&
      m.tranche === e.tranche &&
      m.insertedAt === e.insertedAt,
  );
}

/**
 * Book a filled order as its owner's investment. An order whose
 * confirmation the server missed is booked now, from the chain.
 */
export function bookFill(
  vault: DemoVault,
  order: { txHash: string; owner: string; tranche: Tranche; amount: bigint },
  shares: bigint,
): void {
  let move = moveFor(vault, order.txHash);
  if (move === undefined) {
    move = { owner: order.owner, tranche: order.tranche, kind: "order", amount: order.amount, txHash: order.txHash, status: "placed" };
    vault.moves.push(move);
  }
  move.status = "filled";
  move.shares = shares;
}

export type Book = Pick<VaultState, "seniorShares" | "seniorValue" | "juniorShares" | "juniorValue">;

/**
 * Mark paid requests, with what each got: `amounts` when the builder says,
 * else the entry's shares at the price of `book`, the book it was paid on.
 */
export function markPaid(vault: DemoVault, paid: QueueEntry[], book: Book, amounts?: bigint[]) {
  paid.forEach((e, i) => {
    // A request whose confirmation the server missed (a restart, say) is booked now, from the chain.
    let move = requestMoveFor(vault, e);
    if (move === undefined) {
      move = { owner: e.owner, tranche: e.tranche, kind: "request", amount: e.shares, txHash: "", status: "placed", insertedAt: e.insertedAt };
      vault.moves.push(move);
    }
    move.status = "paid";
    const [shares, value] =
      e.tranche === "senior" ? [book.seniorShares, book.seniorValue] : [book.juniorShares, book.juniorValue];
    move.payout = amounts?.[i] ?? (shares === 0n ? 0n : (e.shares * value) / shares);
  });
}

/** Who an address is, for the dashboard and the explanations. */
export function nameOf(vault: DemoVault, address: string, wallet?: string): string | undefined {
  if (address === wallet) return "Your wallet";
  if (address === vault.sponsor) return "Sponsor";
  return vault.clients.find((c) => c.address === address)?.name;
}

// ## Explanations: what a result does to each tranche (spec *Yield split*, *Recall*)

export const adaText = (lovelace: bigint) =>
  `${(Number(lovelace) / 1e6).toLocaleString("en-US", { maximumFractionDigits: 2 })} ADA`;
export const priceOf = (value: bigint, shares: bigint) => (shares === 0n ? 1 : Number(value) / Number(shares));
export const pctText = (part: bigint, whole: bigint) =>
  whole === 0n ? "0%" : `${((Number(part) / Number(whole)) * 100).toFixed(1)}%`;

/** How the vault books `result` (a gain, or a loss when negative) on book `s`. */
export function bookResult(s: VaultState, result: bigint, bonusBps: bigint) {
  if (result >= 0n) {
    const weigh = (shares: bigint, value: bigint) => (shares === 0n ? 0n : value);
    let wS = weigh(s.seniorShares, s.seniorValue);
    let wJ = weigh(s.juniorShares, s.juniorValue);
    if (wS + wJ === 0n) [wS, wJ] = [s.seniorShares, s.juniorShares];
    const proRata = wS + wJ === 0n ? 0n : (result * wS) / (wS + wJ);
    const senior = yieldSeniorShare(s, result, bonusBps);
    const junior = result - senior;
    const lines = [
      `A gain of ${adaText(result)} is split by the vault's yield script.`,
      `Pro-rata by tranche value, seniors hold ${pctText(wS, wS + wJ)} of the book, so their share would be ${adaText(proRata)}.`,
      `Juniors take the first loss, so ${Number(bonusBps) / 100}% of the seniors' share (${adaText(proRata - senior)}) moves to them as a bonus.`,
      `Result: seniors +${adaText(senior)}, juniors +${adaText(junior)}.`,
    ];
    return { senior, junior, lines };
  }
  const loss = -result;
  const junior = loss < s.juniorValue ? loss : s.juniorValue;
  const senior = loss - junior;
  const lines = [
    `A loss of ${adaText(loss)}.`,
    senior === 0n
      ? `Juniors absorb losses first: they lose ${adaText(junior)} of their ${adaText(s.juniorValue)} buffer, and seniors are untouched.`
      : `Juniors absorb losses first: their whole ${adaText(junior)} buffer is wiped out.`,
    ...(senior === 0n ? [] : [`Only then do seniors lose the remaining ${adaText(senior)}.`]),
  ];
  return { senior: -senior, junior: -junior, lines };
}

export function trancheTable(s: VaultState, dSenior: bigint, dJunior: bigint): Explanation["table"] {
  return [
    {
      tranche: "senior",
      before: s.seniorValue,
      after: s.seniorValue + dSenior,
      priceBefore: priceOf(s.seniorValue, s.seniorShares),
      priceAfter: priceOf(s.seniorValue + dSenior, s.seniorShares),
    },
    {
      tranche: "junior",
      before: s.juniorValue,
      after: s.juniorValue + dJunior,
      priceBefore: priceOf(s.juniorValue, s.juniorShares),
      priceAfter: priceOf(s.juniorValue + dJunior, s.juniorShares),
    },
  ];
}


export type TradeBody = {
  kind?: string;
  tranche?: Tranche;
  amountAda?: number;
  shares?: string;
  order?: { txHash: string; outputIndex: number };
};

/** A wallet the builders can pay from; it lists plain UTxOs. */
export type Payer = { getChangeAddress(): Promise<string>; getUtxos(): Promise<UTxO[]>; getNetworkId(): Promise<number> };

export const trancheOf = (t: unknown): Tranche => {
  if (t !== "senior" && t !== "junior") throw new HttpError(400, "Pick a tranche.");
  return t;
};

/** The log's action and detail for a trade, checking its inputs before anything is built. */
export function describeTrade(who: string, body: TradeBody): { action: string; detail: string } {
  switch (body.kind) {
    case "order": {
      const amount = Number(body.amountAda ?? 0);
      if (!(amount > 0)) throw new HttpError(400, "Enter an amount.");
      return { action: "Subscribe", detail: `${who}: ${amount.toLocaleString("en-US")} ADA into ${trancheOf(body.tranche)}` };
    }
    case "request": {
      const shares = BigInt(body.shares ?? "0");
      if (shares <= 0n) throw new HttpError(400, "Enter a number of units.");
      return {
        action: "Redeem",
        detail: `${who}: ${(Number(shares) / 1e6).toLocaleString("en-US")} ${trancheOf(body.tranche)} units`,
      };
    }
    case "cancel":
      if (body.order === undefined) throw new HttpError(400, "Which order?");
      return { action: "Cancel order", detail: who };
    default:
      throw new HttpError(400, `Unknown transaction "${body.kind}".`);
  }
}


/** Bring a store written by an older demo up to date. */
export function migrateStore(store: DemoStore): DemoStore {
  if (store.vault !== undefined) {
    // Stores from before client wallets held clients as labels: drop them.
    store.vault.clients = (store.vault.clients ?? []).filter((c) => typeof c.address === "string");
    store.vault.moves = (store.vault.moves ?? []).filter((m) => typeof m.owner === "string");
  }
  for (const e of store.log) if (e.actor === "bank") e.actor = "sponsor";
  // Stores from before logSince: start the log at the current fund's first publish step.
  if (store.logSince === undefined && store.vault !== undefined) {
    store.logSince = store.log.find((e) => e.action === "Publish contracts" && e.detail?.startsWith("1/"))?.at;
  }
  return store;
}

export const refKey = (u: { txHash: string; outputIndex: number }) => `${u.txHash}#${u.outputIndex}`;

/**
 * The UTxOs a signer may spend: not ones its own submitted transactions
 * spent, and not the vault's seed while the vault is not yet created.
 */
export function freeUtxos(utxos: UTxO[], spent: Set<string>, seed?: { txHash: string; outputIndex: number }): UTxO[] {
  return utxos.filter((u) => {
    const key = refKey(u.input);
    return !spent.has(key) && (seed === undefined || key !== refKey(seed));
  });
}

/** The vault's seed: the largest UTxO, if it covers the sponsor lock plus 20 ADA for fees and deposits. */
export function pickSeed(utxos: UTxO[], sponsorLock: bigint): UTxO | undefined {
  const largest = [...utxos].sort((a, b) => (lovelaceIn(b) > lovelaceIn(a) ? 1 : lovelaceIn(b) < lovelaceIn(a) ? -1 : 0))[0];
  return largest !== undefined && lovelaceIn(largest) >= sponsorLock + 20n * ADA ? largest : undefined;
}

/**
 * A new client: a checked name and the next unused account of the test
 * wallet's mnemonic. `taken` is every client, including ones whose wallet is
 * still being created.
 */
export function newClient(
  taken: { id: number; name: string }[],
  nextAccount: number | undefined,
  rawName: unknown,
): { id: number; name: string } {
  const name = String(rawName ?? "").trim().slice(0, 40);
  if (name === "") throw new HttpError(400, "Enter the client's name.");
  if (taken.some((c) => c.name.toLowerCase() === name.toLowerCase()))
    throw new HttpError(409, `${name} is already a client.`);
  const used = Math.max(0, ...taken.map((c) => c.id));
  return { id: Math.max(nextAccount ?? 1, used + 1), name };
}

/** Test ADA the test wallet can send, keeping 50 ADA back for its own fees. */
export function checkCanSend(
  available: bigint,
  lovelace: bigint,
  testAddress: string,
  network = "preprod",
): void {
  if (available < lovelace + 50n * ADA)
    throw new HttpError(
      409,
      `The test wallet has only ${adaText(available)}, not enough to send ${adaText(lovelace)}. ` +
        `Refill it from the ${network} faucet: ${testAddress}`,
    );
}

export type TranchePosition = {
  units: bigint;
  queued: bigint;
  value: bigint;
  invested: bigint;
  pendingIn: bigint;
  paidOut: bigint;
  yield: bigint;
};

/**
 * One holder's position in a tranche: the units they hold on chain, their
 * open orders and queued requests (found by owner address), and their cost
 * basis and payouts from the moves booked for that address.
 */
export function positionIn(
  tranche: Tranche,
  holder: {
    address: string;
    units: bigint;
    moves: ClientMove[];
    orders: { owner: string; tranche: Tranche; amount: bigint }[];
    queue: { owner: string; shares: bigint }[];
    price: number;
  },
): TranchePosition {
  const { address, units, price } = holder;
  const mine = holder.moves.filter((m) => m.owner === address && m.tranche === tranche);
  const sum = (f: (m: ClientMove) => bigint) => mine.reduce((total, m) => total + f(m), 0n);
  const invested = sum((m) => (m.kind === "order" && m.status === "filled" ? m.amount : 0n));
  const paidOut = sum((m) => (m.kind === "request" && m.status === "paid" ? (m.payout ?? 0n) : 0n));
  const pendingIn = holder.orders
    .filter((o) => o.owner === address && o.tranche === tranche)
    .reduce((total, o) => total + o.amount, 0n);
  const queued = holder.queue.filter((n) => n.owner === address).reduce((total, n) => total + n.shares, 0n);
  const value = BigInt(Math.floor(Number(units) * price));
  const queuedValue = BigInt(Math.floor(Number(queued) * price));
  return { units, queued, value, invested, pendingIn, paidOut, yield: value + queuedValue + paidOut - invested };
}
