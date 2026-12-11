// Library entry point. Re-exports the framework-agnostic core so the package
// can be imported from a backend or a frontend:
//
//   import { VaultSettingsInstance, findValidator } from "weir-off-chain";
//
// Node-only helpers (reading the environment, building a wallet, persisting
// the Settings deployment) live behind the "weir-off-chain/node" subpath so
// they never reach a browser bundle.
export * from "./blueprint.js";
export * from "./settings.js";
export * from "./vault.js";
