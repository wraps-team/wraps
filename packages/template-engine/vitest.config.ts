import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    globals: true,
    environment: "node",
    include: ["test/**/*.test.ts"],
    // The corpus suite renders 46 templates twice (engine + esbuild reference).
    testTimeout: 120_000,
  },
});
