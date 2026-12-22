/**
 * `wraps email templates migrate-variables [files...]`: rewrite the
 * hand-written `{{name}}` strings in local templates as React props.
 *
 * The API does the rewrite (the CLI has no parser for it). This command edits
 * customers' files, so: nothing is written without `--write`, only `bare` sites
 * are ever written, every answer is in before the first write, and a file that
 * changed since it was sent is left alone. SIGINT and SIGTERM stop it between
 * files. Source, diffs, variable names and
 * paths go to the terminal only, never to telemetry.
 */

import { randomUUID } from "node:crypto";
import { constants, existsSync } from "node:fs";
import {
  access,
  chmod,
  lstat,
  readFile,
  realpath,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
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
  write?: boolean;
  dryRun?: boolean;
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
const FLAGS = new Set([
  "--write",
  "--dry-run",
  "--json",
  "-j",
  "--token",
  "--verbose",
]);
const EXIT_CODES = { SIGINT: 130, SIGTERM: 143 } as const;
type Signal = keyof typeof EXIT_CODES;

type Site = { line: number; column: number };

type Answer = {
  source: string;
  migrated: Array<{ site: Site; kind: "bare" | "engine-only" }>;
  skipped: Array<{ site: Site; reason: string }>;
};

type FileResult = {
  /** Relative to `wraps/`, or as typed for a file outside it. */
  path: string;
  written: boolean;
  migrated: Answer["migrated"];
  skipped: Answer["skipped"];
  error?: { code: string; message: string };
};

type Job = {
  result: FileResult;
  /** How the terminal names it: a path the user can open. */
  name: string;
  file: string;
  /** What was read and sent: the write is refused unless disk still has it. */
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
  result: { path, written: false, migrated: [], skipped: [] },
  name,
  file,
});

/**
 * Catches SIGINT and SIGTERM between `start` and `stop`. A clack spinner listens
 * for both without exiting, which also switches off Node's own exit: without
 * this a signal would print "Canceled" and the run would go on to edit files.
 */
function signalWatch() {
  let signal: Signal | undefined;
  let wake!: () => void;
  const arrived = new Promise<void>((done) => {
    wake = done;
  });
  const handle = (received: Signal) => {
    signal ??= received;
    wake();
  };
  return {
    arrived,
    get signal() {
      return signal;
    },
    start() {
      process.on("SIGINT", handle);
      process.on("SIGTERM", handle);
    },
    stop() {
      process.off("SIGINT", handle);
      process.off("SIGTERM", handle);
    },
  };
}

type SignalWatch = ReturnType<typeof signalWatch>;

const list = (jobs: Job[]): string =>
  jobs.map((j) => j.name).join(", ") || "none";

function interrupted(signal: Signal, jobs: Job[], write: boolean): WrapsError {
  const written = jobs.filter((j) => j.result.written);
  const outcome =
    written.length === 0
      ? "Nothing was written."
      : `Written: ${list(written)}. Not written: ${list(jobs.filter((j) => j.result.error && !j.result.written))}.`;
  return new WrapsError(
    `Interrupted (${signal}). ${outcome}`,
    "INTERRUPTED",
    "Run the command again.",
    undefined,
    { dryRun: !write, files: jobs.map((j) => j.result) }
  );
}

/**
 * An unknown flag takes the next argument as its value, so a misspelled one
 * would drop a file name, and `--write` would then edit every template.
 */
function checkFlags(options: TemplatesMigrateVariablesOptions): void {
  if (options.write && options.dryRun) {
    throw errors.invalidFlagUsage(
      "--write and --dry-run can't be used together. Nothing was sent or written.",
      "Leave out both for a dry run, or pass --write to edit the files."
    );
  }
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
          "--token needs a value. Nothing was sent or written.",
          "Pass the key after --token, or leave --token out to use WRAPS_API_KEY or your saved sign-in."
        );
      }
      continue;
    }
    if (token.startsWith("-") && !FLAGS.has(token)) {
      const name = token.split("=")[0];
      throw errors.invalidFlagUsage(
        `migrate-variables doesn't take ${FLAGS.has(name) ? token : name}. Nothing was sent or written.`,
        "It takes --write, --dry-run, --json, --token and --verbose. Name files as arguments: wraps email templates migrate-variables wraps/templates/welcome.tsx"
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
        ? "not a template file in wraps/templates, so it was not sent. Library files are never rewritten."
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

/** Why the whole run stops. Sending is over before writing starts. */
function apiError(
  status: number,
  path: string,
  loginCommand: string
): WrapsError {
  const nothing = `Stopped at ${label(path)}. Nothing was written.`;
  if (status === 401) {
    return new WrapsError(
      `The API rejected your sign-in (401). ${nothing}`,
      "NOT_AUTHENTICATED",
      `Run \`${loginCommand}\`, or pass a valid key with --token.`
    );
  }
  if (status === 403) {
    return new WrapsError(
      `You are not allowed to read templates (403). ${nothing}`,
      "FORBIDDEN",
      "Use a session or API key that can read templates (API key scope campaigns:read)."
    );
  }
  if (status === 404) {
    return new WrapsError(
      `Migrating template variables is not available for this account. ${nothing}`,
      "NOT_AVAILABLE",
      "If you belong to several organizations, check `org` in wraps/wraps.config.ts. An API key uses its own organization. If you set WRAPS_API_URL or run your own API, check the address and that its version has this command."
    );
  }
  if (status === 429) {
    return new WrapsError(
      `Too many requests (429). ${nothing}`,
      "RATE_LIMITED",
      "Wait a minute, then run the command again. If it happens again, name fewer files."
    );
  }
  const retry = "Run the command again. If it keeps failing, contact support.";
  if (status >= 500) {
    return new WrapsError(
      `The API failed (${status}). ${nothing}`,
      "SERVER_ERROR",
      retry
    );
  }
  return new WrapsError(
    `The API refused the request (${status}). ${nothing}`,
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
async function send(
  to: LibraryTarget,
  job: Job,
  write: boolean
): Promise<void> {
  const { path } = job.result;
  let response: Response;
  let body: unknown;
  try {
    response = await templatesFetch(to, ROUTE, {
      method: "POST",
      body: {
        source: job.bytes?.toString("utf-8"),
        path,
        ...(write ? { engineOnly: false } : {}),
      },
    });
    body = await response.json().catch(() => null);
  } catch (err) {
    throw new WrapsError(
      `Could not reach the Wraps API (${err instanceof Error ? err.message : String(err)}). Stopped at ${label(path)}. Nothing was written.`,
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
      `The API sent a response this command could not read. Stopped at ${label(path)}. Nothing was written.`,
      "API_ERROR",
      "Update the CLI and run the command again. If it keeps failing, contact support."
    );
  }
  job.answer = body;
  job.result.migrated = body.migrated;
  job.result.skipped = body.skipped;
}

/**
 * Whether the user protected the file. The rename needs only the directory's
 * permission, so it would replace a read-only file. The mode bits also catch
 * root, and `access` a file that someone else owns.
 */
function isReadOnly(path: string, mode: number): Promise<boolean> {
  // biome-ignore lint/suspicious/noBitwiseOperators: the write permission bits
  if ((mode & 0o222) === 0) {
    return Promise.resolve(true);
  }
  return access(path, constants.W_OK).then(
    () => false,
    () => true
  );
}

/** A clean-up that fails is reported on its file: it must not end the run. */
async function removeTemporary(job: Job, temporary: string): Promise<void> {
  try {
    await rm(temporary, { force: true });
    // baseline:allow-next-line no-swallowed-errors — reported on the file's result
  } catch {
    const left = `A temporary file was left at ${label(`templates/${basename(temporary)}`)}: delete it.`;
    const { error } = job.result;
    refuse(
      job,
      error?.code ?? "TEMP_FILE_LEFT",
      error ? `${error.message} ${left}` : left
    );
  }
}

/**
 * Replace the file with the rewrite, through a temporary file so a failure
 * can't leave half a template. Refused when the file is read-only, or when disk
 * no longer holds what was sent.
 */
async function writeTemplate(
  job: Job,
  path: string,
  next: string
): Promise<void> {
  const temporary = join(dirname(path), `.${job.file}.${randomUUID()}.tmp`);
  try {
    const { mode } = await lstat(path);
    if (await isReadOnly(path, mode)) {
      refuse(
        job,
        "READ_ONLY",
        "it is read-only, so it was not written. Make it writable, then run the command again."
      );
      return;
    }
    await writeFile(temporary, next, { encoding: "utf-8", flag: "wx" });
    await chmod(temporary, mode % 0o1_0000);
    // The last thing before the swap.
    const unchanged =
      !(await lstat(path)).isSymbolicLink() &&
      (await readFile(path)).equals(job.bytes as Buffer);
    if (unchanged) {
      await rename(temporary, path);
      job.result.written = true;
      return;
    }
    refuse(
      job,
      "CHANGED_ON_DISK",
      "it changed on disk after it was sent, so it was not written. Run the command again."
    );
  } catch (err) {
    refuse(job, "WRITE_FAILED", `it could not be written (${errorCode(err)}).`);
  } finally {
    await removeTemporary(job, temporary);
  }
}

const rewrites = ({ answer, bytes }: Job): boolean =>
  answer !== undefined && answer.source !== bytes?.toString("utf-8");

async function apply(job: Job, templatesDir: string): Promise<void> {
  const { answer, bytes } = job;
  if (!(answer && bytes)) {
    return;
  }
  const changed = answer.source !== bytes.toString("utf-8");
  if (answer.migrated.some((m) => m.kind !== "bare")) {
    refuse(
      job,
      "UNSAFE_RESPONSE",
      "the API's answer rewrites more than bare variables, so it was not written."
    );
  } else if (changed && answer.migrated.length === 0) {
    refuse(
      job,
      "UNSAFE_RESPONSE",
      "the API's answer changes it without listing a site, so it was not written."
    );
  } else if (changed) {
    await writeTemplate(job, join(templatesDir, job.file), answer.source);
  }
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

function printFile(job: Job, write: boolean): void {
  const { written, migrated, skipped, error } = job.result;
  const { name } = job;
  if (error) {
    clack.log.error(`${name}: ${error.message}`);
    return;
  }
  const bare = migrated.filter((m) => m.kind === "bare");
  const engineOnly = [
    ...migrated.filter((m) => m.kind === "engine-only"),
    ...skipped.filter((s) => s.reason === "engine-only"),
  ];

  if (written) {
    clack.log.success(`Edited ${name} in place`);
  } else if (write) {
    clack.log.info(`${name}: not changed`);
  } else {
    clack.log.step(name);
  }
  if (written || !write) {
    printDiff(job);
  }

  const lines: string[] = [];
  if (bare.length > 0 && (written || !write)) {
    lines.push(
      written
        ? `Wrote ${count(bare.length)}: ${positions(bare)}`
        : `--write would write ${count(bare.length)} (estimate): ${positions(bare)}`
    );
  }
  if (engineOnly.length > 0) {
    const one = engineOnly.length === 1;
    const how = write ? "listed" : "shown";
    lines.push(
      `${count(engineOnly.length)} ${one ? "needs" : "need"} the new template mode, which isn't on yet, so ${one ? "it is" : "they are"} ${how} and never written: ${positions(engineOnly)}`
    );
  }
  for (const s of skipped) {
    if (s.reason !== "engine-only") {
      lines.push(`Skipped ${positions([s])}: ${s.reason}`);
    }
  }
  if (lines.length === 0) {
    lines.push("No sites to rewrite.");
  } else if (written) {
    lines.push("Positions are line:column before this edit.");
  }
  clack.log.message(lines.join("\n"));
}

function summary(jobs: Job[], write: boolean): string {
  if (jobs.length === 0) {
    return "No templates found.";
  }
  if (write) {
    const written = jobs.filter((j) => j.result.written).length;
    return written === 0
      ? "No file was changed."
      : `Edited ${written} file(s) in place. Review the diff before pushing.`;
  }
  const writable = jobs.filter(
    (j) => !j.result.error && j.result.migrated.some((m) => m.kind === "bare")
  ).length;
  return `Dry run: no template was changed. --write edits files in place, and would edit ${writable} of them (an estimate). Review the diff before pushing.`;
}

function incomplete(jobs: Job[], write: boolean): WrapsError | null {
  const failed = jobs.filter((j) => j.result.error);
  if (failed.length === 0) {
    return null;
  }
  return new WrapsError(
    write
      ? `${failed.length} file(s) had a problem. Written: ${list(jobs.filter((j) => j.result.written))}. Not written: ${list(failed.filter((j) => !j.result.written))}.`
      : `${failed.length} file(s) could not be migrated: ${list(failed)}.`,
    "MIGRATION_INCOMPLETE",
    "See each file's reason, fix it, then run the command again.",
    undefined,
    { dryRun: !write, files: jobs.map((j) => j.result) }
  );
}

/** Run the command, filling `jobs` with what happens to each file. */
async function migrate(
  options: TemplatesMigrateVariablesOptions,
  jobs: Job[],
  signals: SignalWatch
): Promise<void> {
  checkFlags(options);
  const write = options.write === true;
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
      `${posix(relative(process.cwd(), file))} can't be read (${reason}), so this command can't tell whether a template imports by the project's own package name. Nothing was sent or written.`,
      "IMPORTS_UNREADABLE",
      "Fix package.json, then run the command again."
    );
  }

  const config = await loadWrapsConfig(wrapsDir);
  const templatesDir = join(wrapsDir, config.templatesDir || "./templates");
  if (resolve(templatesDir) !== resolve(wrapsDir, "templates")) {
    throw new WrapsError(
      'A templatesDir other than "./templates" isn\'t supported. Nothing was sent or written.',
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
      `${check.reason}. Nothing was sent or written.`,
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
        `${names} differ only in case, so this command can't tell which of them an import loads. Nothing was sent or written.`,
        "IMPORTS_UNREADABLE",
        "Rename one of the two, then run the command again."
      );
    }
    if (unreadable.length > 0) {
      throw new WrapsError(
        `Could not read the imports of ${unreadable.map(label).join(", ")}, so there is no telling which templates are safe to rewrite. Nothing was sent or written.`,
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
        `${found}. This command can't tell which files that loads, so there is no telling which templates are safe to rewrite. Nothing was sent or written.`,
        "IMPORTS_UNREADABLE",
        "Import each file by a literal relative path instead, then run the command again."
      );
    }
    for (const job of selected) {
      await readTemplate(job, templatesDir, importers.get(job.file));
    }
  }

  signals.start();
  try {
    await sendAndWrite({ target, orgId: org?.id }, jobs, {
      templatesDir,
      write,
      signals,
    });
  } finally {
    signals.stop();
  }
}

async function sendAndWrite(
  to: LibraryTarget,
  jobs: Job[],
  run: { templatesDir: string; write: boolean; signals: SignalWatch }
): Promise<void> {
  const { templatesDir, write, signals } = run;
  const sending = jobs.filter((j) => j.bytes);
  if (sending.length > 0) {
    await new DeploymentProgress().execute(
      `Sending ${sending.length} template(s) to Wraps`,
      async () => {
        for (const job of sending) {
          // A signal doesn't wait for the request in flight.
          await Promise.race([send(to, job, write), signals.arrived]);
          if (signals.signal) {
            throw interrupted(signals.signal, jobs, write);
          }
        }
      }
    );
  }

  // Each file is announced as soon as it is written.
  for (const job of jobs) {
    if (write && !job.result.error) {
      if (signals.signal && rewrites(job)) {
        refuse(job, "INTERRUPTED", "not written: the run was interrupted.");
      } else {
        await apply(job, templatesDir);
      }
    }
    if (!isJsonMode()) {
      printFile(job, write);
    }
  }
  if (!isJsonMode()) {
    clack.outro(summary(jobs, write));
  }
  if (signals.signal) {
    throw interrupted(signals.signal, jobs, write);
  }
}

export async function templatesMigrateVariables(
  options: TemplatesMigrateVariablesOptions
): Promise<void> {
  const startTime = Date.now();
  const write = options.write === true;
  const jobs: Job[] = [];
  const signals = signalWatch();
  const track = (success: boolean) =>
    trackCommand(TRACKED, {
      success,
      duration_ms: Date.now() - startTime,
      dry_run: !write,
      file_count: jobs.length,
      written_count: jobs.filter((j) => j.result.written).length,
    });

  try {
    await migrate(options, jobs, signals);
    const error = incomplete(jobs, write);
    if (error) {
      throw error;
    }
  } catch (error) {
    track(false);
    // An interrupted run is reported here: it has its own exit code.
    const { signal } = signals;
    if (!(error instanceof WrapsError && (signal || isJsonMode()))) {
      throw error;
    }
    const { code, message, suggestion, data } = error;
    trackError(code, TRACKED);
    if (isJsonMode()) {
      jsonError(COMMAND, { code, message, suggestion }, data);
    } else {
      clack.log.error(`${message}\n${suggestion}`);
    }
    process.exitCode = signal ? EXIT_CODES[signal] : 1;
    return;
  }

  track(true);
  if (isJsonMode()) {
    jsonSuccess(COMMAND, {
      dryRun: !write,
      files: jobs.map((j) => j.result),
    });
  }
}
