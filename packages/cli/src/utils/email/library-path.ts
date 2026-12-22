/**
 * Which paths under `wraps/` may name a library file: a module templates
 * import, stored per organization on the server.
 *
 * A copy of `validateLibraryPath` in `@wraps/template-store`, which the
 * published CLI doesn't depend on. Both are tested against
 * `template-store/src/__tests__/library-paths.json`. Change both.
 *
 * The CLI applies it twice: to choose what to upload, and before writing any
 * path the server sends, so a pulled path can't leave `wraps/`.
 */

export type LibraryPathRule =
  | "segment"
  | "node_modules"
  | "length"
  | "extension"
  | "config"
  | "template";

export type LibraryPathResult =
  | { ok: true }
  | { ok: false; rule: LibraryPathRule; reason: string };

export const MAX_LIBRARY_PATH_LENGTH = 256;

const SEGMENT = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$/;
const TEMPLATE_ENTRY = /^templates\/([^/]+)\.tsx?$/;

export function validateLibraryPath(path: string): LibraryPathResult {
  if (path.length > MAX_LIBRARY_PATH_LENGTH) {
    return {
      ok: false,
      rule: "length",
      reason: `the path is ${path.length} characters; the limit is ${MAX_LIBRARY_PATH_LENGTH}`,
    };
  }
  const segments = path.split("/");
  const bad = segments.find((s) => !SEGMENT.test(s));
  if (bad !== undefined) {
    return {
      ok: false,
      rule: "segment",
      reason: `${JSON.stringify(path)} has an invalid segment: each "/"-separated part must be 1-128 ASCII letters, digits, "_", "." or "-", and start with a letter, digit or "_"`,
    };
  }
  if (segments.includes("node_modules")) {
    return {
      ok: false,
      rule: "node_modules",
      reason: `${path} is inside node_modules`,
    };
  }
  if (
    !(path.endsWith(".ts") || path.endsWith(".tsx")) ||
    path.endsWith(".d.ts")
  ) {
    return {
      ok: false,
      rule: "extension",
      reason: `${path} must end in .ts or .tsx (not .d.ts)`,
    };
  }
  if (path === "wraps.config.ts") {
    return {
      ok: false,
      rule: "config",
      reason: "wraps.config.ts is the project config, not a library file",
    };
  }
  const entry = TEMPLATE_ENTRY.exec(path);
  if (entry && !entry[1]?.startsWith("_")) {
    return {
      ok: false,
      rule: "template",
      reason: `${path} is a template entry, not a library file (name it templates/_${entry[1]}.tsx or move it out of templates/)`,
    };
  }
  return { ok: true };
}
