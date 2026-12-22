/**
 * The library step of `wraps email templates push`: decide what to upload
 * before anything is written, upload it, and say which templates that
 * affects.
 */
import { resolve } from "node:path";
import type { WrapsError } from "../shared/errors.js";
import type { Lockfile } from "../shared/lockfile.js";
import {
  changedError,
  discoverLibrary,
  type LibraryAction,
  type LibraryTarget,
  type LocalLibraryFile,
  listServerLibrary,
  planUpload,
  uploadLibraryFile,
} from "./template-library.js";

export type LibraryStep = {
  file: LocalLibraryFile;
  action: LibraryAction | { kind: "failed"; error: WrapsError };
};

export type LibraryPlan = {
  steps: LibraryStep[];
  skipped: Array<{ path: string; reason: string }>;
  /** Template slug → the library paths it imports. */
  imports: Map<string, Set<string>>;
  /** Printed with `--verbose` only. */
  verbose: string[];
  /** Printed always. */
  notice?: string;
  /** The server's library couldn't be read, so every file counts as failed. */
  listError?: WrapsError;
};

export type LibraryOutcome = {
  uploaded: string[];
  unchanged: string[];
  /** Not on the server: refused, or the upload failed. */
  problems: Array<{ path: string; error: WrapsError }>;
};

/** The `library` object of `--json`. */
export type LibraryReport = {
  uploaded: string[];
  unchanged: string[];
  conflicts: Array<{
    path: string;
    code: string;
    message: string;
    /** Templates held back because they import the file. */
    templates: string[];
  }>;
  skipped: Array<{ path: string; reason: string }>;
  /** Uploaded files and the templates SES still holds an older build of. */
  behind: Array<{ path: string; templates: string[] }>;
};

export async function planLibraryPush(input: {
  wrapsDir: string;
  templatesDir: string;
  templates: string[];
  selected: string[];
  lockfile: Lockfile;
  /** null when no dashboard is configured. */
  to: LibraryTarget | null;
  force: boolean;
}): Promise<LibraryPlan> {
  const plan: LibraryPlan = {
    steps: [],
    skipped: [],
    imports: new Map(),
    verbose: [],
  };
  if (!input.to) {
    return plan;
  }

  const discovery = await discoverLibrary(input);
  plan.imports = discovery.imports;
  for (const { path, reason } of discovery.ignored) {
    plan.skipped.push({ path, reason });
    plan.verbose.push(`Not uploading ${path}: ${reason}`);
  }
  const { files } = discovery;
  if (files.length === 0) {
    return plan;
  }
  const skipAll = (reason: string) => {
    plan.skipped.push(...files.map(({ path }) => ({ path, reason })));
    return plan;
  };

  // The server resolves a template's imports from templates/<slug>.tsx.
  if (resolve(input.templatesDir) !== resolve(input.wrapsDir, "templates")) {
    plan.notice = `Library files are only uploaded when templatesDir is "./templates", so ${files.length} imported file(s) were not.`;
    return skipAll('templatesDir is not "./templates"');
  }

  const server = await listServerLibrary(input.to);
  if (server.kind === "absent") {
    plan.verbose.push(
      "This API has no template library for your organization, so library files were not uploaded."
    );
    return skipAll("the API has no template library for this organization");
  }
  if (server.kind === "failed") {
    plan.listError = server.error;
    plan.steps = files.map((file) => ({
      file,
      action: { kind: "failed", error: server.error },
    }));
    return plan;
  }

  const byPath = new Map(server.files.map((f) => [f.path, f]));
  plan.steps = files.map((file) => ({
    file,
    action: planUpload({
      file,
      server: byPath.get(file.path),
      entry: input.lockfile.library[file.path],
      force: input.force,
    }),
  }));
  return plan;
}

/** Whether the plan has anything to upload or report as not uploaded. */
export const hasLibraryWork = (plan: LibraryPlan) =>
  plan.steps.some((s) => s.action.kind !== "unchanged");

/** What an upload of this plan is expected to do. Sends nothing. */
export function previewLibraryPush(plan: LibraryPlan): LibraryOutcome {
  const outcome: LibraryOutcome = {
    uploaded: [],
    unchanged: [],
    problems: [],
  };
  for (const { file, action } of plan.steps) {
    const { path } = file;
    if (action.kind === "unchanged") {
      outcome.unchanged.push(path);
    } else if (action.kind !== "upload") {
      outcome.problems.push({ path, error: action.error });
    } else if (action.serverHash && action.ifMatch !== action.serverHash) {
      outcome.problems.push({ path, error: changedError(path) });
    } else {
      outcome.uploaded.push(path);
    }
  }
  return outcome;
}

/** Records the files the server now holds, as `ifMatch` for the next push. */
export function recordSynced(
  lockfile: Lockfile,
  plan: LibraryPlan,
  paths: string[]
): boolean {
  let changed = false;
  for (const { file } of plan.steps) {
    if (!paths.includes(file.path)) {
      continue;
    }
    const entry = lockfile.library[file.path];
    const hash = file.sourceHash;
    if (entry?.remoteHash !== hash || entry.localHash !== hash) {
      lockfile.library[file.path] = { remoteHash: hash, localHash: hash };
      changed = true;
    }
  }
  return changed;
}

/** Sends the plan's uploads one at a time. */
export async function runLibraryPush(
  plan: LibraryPlan,
  to: LibraryTarget,
  on: {
    uploaded: (path: string) => void;
    failed: (error: WrapsError) => void;
  }
): Promise<LibraryOutcome> {
  const outcome: LibraryOutcome = {
    uploaded: [],
    unchanged: [],
    problems: [],
  };
  const problem = (path: string, error: WrapsError) => {
    outcome.problems.push({ path, error });
    // A failed list is one failure, however many files it covers.
    if (error !== plan.listError || outcome.problems.length === 1) {
      on.failed(error);
    }
  };
  for (const { file, action } of plan.steps) {
    if (action.kind === "unchanged") {
      outcome.unchanged.push(file.path);
    } else if (action.kind !== "upload") {
      problem(file.path, action.error);
    } else {
      const result = await uploadLibraryFile(to, file, action.ifMatch);
      if (result.kind === "failed") {
        problem(file.path, result.error);
      } else {
        outcome[result.kind].push(file.path);
        if (result.kind === "uploaded") {
          on.uploaded(file.path);
        }
      }
    }
  }
  return outcome;
}

const importers = (plan: LibraryPlan, path: string) =>
  [...plan.imports]
    .filter(([, paths]) => paths.has(path))
    .map(([slug]) => slug)
    .sort();

/** Templates that import a file the server doesn't have this version of. */
export function heldTemplates(
  plan: LibraryPlan,
  outcome: LibraryOutcome
): Set<string> {
  return new Set(outcome.problems.flatMap((p) => importers(plan, p.path)));
}

export function libraryReport(input: {
  plan: LibraryPlan;
  outcome: LibraryOutcome;
  /** Templates this run compiled, so would have pushed. */
  compiled: string[];
  /** Templates whose new HTML is in SES after this run. */
  inSes: string[];
}): LibraryReport {
  const { plan, outcome, compiled, inSes } = input;
  return {
    uploaded: outcome.uploaded,
    unchanged: outcome.unchanged,
    conflicts: outcome.problems.map(({ path, error }) => ({
      path,
      code: error.code,
      message: error.message,
      templates: importers(plan, path).filter((s) => compiled.includes(s)),
    })),
    skipped: plan.skipped,
    behind: outcome.uploaded
      .map((path) => ({
        path,
        templates: importers(plan, path).filter((s) => !inSes.includes(s)),
      }))
      .filter((b) => b.templates.length > 0),
  };
}
