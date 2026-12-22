/**
 * Which paths may name a library file (a module a template imports, stored
 * per org in `template_library_file`). Paths are relative to the project's
 * `wraps/` directory, as in the engine's module set.
 *
 * The CLI keeps a copy of this function (it doesn't depend on the store);
 * both are tested against `__tests__/library-paths.json`. Change both.
 *
 * Why these rules: the engine resolves only the exact path, `.tsx`, `.ts`,
 * `index.tsx` and `index.ts`, and parses every file as TSX, so a `.json` file
 * would make an importer unparseable. ASCII-only segments leave nothing to
 * normalise and rule out `.`, `..` and dot folders. A top-level
 * `templates/<name>.ts(x)` without a leading `_` is a template entry (the
 * CLI's `discoverTemplates`), and `wraps.config.ts` is the project config.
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
