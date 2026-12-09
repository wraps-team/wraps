/**
 * @vitest-environment node
 */

// The island is served from public/canvas under a content-hashed name that island-url.ts (committed) names. This
// rebuilds it in memory, as `build` does, so a source change without a re-generated island-url.ts fails here.
import { resolve } from "node:path";
import { gzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { ISLAND_PATH } from "../island/island-url";

type BuildScript = {
  bundleIsland: () => Promise<Uint8Array>;
  islandPath: (bytes: Uint8Array) => string;
};

const SCRIPT = resolve(
  import.meta.dirname,
  "../../../../../scripts/build-canvas-island.mjs"
);

describe("the canvas island asset", () => {
  it("island-url.ts names the island the build makes from this source, and it stays under 100 kB gzip", async () => {
    const { bundleIsland, islandPath } = (await import(
      /* @vite-ignore */ SCRIPT
    )) as BuildScript;
    const bytes = await bundleIsland();
    expect(ISLAND_PATH).toBe(islandPath(bytes));
    expect(gzipSync(bytes).length).toBeLessThan(100_000);
    const text = new TextDecoder().decode(bytes);
    // A classic script: one IIFE, no module syntax, no zod.
    expect(text.startsWith(`"use strict";(()=>{`)).toBe(true);
    expect(text).not.toMatch(/^\s*(import|export)\b/m);
    expect(text).not.toContain("ZodError");
  }, 60_000);
});
