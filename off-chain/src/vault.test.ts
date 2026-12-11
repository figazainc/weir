import { MeshWallet, serializeData } from "@meshsdk/core";
import { describe, expect, it } from "vitest";

import { bundledBlueprint } from "./blueprint.js";
import {
  decodeVaultState,
  juniorFloorHolds,
  LOVELACE,
  sharesForDeposit,
  type VaultParams,
  vaultScripts,
  type VaultState,
  vaultStateData,
} from "./vault.js";

// Offline: script wiring, accounting and datum encoding are pure.
const PARAMS: VaultParams = {
  asset: LOVELACE,
  minJuniorBps: 2_000n,
  juniorBonusBps: 2_000n,
  minReserveBps: 3_000n,
  yieldScript: "ff".repeat(28),
  settings: null,
  maturity: 1_800_000_000_000n,
  minRequest: 10_000_000n,
  juniorNotice: 604_800_000n,
  maxValidityWidth: 600_000n,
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
      deployed: [["aa".repeat(28), 5n]],
      sponsor: await SPONSOR,
      sponsorLocked: 2n,
      minUtxo: 6n,
      woundDown: true,
    };
    const cbor = serializeData(vaultStateData(state), "Mesh");
    expect(decodeVaultState(cbor, 0)).toEqual(state);
  });

  it.runIf(bundledBlueprint !== null)("wires the three scripts", () => {
    const scripts = vaultScripts(
      bundledBlueprint!,
      {
        seed: { txHash: "00".repeat(32), outputIndex: 0 },
        params: PARAMS,
        stakePool: "33".repeat(28),
      },
      0,
    );
    expect(new Set([scripts.statePolicy, scripts.stakeHash, scripts.vaultHash]).size).toBe(3);
    expect(scripts.address).toMatch(/^addr_test1/);
  });
});
