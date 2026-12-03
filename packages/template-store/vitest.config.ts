import path from "node:path";
import { config } from "dotenv";
import { defineConfig } from "vitest/config";
import { resolveTestDatabaseUrl } from "../../scripts/test-db/resolve-branch.mjs";

// Real-DB suite: same test database and per-worktree branch as packages/db
// (docs/agents/test-database.md).
config({ path: path.resolve(import.meta.dirname, "../../apps/web/.env.test") });

process.env.DATABASE_URL = await resolveTestDatabaseUrl(
  process.env.DATABASE_URL ?? "",
  process.env
);

export default defineConfig({
  test: {
    globals: true,
    environment: "node",
    include: ["src/__tests__/**/*.test.ts"],
    testTimeout: 60_000,
    hookTimeout: 60_000,
  },
  resolve: {
    alias: {
      // One drizzle instance and the schema from source, as apps/api does.
      "@wraps/db": path.resolve(import.meta.dirname, "../db/src"),
    },
  },
});
