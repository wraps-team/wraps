import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { OnLoadResult, Plugin } from "esbuild";

/**
 * `@react-email/tailwind` 2.0.x with `tailwindcss` 4.3.3+ inlines every `sm:`,
 * `max-*:` and `dark:` class as if it had no condition
 * (resend/react-email#3662). The workspace patches 2.0.7 with pnpm, which a
 * customer's install doesn't have. So the CLI ships the patched files (see
 * tsup.config.ts) and hands esbuild those in place of the published ones.
 */

/** sha256 of the published 2.0.7 files. Only these exact bytes are replaced. */
const PUBLISHED: Record<string, string> = {
  "index.mjs":
    "29f7e85b9ea29cf51603cc8913aab8cf88cee143d85229cff531f72bf9d56dd8",
  "index.cjs":
    "03dc52b546dc297318d59e14c03277e82b3129095e9c5bcb455b64505ccc2d9d",
};

const TAILWIND_ENTRY =
  /[\\/]@react-email[\\/]tailwind[\\/]dist[\\/]index\.(?:mjs|cjs|js)$/;

/** A built CLI has the files beside it. From source: the workspace's install. */
function defaultRepairedDir(): string {
  const shipped = fileURLToPath(
    new URL("./react-email-tailwind/", import.meta.url)
  );
  return existsSync(shipped)
    ? shipped
    : dirname(createRequire(import.meta.url).resolve("@react-email/tailwind"));
}

function readRepaired(file: string, dir?: string): string | undefined {
  try {
    const source = readFileSync(
      join(dir ?? defaultRepairedDir(), file),
      "utf-8"
    );
    // Without the marker this is a published copy, such as the customer's own.
    return source.includes("wraps patch") ? source : undefined;
    // baseline:allow-next-line no-swallowed-errors — the caller reports a missing copy
  } catch {
    return;
  }
}

const versionOf = (packageJson: string): string =>
  JSON.parse(readFileSync(packageJson, "utf-8")).version;

/** 4.3.3 is the first tailwindcss to write a variant as an at-rule around its rule. */
function breaksVariants(tailwindcss: string): boolean {
  const [major = 0, minor = 0, patch = 0] = tailwindcss
    .split(/[.-]/)
    .map(Number);
  return major === 4 && (minor > 3 || (minor === 3 && patch >= 3));
}

/**
 * Use one instance for every build of a command run: `warn` is called at most
 * once per instance.
 */
export function tailwindVariantsPlugin(
  warn: (message: string) => void,
  repairedDir?: string
): Plugin {
  let warned = false;
  const warnOnce = (message: string) => {
    if (!warned) {
      warned = true;
      warn(message);
    }
  };

  /** What esbuild should load for `path`. Nothing: the file as it is. */
  function load(path: string): OnLoadResult | undefined {
    const dist = dirname(path);
    const file = basename(path);
    const published =
      PUBLISHED[file] ===
      createHash("sha256").update(readFileSync(path)).digest("hex");
    const repaired = published ? readRepaired(file, repairedDir) : undefined;
    if (repaired !== undefined) {
      return { contents: repaired, loader: "js", resolveDir: dist };
    }

    // Nothing to swap in. Does this install get the classes wrong?
    const version = versionOf(join(dist, "../package.json"));
    if (!(published || /^2\.0\.[0-6]$/.test(version))) {
      return;
    }
    const tailwindcss = versionOf(
      createRequire(path).resolve("tailwindcss/package.json")
    );
    if (!breaksVariants(tailwindcss)) {
      return;
    }
    if (published) {
      return {
        errors: [
          {
            text: "The Wraps CLI's repaired copy of @react-email/tailwind is missing, so classes such as sm: and dark: would apply at every screen size and mode. Reinstall the CLI.",
          },
        ],
      };
    }
    warnOnce(
      `@react-email/tailwind ${version} with tailwindcss ${tailwindcss}: classes such as sm: and dark: will apply at every screen size and mode. Update @react-email/components to 1.0.12 to fix it.`
    );
    return;
  }

  return {
    name: "wraps-tailwind-variants",
    setup(build) {
      build.onLoad({ filter: TAILWIND_ENTRY }, ({ path }) => {
        try {
          return load(path);
          // baseline:allow-next-line no-swallowed-errors — warned, and esbuild loads the file itself
        } catch {
          // Yarn Plug'n'Play keeps packages in zips, which esbuild reads and
          // Node can't. The check must not fail a build esbuild can do.
          warnOnce(
            "The Wraps CLI couldn't check @react-email/tailwind, so classes such as sm: and dark: may apply at every screen size and mode. With Yarn Plug'n'Play, set nodeLinker: node-modules."
          );
          return;
        }
      });
    },
  };
}
