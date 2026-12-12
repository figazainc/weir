import { existsSync } from "node:fs";
import { inspect } from "node:util";

import { config as loadDotenv } from "dotenv";
import {
  type BuiltTx,
  certificate,
  MeshWallet,
  type NativeScript,
  resolveNativeScriptHash,
  resolvePaymentKeyHash,
  resolveScriptHash,
  TxBuilder,
  withdrawal,
  YaciProvider,
} from "@meshsdk/core";
import {
  applyParts,
  launchParts,
  proposalTiming,
  proposeParts,
  SETTINGS_TOKEN_NAME,
  settingsScriptAddress,
  settingsTypedScript,
} from "@contracts-library/meshjs";
import { describe, expect, it } from "vitest";

import { resolveNetwork, waitForTx, waitUntil } from "./node.js";
import {
  chainTime,
  decodeSettings,
  findSettingsUtxo,
  fundSettingsOutput,
  PROPOSE_TTL_MS,
  storedSettingsData,
  type VaultSettings,
} from "./settings.js";

// Open question 7 (spec/vault.md): a 2-of-3 native-script admin
// registers its stake credential and approves Settings changes through
// the library's `is_authorized` (a withdraw-0 of the native script).
// One signature is not enough. Runs only with INDEXER_URL set.

for (const path of ["../.env", ".env.local", ".env"]) {
  if (existsSync(path)) loadDotenv({ path, override: false });
}
const indexerUrl = (process.env.INDEXER_URL ?? "").trim();
const adminUrl = (
  process.env.YACI_ADMIN_URL ?? "http://localhost:10000"
).trim();

const initial: VaultSettings = {
  depositsPaused: false,
  adapters: [],
  windDown: false,
  stakePool: "33".repeat(28),
  operator: { kind: "key", hash: "44".repeat(28) },
};

async function newWallet(provider: YaciProvider) {
  const brewed = MeshWallet.brew();
  const words = Array.isArray(brewed) ? brewed : String(brewed).split(" ");
  const wallet = new MeshWallet({
    networkId: 0,
    fetcher: provider,
    submitter: provider,
    key: { type: "mnemonic", words },
  });
  await wallet.init();
  const address = await wallet.getChangeAddress();
  return { wallet, words, address, keyHash: resolvePaymentKeyHash(address) };
}

async function submit(built: BuiltTx, provider: YaciProvider): Promise<void> {
  try {
    await built.submit();
  } catch (error) {
    console.error(inspect(error, { depth: 8 }));
    throw error;
  }
  await waitForTx(provider, built.txHash);
}

(indexerUrl !== "" ? describe : describe.skip)(
  "Native-script admin on a Yaci devnet",
  () => {
    it("approves Settings changes with 2 of 3 signatures", async () => {
      const provider = new YaciProvider(indexerUrl, adminUrl);
      const payer = await newWallet(provider);
      const keys = await Promise.all([1, 2, 3].map(() => newWallet(provider)));
      await provider.addressTopup(payer.address, "10");
      await provider.addressTopup(payer.address, "1000");
      for (let i = 0; (await provider.fetchAddressUTxOs(payer.address)).length < 2; i++) {
        if (i > 60) throw new Error("faucet top-up not seen");
        await new Promise((r) => setTimeout(r, 1000));
      }
      const network = await resolveNetwork(
        {
          network: "preview",
          networkId: 0,
          provider: { kind: "yaci", url: indexerUrl, adminUrl },
          mnemonic: payer.words,
        },
        provider,
      );
      const builder = new TxBuilder({ network, provider });

      const admin: NativeScript = {
        type: "atLeast",
        required: 2,
        scripts: keys.map((k) => ({ type: "sig", keyHash: k.keyHash })),
      };
      const adminHash = resolveNativeScriptHash(admin);
      const auth = { kind: "script", hash: adminHash } as const;
      const approve = withdrawal.native({ script: admin, amount: 0n });
      const sign = (built: BuiltTx, signers: MeshWallet[]) =>
        built.sign({ signers: [payer.wallet, ...signers] });

      // 1. Register the admin's stake credential (Conway: needs its witness).
      const registered = await builder.build(
        [
          certificate.stakeRegistration({
            stake: { type: "SCRIPT", value: adminHash },
            witness: { native: admin },
          }),
        ],
        { payer: payer.wallet },
      );
      await sign(registered, [keys[0]!.wallet, keys[1]!.wallet]);
      await submit(registered, provider);

      // 2. Launch Settings with the native script as propose and apply auth.
      const seed = (await provider.fetchAddressUTxOs(payer.address))[0]!;
      const params = {
        seedUtxo: { txHash: seed.input.txHash, outputIndex: seed.input.outputIndex },
        proposeAuth: auth,
        applyAuth: auth,
        applyDelay: 0,
        settingsTokenName: SETTINGS_TOKEN_NAME,
      };
      const script = settingsTypedScript(params);
      const ref = {
        policyId: resolveScriptHash(script.code, script.version),
        tokenName: SETTINGS_TOKEN_NAME,
        address: settingsScriptAddress(script, 0),
      };
      const launched = await builder.build(
        await fundSettingsOutput(
          [
            ...launchParts({
              script,
              seedUtxo: seed,
              datum: {
                current: storedSettingsData(initial),
                next: null,
                nextApply: null,
              },
              applyAuth: auth,
              authorizer: { manual: true },
              networkId: 0,
            }),
            approve,
          ],
          provider,
        ),
        { payer: payer.wallet },
      );
      await sign(launched, [keys[0]!.wallet, keys[2]!.wallet]);
      await submit(launched, provider);

      const read = async () => {
        const utxo = (await findSettingsUtxo(provider, ref))!;
        return { utxo, ...decodeSettings(utxo.output.plutusData!) };
      };
      expect((await read()).state.current).toEqual(initial);

      // 3. Propose a pause.
      const paused = { ...initial, depositsPaused: true };
      const propose = async () => {
        const { utxo, datum } = await read();
        const validFrom = await chainTime(provider);
        const timing = { validFrom, applyDelay: 0, ttlMs: PROPOSE_TTL_MS };
        const built = await builder.build(
          await fundSettingsOutput(
            [
              ...proposeParts({
                ...timing,
                script,
                settingsUtxo: utxo,
                datum,
                newValue: storedSettingsData(paused),
                proposeAuth: auth,
                authorizer: { manual: true },
              }),
              approve,
            ],
            provider,
          ),
          { payer: payer.wallet },
        );
        return { built, applyAfter: proposalTiming(timing).nextApply };
      };

      // One signature does not satisfy 2-of-3: the ledger rejects it.
      const lone = await propose();
      await sign(lone.built, [keys[0]!.wallet]);
      await expect(lone.built.submit()).rejects.toThrow();

      const proposal = await propose();
      await sign(proposal.built, [keys[1]!.wallet, keys[2]!.wallet]);
      await submit(proposal.built, provider);
      expect((await read()).state.pending?.next).toEqual(paused);

      // 4. Apply it.
      await waitUntil(provider, proposal.applyAfter);
      const { utxo, datum } = await read();
      const applied = await builder.build(
        await fundSettingsOutput(
          [
            ...applyParts({
              script,
              settingsUtxo: utxo,
              datum,
              validFrom: await chainTime(provider),
              applyAuth: auth,
              authorizer: { manual: true },
            }),
            approve,
          ],
          provider,
        ),
        { payer: payer.wallet },
      );
      await sign(applied, [keys[0]!.wallet, keys[1]!.wallet]);
      await submit(applied, provider);
      expect((await read()).state).toEqual({ current: paused, pending: null });
    }, 600_000);
  },
);
