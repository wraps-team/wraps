import {
  type DbOrTx,
  eq,
  type TemplateEngineIssue,
  templateLibraryFile,
} from "@wraps/db";
import {
  bundleHashOf,
  type ModuleSet,
  parse,
  sourceHash,
} from "@wraps/template-engine";
import {
  type CompilerResult,
  DEFAULT_COMPILE_TIMEOUT_MS,
  type StoreLogger,
  type TemplateCompiler,
} from "./context";

/** The org's library files: path → source. */
export type LibraryFiles = Record<string, string>;

export async function loadLibraryFiles(
  db: DbOrTx,
  organizationId: string
): Promise<LibraryFiles> {
  const rows = await db
    .select({
      path: templateLibraryFile.path,
      source: templateLibraryFile.source,
    })
    .from(templateLibraryFile)
    .where(eq(templateLibraryFile.organizationId, organizationId));
  return Object.fromEntries(rows.map((r) => [r.path, r.source]));
}

/** The template's path in the module set (design §1.2): `templates/<slug>.tsx` unless the CLI said otherwise. */
export function entryPathFor(t: {
  id: string;
  slug?: string | null;
  cliProjectPath?: string | null;
}): string {
  return t.cliProjectPath ?? `templates/${t.slug ?? t.id}.tsx`;
}

export type EngineSkipped = { ran: false };

export type EngineRan = {
  ran: true;
  /** `codeOnly === false` and no issues: the only output a caller may store as compiled. */
  compiled: boolean;
  /** Null when the engine threw. */
  result: CompilerResult | null;
  /**
   * Resolved import closure (module-set paths), even for a code-only template
   * or a compile that was rejected or timed out. Null only when the closure
   * itself can't be computed (the entry doesn't parse): "unknown", never
   * "imports nothing".
   */
  libraryImports: string[] | null;
  /** `{ path: sourceHash }` for each closure path. */
  libraryHashes: Record<string, string>;
  /** Set only when compiled and the closure is known. */
  bundleHash: string | null;
  /** The engine's issues (empty when it threw). */
  issues: TemplateEngineIssue[];
};

export type EngineOutcome = EngineSkipped | EngineRan;

export type EngineInput = {
  source: string | null;
  channel: "email" | "sms";
  sourceFormat: "tiptap" | "react-email";
  entry: string;
  library: LibraryFiles;
  compile: TemplateCompiler;
  timeoutMs?: number;
  log?: StoreLogger;
};

class CompileTimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(`template compile exceeded ${timeoutMs} ms`);
    this.name = "CompileTimeoutError";
  }
}

/** The compiler gets the budget, and the store enforces it too. */
async function compileWithin(
  compile: TemplateCompiler,
  moduleSet: ModuleSet,
  timeoutMs: number
): Promise<CompilerResult> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new CompileTimeoutError(timeoutMs)),
      timeoutMs
    );
  });
  try {
    return await Promise.race([compile(moduleSet, { timeoutMs }), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/** SMS, tiptap and source-less templates never reach the engine. */
export function skipsEngine(input: {
  source: string | null;
  channel: "email" | "sms";
  sourceFormat: "tiptap" | "react-email";
}): boolean {
  return (
    input.source === null ||
    input.channel === "sms" ||
    input.sourceFormat !== "react-email"
  );
}

export function libraryHashesFor(
  paths: readonly string[] | null,
  library: LibraryFiles
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const path of paths ?? []) {
    const text = library[path];
    if (text !== undefined) {
      out[path] = sourceHash(text);
    }
  }
  return out;
}

/**
 * Compile `source` as the entry of a module set made of the org's library
 * files with the injected compiler. Never throws: a compiler error or
 * timeout is logged and reported as "not compiled", so it can never fail a
 * write that succeeds today.
 */
export async function runEngine(input: EngineInput): Promise<EngineOutcome> {
  if (skipsEngine(input)) {
    return { ran: false };
  }
  const moduleSet: ModuleSet = {
    entry: input.entry,
    files: { ...input.library, [input.entry]: input.source as string },
  };
  let result: CompilerResult;
  try {
    // A compiler reports template problems (syntax errors included) as
    // issues; a rejection is the renderer failing or timing out.
    result = await compileWithin(
      input.compile,
      moduleSet,
      input.timeoutMs ?? DEFAULT_COMPILE_TIMEOUT_MS
    );
  } catch (err) {
    if (err instanceof CompileTimeoutError) {
      input.log?.warn(
        "template-store: compile timed out; storing as not compiled",
        {
          entry: input.entry,
        }
      );
    } else {
      input.log?.error(
        "template-store: compile failed; storing as not compiled",
        err,
        {
          entry: input.entry,
        }
      );
    }
    // The closure doesn't need the compiler, so a rejection still records
    // what the template imports: 096's "used by" and library fan-out must
    // not skip a template because its renderer timed out.
    const libraryImports = closureOf(moduleSet);
    return {
      ran: true,
      compiled: false,
      result: null,
      libraryImports,
      libraryHashes: libraryHashesFor(libraryImports, input.library),
      bundleHash: null,
      issues: [],
    };
  }
  const compiled = !result.codeOnly && result.issues.length === 0;
  const libraryImports = closureOf(moduleSet);
  return {
    ran: true,
    compiled,
    result,
    libraryImports,
    libraryHashes: libraryHashesFor(libraryImports, input.library),
    bundleHash: compiled
      ? bundleHashFor(moduleSet, libraryImports, input)
      : null,
    issues: result.issues.map((i) => ({ at: i.at, message: i.message })),
  };
}

/**
 * The import closure, or null when the entry does not parse (compile has
 * already reported why).
 */
function closureOf(moduleSet: ModuleSet): string[] | null {
  try {
    return parse(moduleSet).libraryImports;
  } catch {
    return null;
  }
}

/**
 * The bundle hash over the closure already computed, or null ("unknown")
 * if it can't be had. Never throws: after plan 097 the renderer's caps may
 * differ from the in-process parse, and a hash must never fail a write.
 */
function bundleHashFor(
  moduleSet: ModuleSet,
  libraryImports: string[] | null,
  input: EngineInput
): string | null {
  if (libraryImports === null) {
    input.log?.warn(
      "template-store: compiled but the import closure is unknown; storing no bundle hash",
      { entry: input.entry }
    );
    return null;
  }
  try {
    return bundleHashOf(moduleSet, libraryImports);
  } catch (err) {
    input.log?.error(
      "template-store: bundle hash failed; storing no bundle hash",
      err,
      { entry: input.entry }
    );
    return null;
  }
}
