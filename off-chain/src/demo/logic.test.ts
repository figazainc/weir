import type { UTxO } from "@meshsdk/core";
import { describe, expect, it } from "vitest";

import type { QueueEntry, VaultState } from "../vault.js";
import {
  ADA,
  bookFill,
  bookResult,
  checkCanSend,
  describeTrade,
  freeUtxos,
  HttpError,
  markPaid,
  migrateStore,
  nameOf,
  newClient,
  pickSeed,
  positionIn,
  requestMoveFor,
  trancheOf,
} from "./logic.js";
import type { ClientMove, DemoStore, DemoVault } from "./store.js";

const ANA = "addr_test1_ana";
const BRUNO = "addr_test1_bruno";
const TEST = "addr_test1_test";

function utxo(txHash: string, outputIndex: number, lovelace: bigint): UTxO {
  return {
    input: { txHash, outputIndex },
    output: { address: TEST, amount: [{ unit: "lovelace", quantity: lovelace.toString() }] },
  };
}

function vault(over: Partial<DemoVault> = {}): DemoVault {
  return {
    config: {} as DemoVault["config"],
    sponsor: TEST,
    sponsorLock: 100n * ADA,
    refs: {},
    phase: "live",
    clients: [
      { id: 1, name: "Ana", address: ANA },
      { id: 2, name: "Bruno", address: BRUNO },
    ],
    moves: [],
    ...over,
  };
}

function entry(owner: string, shares: bigint, insertedAt = 1_000n): QueueEntry {
  return { owner, tranche: "senior", shares, insertedAt, minUtxo: 2n * ADA } as QueueEntry;
}

/** The HTTP status an error carries, or undefined. */
function statusOf(fn: () => unknown): number | undefined {
  try {
    fn();
  } catch (error) {
    return error instanceof HttpError ? error.status : -1;
  }
  return undefined;
}

describe("migrateStore", () => {
  it("drops label-only clients and moves with no owner, and renames the bank", () => {
    const store = {
      vault: {
        ...vault(),
        clients: [{ name: "Old", tranche: "senior" }, { id: 1, name: "Ana", address: ANA }],
        moves: [
          { client: "Old", tranche: "senior", kind: "order", amount: 1n, txHash: "a", status: "placed" },
          { owner: ANA, tranche: "senior", kind: "order", amount: 2n, txHash: "b", status: "placed" },
        ],
      },
      log: [{ id: 1, at: 5, actor: "bank", action: "Subscribe", status: "confirmed" }],
      logSince: 0,
    } as unknown as DemoStore;
    const migrated = migrateStore(store);
    expect(migrated.vault!.clients).toEqual([{ id: 1, name: "Ana", address: ANA }]);
    expect(migrated.vault!.moves.map((m) => m.txHash)).toEqual(["b"]);
    expect(migrated.log[0]!.actor).toBe("sponsor");
  });

  it("starts the log at the current fund's first publish step when none is set", () => {
    const store: DemoStore = {
      vault: vault(),
      log: [
        { id: 3, at: 30, actor: "operator", action: "Publish contracts", detail: "2/5: x", status: "confirmed" },
        { id: 2, at: 20, actor: "operator", action: "Publish contracts", detail: "1/5: x", status: "confirmed" },
        { id: 1, at: 10, actor: "operator", action: "Fill orders", status: "confirmed" },
      ],
    };
    expect(migrateStore(store).logSince).toBe(20);
  });
});

describe("freeUtxos", () => {
  const coins = [utxo("a", 0, 5n * ADA), utxo("b", 0, 500n * ADA), utxo("c", 1, 9n * ADA)];

  it("leaves out coins our own transactions spent", () => {
    expect(freeUtxos(coins, new Set(["a#0"])).map((u) => u.input.txHash)).toEqual(["b", "c"]);
  });

  it("leaves out the vault's seed until Create", () => {
    expect(freeUtxos(coins, new Set(), { txHash: "b", outputIndex: 0 }).map((u) => u.input.txHash)).toEqual(["a", "c"]);
  });

  it("matches the seed by output index too", () => {
    expect(freeUtxos(coins, new Set(), { txHash: "c", outputIndex: 0 })).toHaveLength(3);
  });
});

describe("pickSeed", () => {
  it("takes the largest coin", () => {
    const seed = pickSeed([utxo("a", 0, 150n * ADA), utxo("b", 0, 900n * ADA), utxo("c", 0, 300n * ADA)], 100n * ADA);
    expect(seed?.input.txHash).toBe("b");
  });

  it("needs the sponsor lock plus 20 ADA", () => {
    expect(pickSeed([utxo("a", 0, 119n * ADA)], 100n * ADA)).toBeUndefined();
    expect(pickSeed([utxo("a", 0, 120n * ADA)], 100n * ADA)?.input.txHash).toBe("a");
  });

  it("finds nothing in an empty wallet", () => {
    expect(pickSeed([], 0n)).toBeUndefined();
  });
});

describe("newClient", () => {
  it("takes the next account and a trimmed name", () => {
    expect(newClient(vault({ clients: [] }).clients, undefined, "  Carla  ")).toEqual({ id: 1, name: "Carla" });
    expect(newClient(vault({ clients: [] }).clients, 7, "Carla")).toEqual({ id: 7, name: "Carla" });
  });

  it("never reuses an account a client already has", () => {
    expect(newClient(vault().clients, 1, "Carla").id).toBe(3);
  });

  it("refuses an empty name and a name already taken, ignoring case", () => {
    expect(statusOf(() => newClient(vault().clients, 3, "   "))).toBe(400);
    expect(statusOf(() => newClient(vault().clients, 3, "ana"))).toBe(409);
  });

  it("counts clients whose wallet is still being created", () => {
    const creating = [...vault().clients, { id: 3, name: "Carla" }];
    expect(newClient(creating, 3, "Diego").id).toBe(4);
    expect(statusOf(() => newClient(creating, 4, "carla"))).toBe(409);
  });

  it("caps the name at 40 characters", () => {
    expect(newClient(vault().clients, 3, "x".repeat(60)).name).toHaveLength(40);
  });
});

describe("checkCanSend", () => {
  it("keeps 50 ADA back for the test wallet's own fees", () => {
    expect(statusOf(() => checkCanSend(250n * ADA, 200n * ADA, TEST))).toBeUndefined();
    expect(statusOf(() => checkCanSend(249n * ADA, 200n * ADA, TEST))).toBe(409);
  });

  it("says where to refill the test wallet", () => {
    expect(() => checkCanSend(10n * ADA, 200n * ADA, TEST)).toThrow(TEST);
  });
});

describe("describeTrade", () => {
  it("describes each kind of trade", () => {
    expect(describeTrade("Ana", { kind: "order", tranche: "junior", amountAda: 40 })).toEqual({
      action: "Subscribe",
      detail: "Ana: 40 ADA into junior",
    });
    expect(describeTrade("Ana", { kind: "request", tranche: "senior", shares: "1500000" })).toEqual({
      action: "Redeem",
      detail: "Ana: 1.5 senior units",
    });
    expect(describeTrade("Ana", { kind: "cancel", order: { txHash: "a", outputIndex: 0 } }).action).toBe("Cancel order");
  });

  it("refuses a trade it can't build, before anything is built", () => {
    expect(statusOf(() => describeTrade("Ana", { kind: "order", tranche: "senior", amountAda: 0 }))).toBe(400);
    expect(statusOf(() => describeTrade("Ana", { kind: "order", amountAda: 10 }))).toBe(400);
    expect(statusOf(() => describeTrade("Ana", { kind: "request", tranche: "senior", shares: "0" }))).toBe(400);
    expect(statusOf(() => describeTrade("Ana", { kind: "cancel" }))).toBe(400);
    expect(statusOf(() => describeTrade("Ana", { kind: "swap" }))).toBe(400);
  });

  it("accepts only the two tranches", () => {
    expect(trancheOf("senior")).toBe("senior");
    expect(statusOf(() => trancheOf("mezzanine"))).toBe(400);
  });
});

describe("nameOf", () => {
  it("names the connected wallet, the sponsor and clients by address", () => {
    const v = vault();
    expect(nameOf(v, ANA, "addr_test1_lace")).toBe("Ana");
    expect(nameOf(v, "addr_test1_lace", "addr_test1_lace")).toBe("Your wallet");
    expect(nameOf(v, TEST)).toBe("Sponsor");
    expect(nameOf(v, "addr_test1_stranger")).toBeUndefined();
  });
});

describe("withdrawals are matched to their owner", () => {
  const request = (owner: string): ClientMove => ({
    owner,
    tranche: "senior",
    kind: "request",
    amount: 10n * ADA,
    txHash: owner,
    status: "placed",
    insertedAt: 1_000n,
  });

  it("tells apart two clients' requests of the same size and time", () => {
    const v = vault({ moves: [request(ANA), request(BRUNO)] });
    expect(requestMoveFor(v, entry(BRUNO, 10n * ADA))?.txHash).toBe(BRUNO);
  });

  it("pays each at the builder's amount when given, else at the book's price", () => {
    const v = vault({ moves: [request(ANA), request(BRUNO)] });
    const book = { seniorShares: 100n * ADA, seniorValue: 110n * ADA, juniorShares: 0n, juniorValue: 0n };
    markPaid(v, [entry(BRUNO, 10n * ADA)], book, [12n * ADA]);
    markPaid(v, [entry(ANA, 10n * ADA)], book);
    expect(v.moves.map((m) => [m.status, m.payout])).toEqual([
      ["paid", 11n * ADA],
      ["paid", 12n * ADA],
    ]);
  });
});

describe("booking what the server missed", () => {
  it("books a filled order it never saw confirm, from the chain", () => {
    const v = vault();
    bookFill(v, { txHash: "o1", owner: ANA, tranche: "junior", amount: 40n * ADA }, 40n * ADA);
    expect(v.moves).toEqual([
      { owner: ANA, tranche: "junior", kind: "order", amount: 40n * ADA, txHash: "o1", status: "filled", shares: 40n * ADA },
    ]);
  });

  it("marks an order it did see as filled, once", () => {
    const v = vault({
      moves: [{ owner: ANA, tranche: "senior", kind: "order", amount: 60n * ADA, txHash: "o1", status: "placed" }],
    });
    bookFill(v, { txHash: "o1", owner: ANA, tranche: "senior", amount: 60n * ADA }, 55n * ADA);
    expect(v.moves).toHaveLength(1);
    expect(v.moves[0]).toMatchObject({ status: "filled", shares: 55n * ADA });
  });

  it("books a payout for a request it never saw confirm", () => {
    const v = vault();
    markPaid(v, [entry(BRUNO, 10n * ADA)], { seniorShares: 0n, seniorValue: 0n, juniorShares: 0n, juniorValue: 0n }, [10n * ADA]);
    expect(v.moves).toMatchObject([{ owner: BRUNO, kind: "request", amount: 10n * ADA, status: "paid", payout: 10n * ADA }]);
  });
});

describe("positionIn", () => {
  const moves: ClientMove[] = [
    { owner: ANA, tranche: "senior", kind: "order", amount: 100n * ADA, shares: 100n * ADA, txHash: "f1", status: "filled" },
    { owner: ANA, tranche: "senior", kind: "order", amount: 50n * ADA, txHash: "c1", status: "cancelled" },
    { owner: ANA, tranche: "senior", kind: "request", amount: 20n * ADA, txHash: "r1", status: "paid", payout: 21n * ADA },
    { owner: ANA, tranche: "junior", kind: "order", amount: 40n * ADA, shares: 40n * ADA, txHash: "f2", status: "filled" },
    { owner: BRUNO, tranche: "senior", kind: "order", amount: 80n * ADA, shares: 80n * ADA, txHash: "f3", status: "filled" },
  ];
  const orders = [
    { owner: ANA, tranche: "senior" as const, amount: 30n * ADA },
    { owner: ANA, tranche: "junior" as const, amount: 5n * ADA },
    { owner: BRUNO, tranche: "senior" as const, amount: 9n * ADA },
  ];
  const queue = [
    { owner: ANA, shares: 10n * ADA },
    { owner: BRUNO, shares: 3n * ADA },
  ];

  it("counts only this holder's moves, orders and requests in this tranche", () => {
    // Ana holds 70 senior units on chain: 100 bought, 20 paid out, 10 queued.
    const p = positionIn("senior", { address: ANA, units: 70n * ADA, moves, orders, queue, price: 1.1 });
    expect(p.invested).toBe(100n * ADA);
    expect(p.pendingIn).toBe(30n * ADA);
    expect(p.queued).toBe(10n * ADA);
    expect(p.paidOut).toBe(21n * ADA);
    expect(p.value).toBe(77n * ADA);
    // 77 held + 11 queued + 21 paid − 100 put in.
    expect(p.yield).toBe(9n * ADA);
  });

  it("keeps the junior position apart", () => {
    const p = positionIn("junior", { address: ANA, units: 40n * ADA, moves, orders, queue: [], price: 0.5 });
    expect(p).toMatchObject({ invested: 40n * ADA, pendingIn: 5n * ADA, value: 20n * ADA, yield: -20n * ADA });
  });

  it("is empty for a new client", () => {
    const p = positionIn("senior", { address: "addr_test1_new", units: 0n, moves, orders, queue, price: 1 });
    expect(Object.values(p).every((v) => v === 0n)).toBe(true);
  });
});

describe("bookResult", () => {
  const book = { seniorShares: 800n * ADA, seniorValue: 800n * ADA, juniorShares: 200n * ADA, juniorValue: 200n * ADA } as VaultState;

  it("splits a gain in full, moving part of the seniors' share to juniors", () => {
    const gain = bookResult(book, 100n * ADA, 2_000n);
    expect(gain.senior + gain.junior).toBe(100n * ADA);
    expect(gain.senior).toBeLessThan(80n * ADA);
    expect(gain.junior).toBeGreaterThan(20n * ADA);
  });

  it("takes a loss from juniors first", () => {
    expect(bookResult(book, -150n * ADA, 2_000n)).toMatchObject({ senior: 0n, junior: -150n * ADA });
  });

  it("takes only what's left from seniors once juniors are wiped out", () => {
    expect(bookResult(book, -250n * ADA, 2_000n)).toMatchObject({ senior: -50n * ADA, junior: -200n * ADA });
  });
});
