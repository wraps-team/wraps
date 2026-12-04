import path from "node:path";
import { loadEnv, type UserConfig } from "vite";
import { defineConfig } from "vitest/config";
import { resolveTestDatabaseUrl } from "../../scripts/test-db/resolve-branch.mjs";

// Observed on local Node 24.21 and 26: Node's experimental webstorage global
// shadows jsdom's `localStorage` (it is `undefined` without
// `--localstorage-file`), so component tests die with "Cannot read properties
// of undefined (reading 'clear')". CI's Node 24.22 passes either way. Passing
// the flag lets jsdom's win; it is only passed when this Node knows it, since
// an older Node rejects unknown flags in `execArgv`.
const WEBSTORAGE_OFF = "--no-experimental-webstorage";
const workerExecArgv = process.allowedNodeEnvironmentFlags.has(WEBSTORAGE_OFF)
  ? [WEBSTORAGE_OFF]
  : [];

export default defineConfig(async () => {
  // Load .env.test file
  const env = loadEnv("test", process.cwd(), "");
  env.DATABASE_URL = await resolveTestDatabaseUrl(env.DATABASE_URL, env);

  const shared = {
    globals: true,
    environment: "node",
    // Use jsdom for component tests
    environmentMatchGlobs: [["src/components/**/*.test.{ts,tsx}", "jsdom"]],
    setupFiles: ["./src/lib/permissions/__tests__/setup.ts"],
    // These suites run against the same shared remote Neon branch apps/api
    // uses, where a single round-trip costs ~42ms, so any test doing several
    // writes — creating an org, seeding rows, then asserting — lands just past
    // the 5s default. Matches apps/api and packages/auth.
    testTimeout: 30_000,
    // The default `forks` pool spawns a child process per worker, so Node
    // flags in `execArgv` take effect there (a `threads` pool would not).
    pool: "forks" as const,
    execArgv: workerExecArgv,
    hookTimeout: 30_000,
    // Load environment variables from .env.test
    env,
    server: {
      deps: {
        // pathfinding is CJS but imported via ESM by @jalez/react-flow-smart-edge
        inline: ["pathfinding", "@jalez/react-flow-smart-edge"],
      },
    },
  };

  // The `as UserConfig` cast (not a function-return-type annotation) is
  // load-bearing: an untyped async config function makes TS's overload
  // resolution for `defineConfig` misfire ("no properties in common with
  // UserConfig") regardless of what's inside. Annotating the function's
  // return type instead fixes that but then excess-property-checks this
  // object against the installed vitest types, which are missing fields
  // (e.g. `environmentMatchGlobs`) this vitest version still supports at
  // runtime — the cast sidesteps both problems without touching the config.
  return {
    test: {
      // One parallel suite. Isolation comes from per-file fixture ids, never
      // from serializing files: a serial project (`fileParallelism: false`) is
      // not reliable, because `VITEST_MAX_WORKERS` (set by `pnpm test` and
      // `check:changed`) overrides the single worker it implies, and files
      // sharing fixed ids then delete each other's rows mid-run. Every DB suite
      // therefore namespaces its fixtures: `setup.ts` and
      // `setupPermissionFixtures` append a random suffix, `real-db.ts` prefixes
      // every id.
      ...shared,
      fileParallelism: true,
      coverage: {
        provider: "v8",
        reporter: ["text", "json", "html"],
        include: [
          "src/lib/permissions/**/*.ts",
          "src/actions/**/*.ts",
          "src/lib/**/*.ts",
          "src/app/**/*.{ts,tsx}",
        ],
        exclude: [
          "**/__tests__/**",
          "**/*.test.ts",
          "**/types.ts",
          "**/layout.tsx",
          "**/loading.tsx",
          "**/error.tsx",
          "**/not-found.tsx",
        ],
      },
    },
    resolve: {
      alias: {
        "@": path.resolve(import.meta.dirname, "./src"),
        "@wraps/core/ses-plans": path.resolve(
          import.meta.dirname,
          "../../packages/core/src/ses-plans.ts"
        ),
        "@wraps/db": path.resolve(import.meta.dirname, "../../packages/db/src"),
        "@wraps/auth": path.resolve(
          import.meta.dirname,
          "../../packages/auth/src"
        ),
        // Library's main entry uses CJS but package.json has "type": "module" — resolve to ESM bundle
        "@jalez/react-flow-smart-edge": path.resolve(
          import.meta.dirname,
          "node_modules/@jalez/react-flow-smart-edge/dist/react-flow-smart-edge.esm.js"
        ),
      },
    },
  } as UserConfig;
});
