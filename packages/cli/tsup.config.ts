import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { defineConfig } from "tsup";

/**
 * Ship `@react-email/tailwind` as this workspace patches it, for
 * src/utils/email/tailwind-variants.ts to use on a customer's install.
 */
async function copyPatchedTailwind() {
  const dist = dirname(
    createRequire(import.meta.url).resolve("@react-email/tailwind")
  );
  const { version } = JSON.parse(
    await readFile(join(dist, "../package.json"), "utf-8")
  );
  if (version !== "2.0.7") {
    throw new Error(
      `@react-email/tailwind is ${version}: the CLI only repairs 2.0.7`
    );
  }
  const out = "dist/react-email-tailwind";
  await mkdir(out, { recursive: true });
  for (const file of ["index.mjs", "index.cjs"]) {
    const source = await readFile(join(dist, file), "utf-8");
    if (!source.includes("wraps patch")) {
      throw new Error(`@react-email/tailwind/dist/${file} is not patched`);
    }
    await writeFile(join(out, file), source);
  }
  // Its MIT license. "license" stays out of the name: `pnpm pack` leaves the
  // repo's LICENSE out of the tarball when a packed file already has it.
  await copyFile(join(dist, "../license.md"), join(out, "react-email.MIT.md"));
}

export default defineConfig({
  entry: ["src/cli.ts"],
  format: ["esm"],
  dts: false, // bin-only package (no types/exports) — declaration emit is unused
  clean: false, // Don't clean - console UI and Lambda bundles are already built here
  shims: true,
  splitting: false,
  bundle: true,
  minify: false, // Keep readable for debugging
  sourcemap: true,
  target: "node24",
  outDir: "dist",
  noExternal: [
    "@wraps.dev/email-check",
    "@wraps/core",
    "@wraps/db",
    "@wraps/template-render",
  ], // Bundle workspace packages into CLI
  onSuccess: async () => {
    await copyPatchedTailwind();
    // Make CLI executable
    await import("node:fs/promises").then((fs) =>
      fs.chmod("dist/cli.js", 0o755)
    );
  },
});
