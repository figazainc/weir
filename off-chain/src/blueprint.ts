import { bundledBlueprint } from "./blueprint.generated.js";

// The on-chain blueprint, bundled in at build time from
// ../blueprint/plutus.json (see scripts/bundle-blueprint.mjs). It may be
// absent before the first on-chain build; callers must check
// `hasBundledBlueprint()` and degrade gracefully.
//
// No Node-only dependencies: safe to import from a browser bundle.

/** Plutus language version the on-chain validators are compiled to. */
export const LANGUAGE_VERSION = "V3" as const;

/**
 * Shape of the CIP-57 blueprint produced by `aiken build`. Only the fields
 * this library reads are named.
 */
export type Blueprint = {
  validators: { title: string; compiledCode: string; [key: string]: unknown }[];
  [key: string]: unknown;
};

/** The blueprint inlined at build time, or null if none was bundled. */
export { bundledBlueprint };

export function hasBundledBlueprint(): boolean {
  return bundledBlueprint !== null;
}

/**
 * The compiled code of a validator, matched on its "<validator>.<purpose>"
 * title suffix so the lookup does not depend on the module (file) name.
 */
export function findValidator(blueprint: Blueprint, suffix: string): string {
  const validator = blueprint.validators.find(
    (v) => v.title === suffix || v.title.endsWith(`.${suffix}`),
  );
  if (!validator) {
    const known = blueprint.validators.map((v) => v.title).join(", ") || "none";
    throw new Error(`Validator "${suffix}" not found in blueprint. Available: ${known}`);
  }
  return validator.compiledCode;
}
