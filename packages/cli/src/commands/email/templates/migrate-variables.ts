/**
 * `wraps email templates migrate-variables [files...]`: preview the `{{name}}`
 * strings people typed into local templates as React props.
 *
 * The API works out the change (the CLI has no parser for it). This command
 * changes no template or library file. Source, diffs, variable names and paths go to the
 * terminal only, never to telemetry.
 */

import { existsSync } from "node:fs";
import { lstat, readFile, realpath } from "node:fs/promises";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from "node:path";
import * as clack from "@clack/prompts";
import pc from "picocolors";
import { trackCommand, trackError } from "../../../telemetry/events.js";
import { lineDiff } from "../../../utils/email/line-diff.js";
import {
  discoverTemplates,
  loadWrapsConfig,
} from "../../../utils/email/template-compiler.js";
import {
  type LibraryTarget,
  ownPackage,
  templateImporters,
  templatesFetch,
} from "../../../utils/email/template-library.js";
import {
  checkApiTarget,
  resolveApiTarget,
} from "../../../utils/shared/api-target.js";
import { errors, WrapsError } from "../../../utils/shared/errors.js";
import {
  isJsonMode,
  jsonError,
  jsonSuccess,
} from "../../../utils/shared/json-output.js";
import { DeploymentProgress } from "../../../utils/shared/output.js";
import { resolvePushOrg } from "../../../utils/shared/push-org.js";

type TemplatesMigrateVariablesOptions = {
  files?: string[];
  json?: boolean;
  token?: string;
  /** The raw arguments, to refuse flags this command doesn't take. */
  argv?: string[];
};

const COMMAND = "email.templates.migrate-variables";
const TRACKED = "email:templates:migrate-variables";
const ROUTE = "/v1/templates/migrate-variables";
/** The most characters of source the route takes. */
const MAX_SOURCE = 512_000;
const FLAGS = new Set(["--dry-run", "--json", "-j", "--token", "--verbose"]);
type Site = { line: number; column: number };

type Answer = {
  source: string;
  migrated: Array<{ site: Site; kind: "bare" | "engine-only" }>;
  skipped: Array<{ site: Site; reason: string }>;
};

type FileResult = {
  /** Relative to `wraps/`, or as typed for a file outside it. */
  path: string;
  migrated: Answer["migrated"];
  skipped: Answer["skipped"];
  error?: { code: string; message: string };
};

type Job = {
  result: FileResult;
  /** How the terminal names it: a path the user can open. */
  name: string;
  file: string;
  /** What was read and sent. */
  bytes?: Buffer;
  answer?: Answer;
};

const label = (path: string): string =>
  path.startsWith("..") || isAbsolute(path) ? path : `wraps/${path}`;

const posix = (path: string): string => path.split(sep).join("/");

const errorCode = (err: unknown): string =>
  (err as NodeJS.ErrnoException).code ?? "unknown error";

function refuse(job: Job, code: string, message: string): void {
  job.result.error = { code, message };
}

const newJob = (path: string, file: string, name = label(path)): Job => ({
  result: { path, migrated: [], skipped: [] },
  name,
  file,
});

const list = (jobs: Job[]): string =>
  jobs.map((j) => j.name).join(", ") || "none";

/**
 * An unknown flag takes the next argument as its value, so a misspelled one
 * would drop a file name, and the run would take every template.
 */
function checkFlags(options: TemplatesMigrateVariablesOptions): void {
  const argv = options.argv ?? [];
  for (let i = 0; i < argv.length && argv[i] !== "--"; i++) {
    const token = argv[i];
    if (token === "--token" || token.startsWith("--token=")) {
      // The parser takes no value that starts with a dash: what follows is a
      // flag of its own, and reading it as the value would hide it from here.
      const value =
        token === "--token" ? argv[++i] : token.slice("--token=".length);
      if (!value || value.startsWith("-")) {
        throw errors.invalidFlagUsage(
          "--token needs a value. Nothing was sent.",
          "Pass the key after --token, or leave --token out to use WRAPS_API_KEY or your saved sign-in."
        );
      }
      continue;
    }
    if (token.startsWith("-") && !FLAGS.has(token)) {
      const name = token.split("=")[0];
      throw errors.invalidFlagUsage(
        `migrate-variables doesn't take ${FLAGS.has(name) ? token : name}. Nothing was sent.`,
        "It takes --dry-run, --json, --token and --verbose. Name files as arguments: wraps email templates migrate-variables wraps/templates/welcome.tsx"
      );
    }
  }
}

/** The templates to migrate: every one, or those named. */
async function selectFiles(
  wrapsDir: string,
  templatesDir: string,
  templates: string[],
  named: string[]
): Promise<Job[]> {
  const template = (file: string) => newJob(`templates/${file}`, file);
  if (named.length === 0) {
    return templates.map(template);
  }
  const dir = await realpath(templatesDir);
  const jobs = new Map<string, Job>();
  for (const name of named) {
    const fromCwd = resolve(process.cwd(), name);
    const path = existsSync(fromCwd) ? fromCwd : resolve(wrapsDir, name);
    const file = basename(path);
    const found = existsSync(path);
    if (
      found &&
      templates.includes(file) &&
      (await realpath(dirname(path))) === dir
    ) {
      jobs.set(file, template(file));
      continue;
    }
    const inWraps = posix(relative(wrapsDir, path));
    const asTyped =
      !found ||
      inWraps === ".." ||
      inWraps.startsWith("../") ||
      isAbsolute(inWraps);
    const job = asTyped ? newJob(name, file, name) : newJob(inWraps, file);
    refuse(
      job,
      found ? "NOT_A_TEMPLATE" : "NOT_FOUND",
      found
        ? "not a template file in wraps/templates, so it was not sent."
        : "no such file."
    );
    jobs.set(path, job);
  }
  return [...jobs.values()];
}

/** Read a template to send, or say on its result why it can't be. */
async function readTemplate(
  job: Job,
  templatesDir: string,
  importers: string[] | undefined
): Promise<void> {
  const path = join(templatesDir, job.file);
  if ((await lstat(path)).isSymbolicLink()) {
    refuse(
      job,
      "SYMLINK",
      "it is a symlink, so it was not sent. Edit the file it points to by hand."
    );
    return;
  }
  if (importers) {
    refuse(
      job,
      "IMPORTED",
      `${importers.map(label).join(", ")} ${importers.length === 1 ? "imports" : "import"} it, so it was not sent: rewriting it could drop a variable that an importing file doesn't pass, such as an unsubscribe link.`
    );
    return;
  }
  let bytes: Buffer;
  try {
    bytes = await readFile(path);
  } catch (err) {
    refuse(job, "READ_FAILED", `it could not be read (${errorCode(err)}).`);
    return;
  }
  const source = bytes.toString("utf-8");
  if (!Buffer.from(source, "utf-8").equals(bytes)) {
    refuse(
      job,
      "NOT_UTF8",
      "it is not valid UTF-8, so it was not sent. Save it as UTF-8, then run the command again."
    );
    return;
  }
  if (source.length > MAX_SOURCE) {
    refuse(
      job,
      "TOO_LARGE",
      "it is over 512,000 characters, the most the API takes, so it was not sent. Split it, or edit its variables by hand."
    );
    return;
  }
  job.bytes = bytes;
}

/** Why the whole run stops. */
function apiError(
  status: number,
  path: string,
  loginCommand: string
): WrapsError {
  const stopped = `Stopped at ${label(path)}.`;
  if (status === 401) {
    return new WrapsError(
      `The API rejected your sign-in (401). ${stopped}`,
      "NOT_AUTHENTICATED",
      `Run \`${loginCommand}\`, or pass a valid key with --token.`
    );
  }
  if (status === 403) {
    return new WrapsError(
      `You are not allowed to read templates (403). ${stopped}`,
      "FORBIDDEN",
      "Use a session or API key that can read templates (API key scope campaigns:read)."
    );
  }
  if (status === 404) {
    return new WrapsError(
      `Migrating template variables is not available for this account. ${stopped}`,
      "NOT_AVAILABLE",
      "If you belong to several organizations, check `org` in wraps/wraps.config.ts. An API key uses its own organization. If you set WRAPS_API_URL or run your own API, check the address and that its version has this command."
    );
  }
  if (status === 429) {
    return new WrapsError(
      `Too many requests (429). ${stopped}`,
      "RATE_LIMITED",
      "Wait a minute, then run the command again. If it happens again, name fewer files."
    );
  }
  const retry = "Run the command again. If it keeps failing, contact support.";
  if (status >= 500) {
    return new WrapsError(
      `The API failed (${status}). ${stopped}`,
      "SERVER_ERROR",
      retry
    );
  }
  return new WrapsError(
    `The API refused the request (${status}). ${stopped}`,
    "API_ERROR",
    retry
  );
}

const isSite = (value: unknown): boolean => {
  const site = (value as { site?: Partial<Site> } | null)?.site;
  return typeof site?.line === "number" && typeof site.column === "number";
};

function isAnswer(body: unknown): body is Answer {
  const answer = body as Partial<Answer> | null;
  return (
    typeof answer?.source === "string" &&
    Array.isArray(answer.migrated) &&
    answer.migrated.every(isSite) &&
    Array.isArray(answer.skipped) &&
    answer.skipped.every(isSite)
  );
}

/** Send one template. Records a refusal of this file; throws for the rest. */
async function send(to: LibraryTarget, job: Job): Promise<void> {
  const { path } = job.result;
  let response: Response;
  let body: unknown;
  try {
    response = await templatesFetch(to, ROUTE, {
      method: "POST",
      body: { source: job.bytes?.toString("utf-8"), path },
    });
    body = await response.json().catch(() => null);
  } catch (err) {
    throw new WrapsError(
      `Could not reach the Wraps API (${err instanceof Error ? err.message : String(err)}). Stopped at ${label(path)}.`,
      "NETWORK_ERROR",
      "Check your network connection and WRAPS_API_URL, then run the command again."
    );
  }
  if ([400, 413, 422].includes(response.status)) {
    const text = (body as { error?: unknown } | null)?.error;
    const detail =
      typeof text === "string"
        ? `: ${text.replace(/^template\.tsx: /, "")}`
        : "";
    refuse(
      job,
      "REJECTED",
      `the API refused it (${response.status})${detail}. Fix what that names, or edit its variables by hand.`
    );
    return;
  }
  if (!response.ok) {
    throw apiError(response.status, path, to.target.loginCommand);
  }
  if (!isAnswer(body)) {
    throw new WrapsError(
      `The API sent a response this command could not read. Stopped at ${label(path)}.`,
      "API_ERROR",
      "Update the CLI and run the command again. If it keeps failing, contact support."
    );
  }
  job.answer = body;
  job.result.migrated = body.migrated;
  job.result.skipped = body.skipped;
}

const positions = (sites: Array<{ site: Site }>): string =>
  sites.map(({ site }) => `${site.line}:${site.column}`).join(", ");

const count = (n: number): string => `${n} ${n === 1 ? "site" : "sites"}`;

function printDiff(job: Job): void {
  const before = job.bytes?.toString("utf-8") ?? "";
  for (const line of lineDiff(before, job.answer?.source ?? before)) {
    let color = (text: string) => text;
    if (line.startsWith("+")) {
      color = pc.green;
    } else if (line.startsWith("-")) {
      color = pc.red;
    } else if (line.startsWith("@@")) {
      color = pc.cyan;
    }
    console.log(color(line));
  }
}

function printFile(job: Job): void {
  const { migrated, skipped, error } = job.result;
  const { name } = job;
  if (error) {
    clack.log.error(`${name}: ${error.message}`);
    return;
  }
  const bare = migrated.filter((m) => m.kind === "bare");
  const notYet = migrated.filter((m) => m.kind === "engine-only");

  clack.log.step(name);
  printDiff(job);

  const lines: string[] = [];
  if (bare.length > 0) {
    lines.push(
      `You can make ${count(bare.length)} by hand now: ${positions(bare)}`
    );
  }
  if (notYet.length > 0) {
    const one = notYet.length === 1;
    lines.push(
      `Don't make ${count(notYet.length)} yet, though the diff shows ${one ? "it" : "them"}: ${one ? "it needs" : "they need"} the new template mode, which isn't on yet: ${positions(notYet)}`
    );
  }
  for (const s of skipped) {
    lines.push(`Skipped ${positions([s])}: ${s.reason}`);
  }
  if (lines.length === 0) {
    lines.push("No sites to rewrite.");
  }
  clack.log.message(lines.join("\n"));
}

const summary = (jobs: Job[]): string =>
  jobs.length === 0
    ? "No templates found."
    : "Preview only: no template or library file was changed.";

function incomplete(jobs: Job[]): WrapsError | null {
  const failed = jobs.filter((j) => j.result.error);
  if (failed.length === 0) {
    return null;
  }
  return new WrapsError(
    `${failed.length} file(s) could not be migrated: ${list(failed)}.`,
    "MIGRATION_INCOMPLETE",
    "See each file's reason, fix it, then run the command again.",
    undefined,
    { dryRun: true, files: jobs.map((j) => j.result) }
  );
}

/** Run the command, filling `jobs` with what happens to each file. */
async function migrate(
  options: TemplatesMigrateVariablesOptions,
  jobs: Job[]
): Promise<void> {
  checkFlags(options);
  const wrapsDir = join(process.cwd(), "wraps");
  if (!existsSync(join(wrapsDir, "wraps.config.ts"))) {
    throw errors.wrapsConfigNotFound();
  }
  if (!isJsonMode()) {
    clack.intro(pc.bold("Migrate Template Variables"));
  }

  // Before the config is loaded: esbuild reads package.json too.
  const manifest = await ownPackage(wrapsDir);
  if (manifest.broken) {
    const { file, reason } = manifest.broken;
    throw new WrapsError(
      `${posix(relative(process.cwd(), file))} can't be read (${reason}), so this command can't tell whether a template imports by the project's own package name. Nothing was sent.`,
      "IMPORTS_UNREADABLE",
      "Fix package.json, then run the command again."
    );
  }

  const config = await loadWrapsConfig(wrapsDir);
  const templatesDir = join(wrapsDir, config.templatesDir || "./templates");
  if (resolve(templatesDir) !== resolve(wrapsDir, "templates")) {
    throw new WrapsError(
      'A templatesDir other than "./templates" isn\'t supported. Nothing was sent.',
      "UNSUPPORTED_TEMPLATES_DIR",
      'This command needs templatesDir to be "./templates" in wraps/wraps.config.ts.'
    );
  }
  if (!existsSync(templatesDir)) {
    throw errors.wrapsConfigNotFound();
  }

  const check = checkApiTarget(
    await resolveApiTarget({ token: options.token })
  );
  if (!check.ok) {
    throw new WrapsError(
      `${check.reason}. Nothing was sent.`,
      "NOT_AUTHENTICATED",
      check.suggestion
    );
  }
  const { target } = check;
  // A session needs the org named, or the API uses the last one active in the
  // dashboard. `yes` makes an unknown `org` an error instead of a prompt.
  const org = target.organizations?.length
    ? await resolvePushOrg({
        target,
        configOrg: config.org,
        yes: true,
        action: "pull",
      })
    : null;

  const templates = (await discoverTemplates(templatesDir)).sort();
  jobs.push(
    ...(await selectFiles(
      wrapsDir,
      templatesDir,
      templates,
      options.files ?? []
    ))
  );
  const selected = jobs.filter((j) => !j.result.error);
  if (selected.length > 0) {
    const { importers, unreadable, unfollowed, twins } =
      await templateImporters({
        wrapsDir,
        templatesDir,
        templates,
        own: manifest.name,
      });
    // First: a twin can be why a file didn't bundle.
    if (twins.length > 0) {
      const names = twins
        .map((group) => group.map(label).join(" and "))
        .join("; ");
      throw new WrapsError(
        `${names} differ only in case, so this command can't tell which of them an import loads. Nothing was sent.`,
        "IMPORTS_UNREADABLE",
        "Rename one of the two, then run the command again."
      );
    }
    if (unreadable.length > 0) {
      throw new WrapsError(
        `Could not read the imports of ${unreadable.map(label).join(", ")}, so there is no telling which templates are safe to rewrite. Nothing was sent.`,
        "IMPORTS_UNREADABLE",
        "Fix the imports or syntax errors in those files, then run the command again."
      );
    }
    if (unfollowed.length > 0) {
      const found = unfollowed
        .map(({ importer, specifier }) =>
          specifier.startsWith(".")
            ? `${label(importer)} builds an import path from a variable (${specifier})`
            : `${label(importer)} imports "${specifier}" by this project's own package name`
        )
        .join("; ");
      throw new WrapsError(
        `${found}. This command can't tell which files that loads, so there is no telling which templates are safe to rewrite. Nothing was sent.`,
        "IMPORTS_UNREADABLE",
        "Import each file by a literal relative path instead, then run the command again."
      );
    }
    for (const job of selected) {
      await readTemplate(job, templatesDir, importers.get(job.file));
    }
  }

  await sendAndPrint({ target, orgId: org?.id }, jobs);
}

async function sendAndPrint(to: LibraryTarget, jobs: Job[]): Promise<void> {
  const sending = jobs.filter((j) => j.bytes);
  if (sending.length > 0) {
    await new DeploymentProgress().execute(
      `Sending ${sending.length} template(s) to Wraps`,
      async () => {
        for (const job of sending) {
          await send(to, job);
        }
      }
    );
  }
  if (!isJsonMode()) {
    for (const job of jobs) {
      printFile(job);
    }
    clack.outro(summary(jobs));
  }
}

export async function templatesMigrateVariables(
  options: TemplatesMigrateVariablesOptions
): Promise<void> {
  const startTime = Date.now();
  const jobs: Job[] = [];
  const track = (success: boolean) =>
    trackCommand(TRACKED, {
      success,
      duration_ms: Date.now() - startTime,
      dry_run: true,
      file_count: jobs.length,
    });

  try {
    await migrate(options, jobs);
    const error = incomplete(jobs);
    if (error) {
      throw error;
    }
  } catch (error) {
    track(false);
    if (!(error instanceof WrapsError && isJsonMode())) {
      throw error;
    }
    const { code, message, suggestion, data } = error;
    trackError(code, TRACKED);
    jsonError(COMMAND, { code, message, suggestion }, data);
    process.exitCode = 1;
    return;
  }

  track(true);
  if (isJsonMode()) {
    jsonSuccess(COMMAND, {
      dryRun: true,
      files: jobs.map((j) => j.result),
    });
  }
}
