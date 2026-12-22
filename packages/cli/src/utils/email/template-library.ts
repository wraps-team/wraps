/**
 * The CLI's side of the shared template library: which local files templates
 * import, what the server holds, and writing one file with `ifMatch`.
 *
 * Library files are the modules under `wraps/` that templates import. The
 * server compiles a pushed template against its own copy of them, so push
 * uploads them before the templates. Nothing here logs or returns file
 * contents in a message: paths only.
 */
import { createHash } from "node:crypto";
import { readFile, realpath } from "node:fs/promises";
import { dirname, join, relative, sep } from "node:path";
import type { UsableApiTarget } from "../shared/api-target.js";
import { WrapsError } from "../shared/errors.js";
import type { LockfileLibraryEntry } from "../shared/lockfile.js";
import { validateLibraryPath } from "./library-path.js";

export const sha256Hex = (content: string): string =>
  createHash("sha256").update(content, "utf8").digest("hex");

/** A value the API accepts as `ifMatch`. A lockfile is a file a person can edit. */
export const isSourceHash = (value: unknown): value is string =>
  typeof value === "string" && /^[0-9a-f]{64}$/.test(value);

// ── Discovery ──

export type LocalLibraryFile = {
  /** Relative to `wraps/`, with forward slashes. */
  path: string;
  source: string;
  sourceHash: string;
};

export type LibraryDiscovery = {
  /** Library files the selected templates import, directly or through another. */
  files: LocalLibraryFile[];
  /** Template slug → the library paths it imports, for every template. */
  imports: Map<string, Set<string>>;
  /** Files under `wraps/` a selected template imports that can't be uploaded. */
  ignored: Array<{ path: string; reason: string }>;
};

type ImportGraph = Record<
  string,
  { imports: Array<{ path: string; external?: boolean }> }
>;

const slugOf = (file: string) => file.replace(/\.tsx?$/, "");

type BuildOptions = import("esbuild").BuildOptions;

/**
 * Keep every import the server's parser counts: all but `import type`. Without
 * this, esbuild drops the ones whose names are only used as types. It replaces
 * the project's tsconfig, path aliases included.
 */
const EVERY_IMPORT: BuildOptions["tsconfigRaw"] = {
  compilerOptions: { verbatimModuleSyntax: true },
};

/** The import graph of these entries, keyed by path relative to `root`. */
async function bundleGraph(
  root: string,
  entries: string[],
  tsconfigRaw: BuildOptions["tsconfigRaw"]
): Promise<ImportGraph> {
  const { build } = await import("esbuild");
  const result = await build({
    entryPoints: entries.map((e) => join(root, e)),
    absWorkingDir: root,
    outdir: join(root, ".wraps", "_discover"),
    write: false,
    bundle: true,
    metafile: true,
    platform: "node",
    format: "esm",
    jsx: "automatic",
    // Only relative files can be library files.
    packages: "external",
    tsconfigRaw,
    logLevel: "silent",
  });
  return result.metafile.inputs;
}

/**
 * One esbuild pass over every template. A template that doesn't bundle fails
 * the whole pass, so then each is bundled alone, and the broken one is left out
 * of `graph` and named in `failed` (push's compile step reports the error).
 */
async function importGraph(
  root: string,
  entries: string[],
  tsconfigRaw: BuildOptions["tsconfigRaw"]
): Promise<{ graph: ImportGraph; failed: string[] }> {
  try {
    return {
      graph: await bundleGraph(root, entries, tsconfigRaw),
      failed: [],
    };
    // baseline:allow-next-line no-swallowed-errors — retried entry by entry below
  } catch {
    const graph: ImportGraph = {};
    const failed: string[] = [];
    for (const entry of entries) {
      try {
        Object.assign(graph, await bundleGraph(root, [entry], tsconfigRaw));
        // baseline:allow-next-line no-swallowed-errors — named in `failed`
      } catch {
        failed.push(entry);
      }
    }
    return { graph, failed };
  }
}

type TemplateImporters = {
  /** Template file name → the files that import it, relative to `wraps/`. */
  importers: Map<string, string[]>;
  /** Templates, relative to `wraps/`, whose imports couldn't be read. */
  unreadable: string[];
  /**
   * Imports the graph can't follow: the project's own package name, and a path
   * built from a variable (esbuild's pattern for it, such as `./**\/*.tsx`).
   */
  unfollowed: Array<{ importer: string; specifier: string }>;
};

/** The `name` in the nearest package.json at or above `dir`, if it has one. */
async function packageName(dir: string): Promise<string | undefined> {
  for (let at = dir; ; at = dirname(at)) {
    try {
      const { name } = JSON.parse(
        await readFile(join(at, "package.json"), "utf-8")
      );
      return typeof name === "string" && name ? name : undefined;
    } catch (err) {
      const { code } = err as NodeJS.ErrnoException;
      if (code !== "ENOENT" || at === dirname(at)) {
        return;
      }
    }
  }
}

/**
 * Who imports each template: other templates, and the files templates import.
 *
 * Two passes, because neither sees everything. The first keeps imports that are
 * never used but ignores path aliases; the second reads the project's tsconfig,
 * as push's compile does, and resolves them.
 */
export async function templateImporters(input: {
  wrapsDir: string;
  templatesDir: string;
  /** Every template file name in `templatesDir`. */
  templates: string[];
}): Promise<TemplateImporters> {
  const root = await realpath(input.wrapsDir);
  // The graph names files by their real path. Lower case, so an import that
  // differs only in case (one file on macOS) still counts.
  const keyOf = async (file: string) =>
    relative(root, await realpath(join(input.templatesDir, file)))
      .split(sep)
      .join("/")
      .toLowerCase();
  const dir = relative(input.wrapsDir, input.templatesDir).split(sep).join("/");
  const entries = input.templates.map((file) => `${dir}/${file}`);

  const found = new Map<string, Set<string>>();
  const unreadable = new Set<string>();
  // Several names on a case-sensitive disk can share a key: all of them count.
  const byKey = new Map<string, string[]>();
  for (const file of input.templates) {
    try {
      const key = await keyOf(file);
      byKey.set(key, [...(byKey.get(key) ?? []), file]);
      // baseline:allow-next-line no-swallowed-errors — a broken link, reported as unreadable
    } catch {
      unreadable.add(`${dir}/${file}`);
    }
  }
  const own = await packageName(root);
  const unfollowed = new Map<string, { importer: string; specifier: string }>();
  for (const tsconfigRaw of [EVERY_IMPORT, undefined]) {
    const { graph, failed } = await importGraph(root, entries, tsconfigRaw);
    for (const entry of failed) {
      unreadable.add(entry);
    }
    for (const [importer, { imports }] of Object.entries(graph)) {
      for (const { path, external } of imports) {
        // A relative `*` pattern is what esbuild makes of a computed `import()`
        // or `require()`. A literal relative import can be external too (one
        // that is only a type), so the `*` is what tells them apart.
        const byName = own && (path === own || path.startsWith(`${own}/`));
        const byPattern = path.startsWith(".") && path.includes("*");
        if (external && (byName || byPattern)) {
          unfollowed.set(`${importer} ${path}`, { importer, specifier: path });
        }
        const files = byKey.get(path.toLowerCase()) ?? [];
        // A file that imports itself is not an importer. With two names that
        // differ only in case, esbuild resolves either spelling to one of them,
        // so what looks like a self-import may be an import of the other.
        if (importer === path && files.length < 2) {
          continue;
        }
        for (const file of files) {
          const who = found.get(file) ?? new Set<string>();
          found.set(file, who.add(importer));
        }
      }
    }
  }
  return {
    importers: new Map(
      [...found].map(([file, who]) => [file, [...who].sort()])
    ),
    unreadable: [...unreadable].sort(),
    unfollowed: [...unfollowed.values()],
  };
}

/** Every file `entry` imports, itself excluded. */
function closureOf(graph: ImportGraph, entry: string): Set<string> {
  const seen = new Set<string>();
  const queue = [entry];
  while (queue.length > 0) {
    for (const { path } of graph[queue.pop() as string]?.imports ?? []) {
      if (graph[path] && path !== entry && !seen.has(path)) {
        seen.add(path);
        queue.push(path);
      }
    }
  }
  return seen;
}

export async function discoverLibrary(input: {
  wrapsDir: string;
  templatesDir: string;
  /** Every template file name in `templatesDir`. */
  templates: string[];
  /** The ones this run pushes (all of them without `--template`). */
  selected: string[];
}): Promise<LibraryDiscovery> {
  const root = await realpath(input.wrapsDir);
  const dir = relative(input.wrapsDir, input.templatesDir).split(sep).join("/");
  const entryOf = (file: string) => (dir ? `${dir}/${file}` : file);
  const entries = new Set(input.templates.map(entryOf));
  const { graph } = await importGraph(root, [...entries], EVERY_IMPORT);

  const imports = new Map<string, Set<string>>();
  const selected = new Set<string>();
  const ignored = new Map<string, string>();
  for (const file of input.templates) {
    const library = new Set<string>();
    for (const path of closureOf(graph, entryOf(file))) {
      const outside = path.startsWith("../");
      if (outside || entries.has(path) || path.includes("node_modules/")) {
        continue;
      }
      const valid = validateLibraryPath(path);
      if (valid.ok) {
        library.add(path);
        if (input.selected.includes(file)) {
          selected.add(path);
        }
      } else if (input.selected.includes(file)) {
        ignored.set(path, valid.reason);
      }
    }
    imports.set(slugOf(file), library);
  }

  const files = await Promise.all(
    [...selected].sort().map(async (path) => {
      const source = await readFile(join(root, path), "utf-8");
      return { path, source, sourceHash: sha256Hex(source) };
    })
  );
  return {
    files,
    imports,
    ignored: [...ignored].map(([path, reason]) => ({ path, reason })),
  };
}

// ── API ──

export type LibraryTarget = {
  target: UsableApiTarget;
  orgId?: string;
  /** Injected by tests. */
  sleep?: (ms: number) => Promise<void>;
};

const REQUEST_TIMEOUT_MS = 30_000;
const RATE_LIMIT_TRIES = 3;
/** The longest a `Retry-After` is waited out before the request counts as failed. */
const MAX_RETRY_AFTER_SECONDS = 60;

const wait = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

/** One templates request. A 429 is retried after `Retry-After`; anything else is returned. */
export async function templatesFetch(
  { target, orgId, sleep = wait }: LibraryTarget,
  path: string,
  init: { method?: "GET" | "POST" | "PUT"; body?: unknown } = {}
): Promise<Response> {
  for (let attempt = 1; ; attempt++) {
    const response = await fetch(`${target.apiBase}${path}`, {
      method: init.method ?? "GET",
      headers: {
        Authorization: `Bearer ${target.token}`,
        ...(orgId ? { "X-Organization-Id": orgId } : {}),
        ...(init.body === undefined
          ? {}
          : { "Content-Type": "application/json" }),
      },
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    const header = Number(response.headers.get("Retry-After") ?? "1");
    const seconds = Number.isFinite(header) && header >= 0 ? header : 1;
    if (
      response.status !== 429 ||
      attempt === RATE_LIMIT_TRIES ||
      seconds > MAX_RETRY_AFTER_SECONDS
    ) {
      return response;
    }
    await sleep(seconds * 1000);
  }
}

/** A failed library request: one message and code per status. `what` starts the sentence. */
async function statusError(
  what: string,
  response: Response,
  access: "read" | "write"
): Promise<WrapsError> {
  const { status } = response;
  const retry =
    access === "write"
      ? "Push again; the next push retries it."
      : "Run the command again.";
  if (status === 401) {
    return new WrapsError(
      `${what}: the API rejected your sign-in (401).`,
      "LIBRARY_NOT_AUTHENTICATED",
      "Run `wraps auth login`, or pass a valid key with --token, then retry."
    );
  }
  if (status === 403) {
    return new WrapsError(
      `${what}: you are not allowed to ${access} templates (403).`,
      "LIBRARY_FORBIDDEN",
      `Use a session or API key with template ${access} access.`
    );
  }
  if (status === 404) {
    return new WrapsError(
      access === "write"
        ? `${what}: the server has no template library (404).`
        : `${what}: the server no longer has it (404).`,
      "LIBRARY_NOT_FOUND",
      retry
    );
  }
  if (status === 429) {
    return new WrapsError(
      `${what}: too many requests (429), still refused after waiting.`,
      "LIBRARY_RATE_LIMITED",
      "Wait a minute, then retry."
    );
  }
  if (status >= 500) {
    return new WrapsError(
      `${what}: the server failed (${status}).`,
      "LIBRARY_SERVER_ERROR",
      retry
    );
  }
  const body = (await response.json().catch(() => null)) as {
    message?: unknown;
  } | null;
  const detail = typeof body?.message === "string" ? `: ${body.message}` : "";
  return new WrapsError(
    `${what}: the API refused it (${status})${detail}`,
    "LIBRARY_REFUSED",
    "Fix what the message names, then retry."
  );
}

/** A request that got no answer: a timeout or a network failure. */
function noResponseError(what: string, err: unknown): WrapsError {
  const reason = err instanceof Error ? err.message : String(err);
  return new WrapsError(
    `${what}: no response from the API (${reason}).`,
    "LIBRARY_NO_RESPONSE",
    "Check your network connection, then retry."
  );
}

export type ServerLibraryFile = {
  path: string;
  sourceHash: string;
  lastEditedFrom: string | null;
};

export type ServerLibrary =
  | { kind: "ok"; files: ServerLibraryFile[] }
  /** The API predates the library, or the organization doesn't have it. */
  | { kind: "absent" }
  | { kind: "failed"; error: WrapsError };

export async function listServerLibrary(
  to: LibraryTarget
): Promise<ServerLibrary> {
  const what = "Could not read the server's template library";
  try {
    const response = await templatesFetch(to, "/v1/templates/library");
    if (response.status === 404) {
      return { kind: "absent" };
    }
    if (!response.ok) {
      return {
        kind: "failed",
        error: await statusError(what, response, "read"),
      };
    }
    const body = (await response.json()) as { files: ServerLibraryFile[] };
    if (!Array.isArray(body.files)) {
      throw new Error("the response has no file list");
    }
    return { kind: "ok", files: body.files };
  } catch (err) {
    return { kind: "failed", error: noResponseError(what, err) };
  }
}

/** One library file's source. Throws a `WrapsError`. */
export async function getServerLibraryFile(
  to: LibraryTarget,
  path: string
): Promise<string> {
  const what = `Could not download ${path}`;
  let response: Response;
  let body: { source?: unknown } | null = null;
  try {
    response = await templatesFetch(
      to,
      `/v1/templates/library/file?${new URLSearchParams({ path })}`
    );
    if (response.ok) {
      body = (await response.json()) as { source?: unknown };
    }
  } catch (err) {
    throw noResponseError(what, err);
  }
  if (!response.ok) {
    throw await statusError(what, response, "read");
  }
  if (typeof body?.source !== "string") {
    throw noResponseError(what, new Error("the response has no source"));
  }
  return body.source;
}

// ── Upload ──

export type LibraryAction =
  /** The server already holds this content. */
  | { kind: "unchanged" }
  /** Send a PUT. No `ifMatch` overwrites whatever is there (`--force`). */
  | { kind: "upload"; ifMatch?: string; serverHash?: string }
  /** Never sent: the server's copy was edited and this project never saw it. */
  | { kind: "conflict"; error: WrapsError };

const PULL_OR_FORCE =
  "`wraps email templates pull` does not overwrite a local edit without `--yes`, and `pull --dry-run` names the files with edits. To replace the server's copy with yours, push one template that imports it: `wraps email templates push <slug> --force`. That also overwrites that template and the other files it imports.";

export function changedError(path: string): WrapsError {
  return new WrapsError(
    `${path} was changed since your last push or pull.`,
    "LIBRARY_CONFLICT",
    PULL_OR_FORCE
  );
}

/** What push does with one local library file. */
export function planUpload(input: {
  file: LocalLibraryFile;
  server: ServerLibraryFile | undefined;
  entry: LockfileLibraryEntry | undefined;
  force: boolean;
}): LibraryAction {
  const { file, server, entry, force } = input;
  if (server?.sourceHash === file.sourceHash) {
    return { kind: "unchanged" };
  }
  const serverHash = server?.sourceHash;
  if (force) {
    return { kind: "upload" };
  }
  if (!server) {
    // Never seen, or deleted on the server since: create only.
    return { kind: "upload", ifMatch: "empty" };
  }
  if (isSourceHash(entry?.remoteHash)) {
    return { kind: "upload", ifMatch: entry.remoteHash, serverHash };
  }
  // No record of this file, as in CI or a fresh clone. A CLI push replaces a
  // CLI push, as for templates.
  if (server.lastEditedFrom === "cli") {
    return { kind: "upload", ifMatch: server.sourceHash, serverHash };
  }
  return {
    kind: "conflict",
    error: new WrapsError(
      `${file.path} was last edited on the dashboard or through the API, and this project has no record of that version.`,
      "LIBRARY_CONFLICT",
      PULL_OR_FORCE
    ),
  };
}

export type UploadResult =
  | { kind: "uploaded" }
  | { kind: "unchanged" }
  | { kind: "failed"; error: WrapsError };

export async function uploadLibraryFile(
  to: LibraryTarget,
  file: LocalLibraryFile,
  ifMatch: string | undefined
): Promise<UploadResult> {
  const what = `Could not upload ${file.path}`;
  try {
    const response = await templatesFetch(to, "/v1/templates/library/file", {
      method: "PUT",
      body: {
        path: file.path,
        source: file.source,
        ifMatch,
        client: "cli",
      },
    });
    if (response.ok) {
      const body = (await response.json()) as { unchanged?: boolean };
      return { kind: body.unchanged ? "unchanged" : "uploaded" };
    }
    if (response.status === 409) {
      const body = (await response.json().catch(() => null)) as {
        current?: { sourceHash?: string } | null;
      } | null;
      // The content is already there, from a write whose reply was lost.
      return body?.current?.sourceHash === file.sourceHash
        ? { kind: "unchanged" }
        : { kind: "failed", error: changedError(file.path) };
    }
    return {
      kind: "failed",
      error: await statusError(what, response, "write"),
    };
  } catch (err) {
    return { kind: "failed", error: noResponseError(what, err) };
  }
}
