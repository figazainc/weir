import { defineConfig } from "vitest/config";

// Integration tests share one devnet faucet, which refuses concurrent
// top-ups: run test files one at a time.
export default defineConfig({ test: { fileParallelism: false } });
