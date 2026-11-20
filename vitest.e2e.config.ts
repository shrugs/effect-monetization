import { randomBytes } from "node:crypto"

import { defineConfig } from "vitest/config"

// The testnet e2e (`bun run e2e`): real payments, so one file at a time and long timeouts.
export default defineConfig({
  test: {
    include: ["e2e/**/*.e2e.ts"],
    // The example signs its MPP challenges with this; any secret does for a run.
    env: { MPP_SECRET_KEY: randomBytes(32).toString("hex") },
    testTimeout: 120_000,
    hookTimeout: 120_000,
    fileParallelism: false,
    reporters: ["default", ["json", { outputFile: ".e2e/results.json" }]]
  }
})
