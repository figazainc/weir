import {
  MeshWallet,
  pubKeyAddress,
  serializeAddressObj,
  serializeData,
  type Data,
} from "@meshsdk/core";
import { describe, expect, it } from "vitest";

import { bundledBlueprint } from "./blueprint.js";
import {
  admitAction,
  alreadyRegistered,
  assetValue,
  boundedUntilBeforeMaturity,
  closeAction,
  createAction,
  harvestAction,
  yieldScriptHash,
  yieldSeniorShare,
  cancelAction,
  deployAction,
  recallAction,
  fillAction,
  placeOrderAction,
  releaseAction,
  selectSettleBatch,
  settleAction,
  slotAtOrAfter,
  windDownAction,
  decodeQueueElement,
  decodeVaultState,
  juniorFloorHolds,
  LOVELACE,
  type QueueElement,
  queueElementData,
  queueNodeKey,
  queueNodeName,
  queueRootName,
  QUEUE_END,
  QUEUE_UNLINKED,
  sortsBefore,
  sharesForDeposit,
  type VaultParams,
  vaultParamsData,
  vaultScripts,
  type VaultState,
  vaultStateData,
} from "./vault.js";

const NODE_CBOR =
  "d87a9f581cf3ec419886a5f7fe3cfd7ccf5c334bdb464a11d57b559ae14922e590d8799fd8799fd8799f581c99999999999999999999999999999999999999999999999999999999ffd87a80ffd879801a0bebc2001b0000018bcfe652601a001e8480ffd8799f1b0000018bcfe73cc0581ca1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1ffff";

// Offline: script wiring, accounting and datum encoding are pure.
const PARAMS: VaultParams = {
  asset: LOVELACE,
  minJuniorBps: 2_000n,
  minReserveBps: 3_000n,
  yieldScript: "ff".repeat(28),
  adapters: [],
  settings: null,
  maturity: 1_800_000_000_000n,
  juniorNotice: 604_800_000n,
  maxValidityWidth: 600_000n,
  admitDelay: 300_000n,
  operator: { kind: "key", hash: "44".repeat(28) },
  fillBatch: 3n,
  maxDeployedEntries: 2n,
};

const SPONSOR = new MeshWallet({
  networkId: 0,
  key: { type: "mnemonic", words: MeshWallet.brew() as string[] },
}).getChangeAddress();

describe("vault off-chain", () => {
  it("prices deposits like the validator", () => {
    expect(sharesForDeposit(5n, 3n, 4n)).toBe(3n);
    expect(sharesForDeposit(7n, 0n, 0n)).toBe(7n);
    expect(sharesForDeposit(7n, 3n, 0n)).toBeNull();
    expect(sharesForDeposit(7n, 0n, 3n)).toBeNull();
  });

  it("checks the junior floor exactly", () => {
    const s = (senior: bigint, junior: bigint): VaultState => ({
      seniorShares: senior,
      juniorShares: junior,
      seniorValue: senior,
      juniorValue: junior,
      deployed: [],
      sponsor: "",
      sponsorLocked: 0n,
      minUtxo: 0n,
      stakeDeposit: 0n,
      woundDown: false,
    });
    expect(juniorFloorHolds(PARAMS, s(1_600n, 400n))).toBe(true);
    expect(juniorFloorHolds(PARAMS, s(1_601n, 400n))).toBe(false);
  });

  it("round-trips the state datum", async () => {
    const state: VaultState = {
      seniorShares: 1n,
      juniorShares: 2n,
      seniorValue: 3n,
      juniorValue: 4n,
      deployed: [["aa".repeat(28), { principal: 5n, receipts: 8n }]],
      sponsor: await SPONSOR,
      sponsorLocked: 2n,
      minUtxo: 6n,
      stakeDeposit: 7n,
      woundDown: true,
    };
    const cbor = serializeData(vaultStateData(state), "Mesh");
    expect(decodeVaultState(cbor, 0)).toEqual(state);
  });

  it("round-trips queue roots and nodes", async () => {
    const elements: QueueElement[] = [
      { kind: "root", tranche: "senior", minUtxo: 2_000_000n, next: QUEUE_END },
      {
        kind: "root",
        tranche: "junior",
        minUtxo: 2_000_000n,
        next: { at: 1_700_000_000_000n, key: "a1".repeat(28) },
      },
      {
        kind: "node",
        key: "b2".repeat(28),
        entry: {
          owner: await SPONSOR,
          tranche: "junior",
          shares: 50n,
          insertedAt: 1_700_000_000_000n,
          minUtxo: 2_000_000n,
        },
        next: QUEUE_UNLINKED,
      },
    ];
    for (const e of elements) {
      expect(
        decodeQueueElement(serializeData(queueElementData(e), "Mesh"), 0),
      ).toEqual(e);
    }
  });

  // Shared fixtures with on-chain `weir/types` (queue_names_match_off_chain,
  // queue_node_cbor_matches_off_chain).
  it("names and encodes queue elements like the validator", () => {
    expect(queueRootName("junior")).toBe("726f6f7401");
    const key = queueNodeKey({
      txHash: "00".repeat(31) + "01",
      outputIndex: 258,
    });
    expect(key).toBe(
      "f3ec419886a5f7fe3cfd7ccf5c334bdb464a11d57b559ae14922e590",
    );
    expect(queueNodeName(key)).toHaveLength(64);
    const node: QueueElement = {
      kind: "node",
      key,
      entry: {
        owner: serializeAddressObj(pubKeyAddress("99".repeat(28)), 0),
        tranche: "senior",
        shares: 200_000_000n,
        insertedAt: 1_700_000_060_000n,
        minUtxo: 2_000_000n,
      },
      next: { at: 1_700_000_120_000n, key: "a1".repeat(28) },
    };
    expect(serializeData(queueElementData(node), "Mesh")).toBe(NODE_CBOR);
  });

  // Shared fixture with on-chain `vault_action_cbor_matches_off_chain`.
  it("encodes VaultAction like the validator", () => {
    const enc = (d: Data) => serializeData(d, "Mesh");
    expect([
      enc(createAction()),
      enc(fillAction()),
      enc(admitAction("senior")),
      enc(settleAction("junior")),
      enc(windDownAction()),
      enc(releaseAction()),
      enc(closeAction()),
      enc(harvestAction()),
      enc(placeOrderAction()),
      enc(cancelAction()),
      enc(deployAction("aa")),
      enc(recallAction("aa")),
    ]).toEqual([
      "d87980",
      "d87a80",
      "d87c9fd87980ff",
      "d87d9fd87a80ff",
      "d87e80",
      "d87f80",
      "d9050080",
      "d9050180",
      "d9050280",
      "d9050380",
      "d905049f41aaff",
      "d905059f41aaff",
    ]);
  });

  // Shared fixture with on-chain `vault_params_cbor_matches_off_chain`.
  it("encodes VaultParams like the validator", () => {
    const params: VaultParams = {
      ...PARAMS,
      yieldScript: "00".repeat(28),
      adapters: [
        {
          adapterHash: "11".repeat(28),
          receipt: { policyId: "22".repeat(28), assetName: "72656365697074" },
          cap: 1_000_000_000n,
        },
      ],
    };
    expect(serializeData(vaultParamsData(params), "Mesh")).toBe(
      "d8799fd8799f4040ff1907d0190bb8581c000000000000000000000000000000000000000000000000000000009fd8799f581c11111111111111111111111111111111111111111111111111111111d8799f581c222222222222222222222222222222222222222222222222222222224772656365697074ff1a3b9aca00ffffd87a801b000001a3185c50001a240c84001a000493e01a000927c0d8799f581c44444444444444444444444444444444444444444444444444444444ff0302ff",
    );
  });

  // Same cases as on-chain `yield.ak` tests.
  it("splits yield like the yield script", () => {
    const book = (ss: bigint, sv: bigint, js: bigint, jv: bigint): VaultState => ({
      seniorShares: ss,
      seniorValue: sv,
      juniorShares: js,
      juniorValue: jv,
      deployed: [],
      sponsor: "",
      sponsorLocked: 0n,
      minUtxo: 0n,
      stakeDeposit: 0n,
      woundDown: false,
    });
    expect(yieldSeniorShare(book(800n, 800n, 200n, 200n), 1_000n, 0n)).toBe(800n);
    expect(yieldSeniorShare(book(800n, 800n, 200n, 200n), 1_000n, 2_000n)).toBe(640n);
    expect(yieldSeniorShare(book(1n, 1n, 2n, 2n), 1_000n, 0n)).toBe(333n);
    expect(yieldSeniorShare(book(0n, 0n, 200n, 200n), 1_000n, 2_000n)).toBe(0n);
    expect(yieldSeniorShare(book(800n, 800n, 0n, 0n), 1_000n, 2_000n)).toBe(1_000n);
    expect(yieldSeniorShare(book(800n, 800n, 200n, 0n), 1_000n, 0n)).toBe(1_000n);
    expect(yieldSeniorShare(book(300n, 0n, 100n, 0n), 1_000n, 0n)).toBe(750n);
  });

  it("reads already-registered hashes from a ledger rejection", () => {
    // As returned by Yaci's submit API (captured from the devnet).
    const cause =
      '{"data":{"message":"{\\"error\\":[\\"ConwayCertsFailure (CertFailure (DelegFailure (StakeKeyRegisteredDELEG (ScriptHashObj (ScriptHash \\\\\\"' +
      "ef".repeat(28) +
      '\\\\\\")))))\\"]}"}}';
    expect(alreadyRegistered(new Error("refused", { cause }))).toEqual([
      "ef".repeat(28),
    ]);
    expect(alreadyRegistered(new Error("other"))).toEqual([]);
  });

  it("sorts positions like the validator", () => {
    const a = { at: 1_700_000_000_000n, key: "01".repeat(28) };
    const b = { at: 1_700_000_000_000n, key: "02".repeat(28) };
    expect(sortsBefore(a, b)).toBe(true);
    expect(sortsBefore(b, a)).toBe(false);
    expect(
      sortsBefore({ at: 2n ** 64n - 2n, key: "ff".repeat(28) }, QUEUE_END),
    ).toBe(true);
  });

  it.runIf(bundledBlueprint !== null)("wires the eight scripts", () => {
    const seed = { txHash: "00".repeat(32), outputIndex: 0 };
    const config = {
      seed,
      params: {
        ...PARAMS,
        yieldScript: yieldScriptHash(bundledBlueprint!, 2_000n),
      },
      stakePool: "33".repeat(28),
      juniorBonusBps: 2_000n,
    };
    const scripts = vaultScripts(bundledBlueprint!, config, 0);
    expect(
      new Set([
        scripts.statePolicy,
        scripts.stakeHash,
        scripts.yieldHash,
        scripts.queueHash,
        scripts.ordersHash,
        scripts.lifecycleHash,
        scripts.capitalHash,
        scripts.vaultHash,
      ]).size,
    ).toBe(8);
    // A yield hash that does not match the derived script is refused.
    expect(() =>
      vaultScripts(bundledBlueprint!, { ...config, juniorBonusBps: 0n }, 0),
    ).toThrow();
    // A bonus out of range would make every gainful Recall fail.
    expect(() => yieldScriptHash(bundledBlueprint!, 10_001n)).toThrow();
    expect(() => yieldScriptHash(bundledBlueprint!, -1n)).toThrow();
    expect(scripts.address).toMatch(/^addr_test1/);
  });

  it("omits zero native-asset payout quantities", () => {
    const native: VaultParams = {
      ...PARAMS,
      asset: { policyId: "aa".repeat(28), assetName: "757364" },
    };
    expect(assetValue(native, 2_000_000n, 0n)).toEqual({ lovelace: 2_000_000n });
    expect(assetValue(native, 2_000_000n, 500n)).toEqual({
      lovelace: 2_000_000n,
      ["aa".repeat(28) + "757364"]: 500n,
    });
    expect(assetValue(PARAMS, 2_000_000n, 0n)).toEqual({ lovelace: 2_000_000n });
    expect(assetValue(PARAMS, 2_000_000n, 500n)).toEqual({ lovelace: 2_000_500n });
  });

  it("caps settle batches on reserve and junior floor", () => {
    const base: VaultState = {
      seniorShares: 800n,
      juniorShares: 400n,
      seniorValue: 800n,
      juniorValue: 400n,
      deployed: [["11".repeat(28), { principal: 950n, receipts: 950n }]],
      sponsor: "",
      sponsorLocked: 0n,
      minUtxo: 2_000_000n,
      stakeDeposit: 0n,
      woundDown: false,
    };
    const mk = (tranche: "senior" | "junior", shares: bigint, at = 1_700_000_000_000n) => ({
      entry: { owner: "", tranche, shares, insertedAt: at, minUtxo: 2_000_000n },
    });
    const afterNotice = Number(1_700_000_000_000n + PARAMS.juniorNotice);

    // Reserve is 250: first two seniors (100 + 100) fit, third (100) stops batch.
    const senior = selectSettleBatch(
      PARAMS,
      base,
      "senior",
      [mk("senior", 100n), mk("senior", 100n), mk("senior", 100n)],
      afterNotice,
    );
    expect(senior.amounts).toEqual([100n, 100n]);
    expect(senior.next.seniorValue).toBe(600n);

    // Junior floor is 20%: from 800S/400J, paying 100J -> 300/1100 (27.3%, ok),
    // paying another 100J -> 200/1000 (20.0%, ok), third 100J -> 100/900 (11.1%, stops).
    const liquid: VaultState = { ...base, deployed: [] };
    const junior = selectSettleBatch(
      PARAMS,
      liquid,
      "junior",
      [mk("junior", 100n), mk("junior", 100n), mk("junior", 100n)],
      afterNotice,
    );
    expect(junior.amounts).toEqual([100n, 100n]);
    expect(junior.next.juniorValue).toBe(200n);

    // After wind-down, notice and junior floor are waived.
    const woundDown = selectSettleBatch(
      PARAMS,
      { ...liquid, woundDown: true },
      "junior",
      [mk("junior", 100n), mk("junior", 100n), mk("junior", 100n)],
      Number(1_700_000_000_000n + PARAMS.admitDelay),
    );
    expect(woundDown.amounts).toEqual([100n, 100n, 100n]);
  });

  it("aligns validity bounds to slot boundaries", () => {
    const clock = {
      slotAt: (ms: number) => Math.floor(ms / 1_000),
      timeAt: (slot: number) => slot * 1_000,
    };
    // Mid-slot maturity: floors to slot start strictly before maturity.
    const p: VaultParams = { ...PARAMS, maturity: 1_700_000_010_500n };
    expect(boundedUntilBeforeMaturity(clock, 1_700_000_000_000, 60_000, p)).toBe(
      1_700_000_010_000,
    );
    // Exact slot maturity: maturity - 1 floors to the slot before maturity.
    const exact: VaultParams = { ...PARAMS, maturity: 1_700_000_010_000n };
    expect(
      boundedUntilBeforeMaturity(clock, 1_700_000_000_000, 60_000, exact),
    ).toBe(1_700_000_009_000);
    // Already at maturity: throws instead of producing an inverted window.
    expect(() =>
      boundedUntilBeforeMaturity(clock, 1_700_000_010_000, 60_000, exact),
    ).toThrow(/maturity/);

    expect(slotAtOrAfter(clock, 1_700_000_005_000)).toBe(1_700_000_005_000);
    expect(slotAtOrAfter(clock, 1_700_000_005_250)).toBe(1_700_000_006_000);
  });
});
