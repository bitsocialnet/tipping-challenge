import { defineConfig } from "vitest/config";

// End-to-end tests: a real pkc-js community on a local kubo node, and transactions on a local anvil chain.
// Kept out of `npm test`, which stays fast and needs no processes. Run with `npm run test:e2e`.
export default defineConfig({
  test: {
    environment: "node",
    include: ["test/e2e/**/*.e2e.ts"],
    globalSetup: ["test/e2e/global-setup.ts"],
    // One community and one chain are shared, and the tests publish to it in order.
    fileParallelism: false,
    testTimeout: 120_000,
    hookTimeout: 180_000
  }
});
