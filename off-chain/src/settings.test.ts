import { mConStr0, serializeData } from "@meshsdk/core";
import { settingsDatumToData } from "@contracts-library/meshjs";
import { describe, expect, it } from "vitest";

import {
  decodeSettings,
  type SettingsDeployment,
  settingsRefFor,
  storedSettingsData,
  type VaultSettings,
} from "./settings.js";

// Offline: Settings script derivation and datum encoding are pure.
const DEPLOYMENT: SettingsDeployment = {
  seedUtxo: {
    txHash: "0000000000000000000000000000000000000000000000000000000000000000",
    outputIndex: 0,
  },
  authKeyHash: "00000000000000000000000000000000000000000000000000000000",
  applyDelay: 0,
};

const SETTINGS: VaultSettings = {
  depositsPaused: false,
  adapters: [
    {
      adapterHash: "11".repeat(28),
      cap: 1_000_000_000n,
    },
  ],
  windDown: false,
  stakePool: "33".repeat(28),
  operator: { kind: "key", hash: "44".repeat(28) },
};

const datumCbor = (current: VaultSettings, next: VaultSettings | null) =>
  serializeData(
    settingsDatumToData({
      current: storedSettingsData(current),
      next: next ? storedSettingsData(next) : null,
      nextApply: next ? 1_700_000_000_000 : null,
    }),
    "Mesh",
  );

describe("Vault Settings off-chain", () => {
  it("derives the settings NFT and address from a deployment", () => {
    const ref = settingsRefFor(DEPLOYMENT, 0);
    expect(ref.policyId).toMatch(/^[0-9a-f]{56}$/);
    expect(ref.tokenName).toBe("73657474696e6773"); // "settings"
    expect(ref.address.startsWith("addr_test")).toBe(true);
  });

  it("binds the instance to its seed UTxO", () => {
    const other = { ...DEPLOYMENT, seedUtxo: { ...DEPLOYMENT.seedUtxo, outputIndex: 1 } };
    expect(settingsRefFor(other, 0).policyId).not.toBe(
      settingsRefFor(DEPLOYMENT, 0).policyId,
    );
  });

  it("round-trips VaultSettings and a pending proposal", () => {
    const next = { ...SETTINGS, depositsPaused: true, windDown: true, adapters: [] };
    expect(decodeSettings(datumCbor(SETTINGS, next)).state).toEqual({
      current: SETTINGS,
      pending: { next, applyAfter: 1_700_000_000_000 },
    });
  });

  it("decodes a datum with no pending proposal", () => {
    expect(decodeSettings(datumCbor(SETTINGS, null)).state).toEqual({
      current: SETTINGS,
      pending: null,
    });
  });

  it("wraps VaultSettings in a single-field record, as settings_typed requires", () => {
    const stored = storedSettingsData(SETTINGS) as { alternative: number; fields: unknown[] };
    expect(stored.alternative).toBe(0);
    expect(stored.fields).toHaveLength(1);
  });

  // Shared fixture with on-chain `weir/types` test
  // `stored_settings_cbor_matches_off_chain`. Update both together.
  it("encodes StoredSettings exactly as the on-chain type", () => {
    const value = { ...SETTINGS, depositsPaused: true };
    expect(serializeData(storedSettingsData(value), "Mesh")).toBe(
      "d8799fd8799fd87a809fd8799f581c11111111111111111111111111111111111111111111111111111111" +
        "1a3b9aca00ffffd87980" +
        "581c33333333333333333333333333333333333333333333333333333333" +
        "d8799f581c44444444444444444444444444444444444444444444444444444444ffffff",
    );
  });

  it("rejects a value that is not a StoredSettings record", () => {
    const cbor = serializeData(
      settingsDatumToData({ current: mConStr0([5]), next: null, nextApply: null }),
      "Mesh",
    );
    expect(() => decodeSettings(cbor)).toThrow(/Settings value/);
  });
});
