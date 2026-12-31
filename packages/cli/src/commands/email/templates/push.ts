import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import * as clack from "@clack/prompts";
import pc from "picocolors";
import { trackCommand } from "../../../telemetry/events.js";
import { tailwindVariantsPlugin } from "../../../utils/email/tailwind-variants.js";
import {
  discoverTemplates,
  findCliNodeModules,
  loadWrapsConfig,
  transformVariablesForSes,
} from "../../../utils/email/template-compiler.js";
import { isSourceHash } from "../../../utils/email/template-library.js";
import {
  hasLibraryWork,
  heldTemplates,
  type LibraryOutcome,
  type LibraryReport,
  libraryReport,
  planLibraryPush,
  previewLibraryPush,
  recordSynced,
  runLibraryPush,
} from "../../../utils/email/template-library-push.js";
import {
  isTemplateUnchanged,
  nextTemplateEntry,
  sesTemplateNameFor,
  summarizeTemplatePush,
  type TemplateApiResult,
  templatesForSes,
  writtenElsewhere,
} from "../../../utils/email/template-push-state.js";
import { renderTemplateWithProxy } from "../../../utils/email/template-render.js";
import {
  type ApiTarget,
  checkApiTarget,
  resolveApiTarget,
} from "../../../utils/shared/api-target.js";
import { errors } from "../../../utils/shared/errors.js";
import {
  isJsonMode,
  jsonError,
  jsonSuccess,
} from "../../../utils/shared/json-output.js";
import {
  type LockfileTemplateEntry,
  loadLockfile,
  saveLockfile,
} from "../../../utils/shared/lockfile.js";
import { DeploymentProgress } from "../../../utils/shared/output.js";
import { resolvePushOrg } from "../../../utils/shared/push-org.js";

type TemplatesPushOptions = {
  template?: string;
  dryRun?: boolean;
  force?: boolean;
  yes?: boolean;
  json?: boolean;
  token?: string;
  org?: string;
  verbose?: boolean;
};

export type CompiledTemplate = {
  slug: string;
  source: string;
  sourceHash: string;
  subject: string;
  emailType: "marketing" | "transactional";
  previewText?: string;
  compiledHtml: string;
  compiledText: string;
  variables: Array<{ name: string; fallback?: string }>;
  sesTemplateName: string;
  cliProjectPath: string;
  /** The source hash the dashboard held at the last push or pull, or `"empty"`. */
  ifMatch?: string;
  /** The dashboard's `updatedAt` then. Set with a hash, never alone. */
  ifUpdatedAt?: string;
};

export async function templatesPush(options: TemplatesPushOptions) {
  const startTime = Date.now();
  const cwd = process.cwd();
  const wrapsDir = join(cwd, "wraps");
  const configPath = join(wrapsDir, "wraps.config.ts");

  if (!existsSync(configPath)) {
    throw errors.wrapsConfigNotFound();
  }

  if (!isJsonMode()) {
    clack.intro(pc.bold("Push Templates"));
  }

  const progress = new DeploymentProgress();

  // Load wraps.config.ts
  progress.start("Loading configuration");
  const config = await loadWrapsConfig(wrapsDir);
  progress.succeed("Configuration loaded");

  // Discover template files
  const templatesDir = join(wrapsDir, config.templatesDir || "./templates");

  if (!existsSync(templatesDir)) {
    throw errors.wrapsConfigNotFound();
  }

  const templateFiles = await discoverTemplates(templatesDir, options.template);

  if (templateFiles.length === 0) {
    if (!isJsonMode()) {
      clack.log.info("No templates found to push.");
    }
    return;
  }

  // Load lockfile
  const lockfile = await loadLockfile(wrapsDir);

  // Fetch remote template slugs to detect deletions
  const target = await resolveApiTarget({ token: options.token });
  const org = await resolvePushOrg({
    target,
    flagOrg: options.org,
    configOrg: config.org,
    yes: options.yes,
  });
  if (
    org &&
    lockfile.org &&
    lockfile.org.toLowerCase() !== org.slug.toLowerCase()
  ) {
    // The lockfile's hashes and IDs belong to another org. Reusing them would
    // report everything "unchanged" and push nothing to this one.
    if (!isJsonMode()) {
      clack.log.info(
        `Last push went to "${lockfile.org}" — pushing everything to ${pc.cyan(org.slug)}.`
      );
    }
    lockfile.templates = {};
    lockfile.workflows = {};
    lockfile.library = {};
  }
  const remoteTemplates = await fetchRemoteTemplates(target, progress, org?.id);

  // Compile templates
  const compiled: CompiledTemplate[] = [];
  const unchanged: string[] = [];
  const compileErrors: Array<{ slug: string; error: string }> = [];
  const dashboardConfigured = checkApiTarget(target).ok;
  let tailwindWarning: string | undefined;
  const tailwind = tailwindVariantsPlugin((message) => {
    tailwindWarning = message;
  });

  for (const file of templateFiles) {
    const slug = file.replace(/\.tsx?$/, "");
    const filePath = join(templatesDir, file);
    const source = await readFile(filePath, "utf-8");
    const sourceHash = sha256(source);

    // Check lockfile for change detection
    // --force bypasses both local change detection AND dashboard conflict detection
    // Also check if template exists remotely - if deleted from dashboard, re-push it
    // When a dashboard is configured, a failed dashboard sync is retried (remoteHash mismatch)
    const existsRemotely =
      remoteTemplates === null || remoteTemplates.has(slug);

    if (
      isTemplateUnchanged({
        entry: lockfile.templates[slug],
        sourceHash,
        existsRemotely,
        dashboardConfigured,
        force: options.force === true,
      })
    ) {
      unchanged.push(slug);
      continue;
    }

    progress.start(`Compiling ${pc.cyan(slug)}`);
    try {
      const result = await compileTemplate(
        filePath,
        slug,
        source,
        sourceHash,
        wrapsDir,
        tailwind
      );
      compiled.push({
        ...result,
        ...(options.force
          ? {}
          : lastSeen(lockfile.templates[slug], remoteTemplates?.get(slug))),
      });
      progress.succeed(`Compiled ${pc.cyan(slug)}`);
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      compileErrors.push({ slug, error: errMsg });
      progress.fail(`Failed to compile ${pc.cyan(slug)}: ${errMsg}`);
    }
  }

  // After the loop, so it never lands in the middle of a spinner.
  if (tailwindWarning && !isJsonMode()) {
    clack.log.warn(tailwindWarning);
  }

  // Library files are compared and uploaded whether or not any template
  // changed: a component-only edit changes no template source.
  const check = checkApiTarget(target);
  const libraryTarget = check.ok
    ? { target: check.target, orgId: org?.id }
    : null;
  const libraryPlan = await planLibraryPush({
    wrapsDir,
    templatesDir,
    templates: options.template
      ? await discoverTemplates(templatesDir)
      : templateFiles,
    selected: templateFiles,
    lockfile,
    to: libraryTarget,
    force: options.force === true,
  });
  if (libraryPlan.notice) {
    progress.info(libraryPlan.notice);
  }
  if (options.verbose) {
    for (const line of libraryPlan.verbose) {
      progress.info(line);
    }
  }
  const compiledSlugs = compiled.map((t) => t.slug);

  if (
    compiled.length === 0 &&
    compileErrors.length === 0 &&
    !hasLibraryWork(libraryPlan)
  ) {
    const outcome = previewLibraryPush(libraryPlan);
    // Files the server already holds are recorded even when nothing is sent.
    if (
      !options.dryRun &&
      recordSynced(lockfile, libraryPlan, outcome.unchanged)
    ) {
      lockfile.org = org?.slug ?? config.org;
      await saveLockfile(wrapsDir, lockfile);
    }
    if (isJsonMode()) {
      jsonSuccess("email.templates.push", {
        pushed: [],
        unchanged,
        errors: [],
        library: libraryReport({
          plan: libraryPlan,
          outcome,
          compiled: compiledSlugs,
          inSes: [],
        }),
      });
    } else {
      clack.log.info(
        `${unchanged.length} template${unchanged.length === 1 ? "" : "s"} unchanged. Use --force to re-push.`
      );
    }
    return;
  }

  // Dry run: show what would be pushed
  if (options.dryRun) {
    const outcome = previewLibraryPush(libraryPlan);
    const held = heldTemplates(libraryPlan, outcome);
    const wouldPush = compiled.filter((t) => !held.has(t.slug));
    const library = libraryReport({
      plan: libraryPlan,
      outcome,
      compiled: compiledSlugs,
      inSes: wouldPush.map((t) => t.slug),
    });
    if (isJsonMode()) {
      jsonSuccess("email.templates.push", {
        dryRun: true,
        wouldPush: wouldPush.map((t) => ({
          slug: t.slug,
          subject: t.subject,
          emailType: t.emailType,
          variables: t.variables.length,
        })),
        unchanged,
        errors: compileErrors,
        library,
      });
    } else {
      console.log();
      clack.log.info(pc.bold("Dry run — no changes made"));
      console.log();
      for (const path of library.uploaded) {
        console.log(`  ${pc.green("●")} ${pc.cyan(path)} — would upload`);
      }
      for (const c of library.conflicts) {
        console.log(`  ${pc.red("✕")} ${pc.red(c.path)} — ${c.message}`);
      }
      for (const t of wouldPush) {
        console.log(
          `  ${pc.green("●")} ${pc.cyan(t.slug)} — ${t.subject} (${t.variables.length} variables)`
        );
      }
      for (const slug of unchanged) {
        console.log(`  ${pc.dim("○")} ${pc.dim(slug)} — unchanged`);
      }
      for (const e of compileErrors) {
        console.log(`  ${pc.red("✕")} ${pc.red(e.slug)} — ${e.error}`);
      }
      printLibraryEffects(library);
      console.log();
    }
    return;
  }

  // Resolve SES first: without AWS credentials nothing is pushed anywhere,
  // so the dashboard never shows a template SES does not have.
  const sesRegion = await resolveSesRegion(progress);
  if (sesRegion === null) {
    if (isJsonMode()) {
      jsonError("email.templates.push", {
        code: "NO_AWS_CREDENTIALS",
        message: "No AWS credentials found. Nothing was pushed.",
      });
    } else {
      clack.log.error("No AWS credentials found. Nothing was pushed.");
    }
    process.exitCode = 1;
    return;
  }

  // Library files first: the server compiles each template against them.
  let outcome: LibraryOutcome = {
    uploaded: [],
    unchanged: [],
    problems: [],
  };
  if (libraryTarget) {
    outcome = await runLibraryPush(libraryPlan, libraryTarget, {
      uploaded: (path) => progress.succeed(`Uploaded ${pc.cyan(path)}`),
      failed: (error) =>
        progress.fail(`${error.message} ${error.suggestion ?? ""}`),
    });
    const synced = [...outcome.uploaded, ...outcome.unchanged];
    // Saved now, so a failure further on doesn't lose what the server holds.
    if (recordSynced(lockfile, libraryPlan, synced)) {
      lockfile.org = org?.slug ?? config.org;
      await saveLockfile(wrapsDir, lockfile);
    }
  }
  // A template whose component isn't on the server goes to neither the
  // dashboard nor SES: SES would hold HTML the server can't reproduce.
  const held = heldTemplates(libraryPlan, outcome);
  const sendable = compiled.filter((t) => !held.has(t.slug));

  // Dashboard first: a template edited on the dashboard comes back as a
  // conflict and is not sent to SES.
  const apiResults = await pushToAPI(
    sendable,
    target,
    progress,
    options.force,
    org?.id
  );
  apiResults.push(
    ...[...held]
      .filter((slug) => compiledSlugs.includes(slug))
      .map((slug) => ({ slug, success: false, conflict: true }))
  );
  const sesTargets = templatesForSes(compiled, apiResults);
  const sesResults =
    sesTargets.length > 0
      ? await pushToSES(sesTargets, sesRegion, progress)
      : [];

  // Only update lockfile for templates that succeeded in at least one target.
  // A conflicted template never reaches SES and the dashboard refused it,
  // so both sesOk and apiOk are false — its lockfile entry stays unchanged.
  // remoteHash and id only advance when the dashboard accepted the template;
  // localHash only when SES did.
  for (const t of compiled) {
    const entry = nextTemplateEntry({
      previous: lockfile.templates[t.slug],
      sourceHash: t.sourceHash,
      sesTemplateName: t.sesTemplateName,
      sesOk: sesResults.find((r) => r.slug === t.slug)?.success === true,
      apiResult: apiResults.find((r) => r.slug === t.slug),
      now: new Date().toISOString(),
    });
    if (entry) {
      lockfile.templates[t.slug] = entry;
    }
  }
  lockfile.lastSync = new Date().toISOString();
  lockfile.org = org?.slug ?? config.org;
  await saveLockfile(wrapsDir, lockfile);

  const summary = summarizeTemplatePush({
    compiledSlugs,
    sesResults,
    apiResults,
  });
  const library = libraryReport({
    plan: libraryPlan,
    outcome,
    compiled: compiledSlugs,
    inSes: sesResults.filter((r) => r.success).map((r) => r.slug),
  });
  // Held templates are listed under the file that held them.
  const templateConflicts = summary.conflicts.filter((s) => !held.has(s));
  const changedFiles = library.conflicts.filter(
    (c) => c.code === "LIBRARY_CONFLICT"
  );
  const failedFiles = library.conflicts.filter(
    (c) => c.code !== "LIBRARY_CONFLICT"
  );
  const failedCount = summary.failed.length + compileErrors.length;
  const success =
    summary.conflicts.length === 0 &&
    library.conflicts.length === 0 &&
    failedCount === 0;

  // Output results
  if (isJsonMode()) {
    if (success) {
      jsonSuccess("email.templates.push", {
        pushed: summary.pushed.map((slug) => ({
          slug,
          id: apiResults.find((r) => r.slug === slug)?.id,
          sesTemplateName: compiled.find((t) => t.slug === slug)
            ?.sesTemplateName,
        })),
        unchanged,
        errors: [],
        library,
      });
    } else if (templateConflicts.length > 0 || changedFiles.length > 0) {
      const conflicts = templateConflicts.map((slug) => {
        // An older API's batch reply doesn't say; the list read before does.
        const lastEditedFrom =
          apiResults.find((r) => r.slug === slug)?.lastEditedFrom ??
          remoteTemplates?.get(slug)?.lastEditedFrom;
        return {
          slug,
          lastEditedFrom: lastEditedFrom ?? null,
          reason: conflictReason(lastEditedFrom),
        };
      });
      const messages = [
        conflicts.length > 0
          ? `${conflicts.length} template(s) were changed elsewhere since the last push: ${conflicts.map((c) => `${c.slug} (${c.reason})`).join(", ")}`
          : "",
        changedFiles.length > 0
          ? `${changedFiles.length} library file(s) were changed elsewhere: ${changedFiles.map((c) => c.path).join(", ")}`
          : "",
      ].filter(Boolean);
      jsonError(
        "email.templates.push",
        {
          code: "CONFLICT",
          message: messages.join(". "),
          ...(conflicts.length > 0 ? { suggestion: RESOLVE_CONFLICTS } : {}),
        },
        { conflicts, library }
      );
    } else {
      const names = [
        ...failedFiles.map((c) => c.path),
        ...summary.failed,
        ...compileErrors.map((e) => e.slug),
      ];
      jsonError(
        "email.templates.push",
        { code: "PUSH_FAILED", message: `Failed: ${names.join(", ")}` },
        { library }
      );
    }
  } else {
    console.log();
    if (summary.pushed.length > 0) {
      clack.log.success(
        pc.green(
          `${summary.pushed.length} template${summary.pushed.length === 1 ? "" : "s"} pushed`
        )
      );
    }
    if (unchanged.length > 0) {
      // A bare --force would overwrite what this run was just refused.
      const hint =
        summary.conflicts.length + changedFiles.length > 0
          ? ""
          : " (use --force to re-push)";
      clack.log.info(`${unchanged.length} unchanged${hint}`);
    }
    if (templateConflicts.length > 0) {
      clack.log.error(
        `${templateConflicts.length} template(s) skipped because they were changed elsewhere. To overwrite one, run its command:`
      );
      for (const slug of templateConflicts) {
        console.log(`  ${pc.yellow("!")} ${pc.cyan(slug)}: ${forceOne(slug)}`);
      }
    }
    printLibraryEffects(library);
    if (summary.failed.length > 0) {
      clack.log.error(`${summary.failed.length} template(s) failed to push`);
    }
    if (compileErrors.length > 0) {
      clack.log.error(`${compileErrors.length} failed to compile`);
    }
    console.log();
  }

  trackCommand("email:templates:push", {
    success,
    duration_ms: Date.now() - startTime,
    pushed_count: summary.pushed.length,
    unchanged_count: unchanged.length,
    error_count: failedCount,
    library_uploaded_count: library.uploaded.length,
    library_problem_count: library.conflicts.length,
  });

  if (!success) {
    process.exitCode = 1;
  }
}

const RESOLVE_CONFLICTS =
  "Run `wraps email templates pull`, then push again (`pull --out-dir <dir>` writes the server's version elsewhere), or overwrite one template with `wraps email templates push <slug> --force`. A pull brings back the source only: copy a changed subject, preview text, email type or variable into your file first, or the push replaces it.";

/** The templates a library file held back, and those it left behind in SES. */
function printLibraryEffects(library: LibraryReport): void {
  const list = (entries: Array<{ path: string; templates: string[] }>) => {
    for (const { path, templates } of entries) {
      console.log(`  ${pc.cyan(path)}: ${templates.join(", ")}`);
    }
  };
  const held = library.conflicts.filter((c) => c.templates.length > 0);
  if (held.length > 0) {
    clack.log.error(
      "Templates held back because a library file they import was not uploaded:"
    );
    list(held);
  }
  if (library.behind.length > 0) {
    clack.log.warn(
      "Not pushed in this run, so SES still holds what their last push built:"
    );
    list(library.behind);
  }
}

// ── Config Loading & Template Discovery ──
// Imported from ../../../utils/email/template-compiler.js

// ── Template Compilation ──

async function compileTemplate(
  filePath: string,
  slug: string,
  source: string,
  sourceHash: string,
  wrapsDir: string,
  tailwind: import("esbuild").Plugin
): Promise<CompiledTemplate> {
  const { build } = await import("esbuild");

  // Bundle the template with ALL its imports (react, @react-email/components, brand.ts, _components/)
  // The bundled output is self-contained — only @react-email/render is needed at runtime for HTML generation
  // Use nodePaths to help esbuild find react/jsx-runtime in pnpm's strict node_modules layout
  const cliNodeModules = await findCliNodeModules();

  const result = await build({
    entryPoints: [filePath],
    bundle: true,
    write: false,
    format: "esm",
    platform: "node",
    target: "node24",
    jsx: "automatic",
    nodePaths: cliNodeModules,
    plugins: [tailwind],
    // Provide require() for CJS dependencies bundled into ESM output
    banner: {
      js: 'import { createRequire as __createRequire } from "node:module";\nconst require = __createRequire(import.meta.url);\n',
    },
  });

  const bundledCode = result.outputFiles[0].text;

  // Write to temp file for dynamic import
  // Place it in the project root (parent of wraps/) so Node can resolve
  // react and other externals from the project's node_modules
  const projectRoot = join(wrapsDir, "..");
  const tmpDir = join(projectRoot, "node_modules", ".wraps-compiled");
  await mkdir(tmpDir, { recursive: true });
  const tmpPath = join(tmpDir, `${slug}.mjs`);
  await writeFile(tmpPath, bundledCode, "utf-8");

  // Dynamic import to get exports
  const mod = await import(tmpPath);
  const Component = mod.default;
  const subject: string = mod.subject || slug;
  const emailType: "marketing" | "transactional" = mod.emailType || "marketing";
  const previewText: string | undefined = mod.previewText;

  if (typeof Component !== "function") {
    throw new Error(
      "Template must have a default export (React component function)"
    );
  }

  // Render the React Email component with the Proxy+normalize pipeline.
  // `renderTemplateWithProxy` tracks accessed props, produces the HTML and
  // plain-text bodies, and normalizes the plain-text mustaches so that
  // Handlebars tokens inside `<Heading>` elements (which html-to-text
  // uppercases to `{{#IF FIRSTNAME}}`) are restored to their canonical
  // lowercase/camelCase form. Without the normalization step SES rejects
  // the template at send time with "Attribute 'IF' is not present in the
  // rendering data."
  const { html, text, accessedProps } =
    await renderTemplateWithProxy(Component);

  // Extract variables from both rendered HTML and Proxy-tracked accesses
  // HTML extraction catches fallback syntax ({{var|default}}); Proxy catches
  // props used only in conditionals that never make it into the rendered output
  const variables = mergeVariables(extractVariables(html), accessedProps);
  const sesSubject = transformVariablesForSes(subject);
  const sesHtml = transformVariablesForSes(html);
  const sesText = transformVariablesForSes(text);
  const sesTemplateName = sesTemplateNameFor(slug);

  return {
    slug,
    source,
    sourceHash,
    subject: sesSubject,
    emailType,
    previewText,
    compiledHtml: sesHtml,
    compiledText: sesText,
    variables,
    sesTemplateName,
    cliProjectPath: `templates/${slug}.tsx`,
  };
}

// ── Variable Extraction & Transformation ──

function extractVariables(
  html: string
): Array<{ name: string; fallback?: string }> {
  const vars: Array<{ name: string; fallback?: string }> = [];
  const seen = new Set<string>();
  const regex = /\{\{([a-zA-Z0-9_.]+)(?:\|([^}]*))?\}\}/g;
  let match = regex.exec(html);

  while (match !== null) {
    const name = match[1];
    if (!seen.has(name)) {
      seen.add(name);
      vars.push({ name, fallback: match[2]?.trim() });
    }
    match = regex.exec(html);
  }

  return vars;
}

// Props accessed by React internals or JS runtime — not user template variables
const INTERNAL_PROPS = new Set([
  "$$typeof",
  "_owner",
  "_store",
  "_self",
  "_source",
  "key",
  "ref",
  "children",
  "type",
  "props",
  "__esModule",
  "default",
  "toString",
  "valueOf",
  "toJSON",
  "then",
  "constructor",
  "prototype",
  "__proto__",
  "hasOwnProperty",
  "isPrototypeOf",
  "propertyIsEnumerable",
  "toLocaleString",
  "nodeType",
  "tagName",
]);

/**
 * Merge regex-extracted variables (from rendered HTML) with Proxy-tracked
 * property accesses. HTML extraction provides fallback values; Proxy tracking
 * catches props used only in conditionals that never appear in the output.
 */
function mergeVariables(
  htmlVars: Array<{ name: string; fallback?: string }>,
  accessedProps: Set<string>
): Array<{ name: string; fallback?: string }> {
  const seen = new Set(htmlVars.map((v) => v.name));
  const merged = [...htmlVars];

  for (const prop of accessedProps) {
    if (
      !(seen.has(prop) || INTERNAL_PROPS.has(prop)) &&
      /^[a-zA-Z]/.test(prop)
    ) {
      seen.add(prop);
      merged.push({ name: prop });
    }
  }

  return merged;
}

// ── SES Push ──

/** Region to write SES templates to, or null when no AWS credentials are available. */
async function resolveSesRegion(
  progress: DeploymentProgress
): Promise<string | null> {
  // Validate AWS credentials. Missing creds is a soft skip; any other error
  // (including REGION_REQUIRED from the resolver below) must surface so the
  // user can act on it instead of seeing a misleading "no credentials" skip.
  const { validateAWSCredentialsWithDetails } = await import(
    "../../../utils/shared/aws.js"
  );
  let identity: Awaited<
    ReturnType<typeof validateAWSCredentialsWithDetails>
  >["identity"];
  try {
    const result = await validateAWSCredentialsWithDetails();
    identity = result.identity;
    // baseline:allow-next-line no-swallowed-errors — no credentials means skip SES push
  } catch {
    progress.info("No AWS credentials — skipping SES push");
    return null;
  }

  // Resolve region via option → env → saved email metadata. Never silent-
  // defaults to us-east-1. If this throws (e.g. ambiguous regions in non-
  // interactive mode), let it bubble — don't hide it behind the creds skip.
  const { resolveRegionForCommand } = await import(
    "../../../utils/shared/region-resolver.js"
  );
  return resolveRegionForCommand({
    accountId: identity.accountId,
    service: "email",
    label: "email deployment",
  });
}

async function pushToSES(
  templates: CompiledTemplate[],
  region: string,
  progress: DeploymentProgress
): Promise<Array<{ slug: string; success: boolean }>> {
  const results: Array<{ slug: string; success: boolean }> = [];

  // Use SESv2 client (JSON protocol) — avoids XML entity expansion limits in v1
  const {
    SESv2Client,
    CreateEmailTemplateCommand,
    UpdateEmailTemplateCommand,
  } = await import("@aws-sdk/client-sesv2");

  const ses = new SESv2Client({ region });

  try {
    progress.start(
      `Pushing ${templates.length} template${templates.length === 1 ? "" : "s"} to SES`
    );

    const settled = await Promise.allSettled(
      templates.map(async (t) => {
        const templateContent = {
          Subject: t.subject,
          Html: t.compiledHtml,
          Text: t.compiledText,
        };

        // Try create first, fall back to update if it already exists
        try {
          await ses.send(
            new CreateEmailTemplateCommand({
              TemplateName: t.sesTemplateName,
              TemplateContent: templateContent,
            })
          );
        } catch (err) {
          const e = err as { name?: string };
          if (e.name === "AlreadyExistsException") {
            await ses.send(
              new UpdateEmailTemplateCommand({
                TemplateName: t.sesTemplateName,
                TemplateContent: templateContent,
              })
            );
          } else {
            throw err;
          }
        }

        return { slug: t.slug };
      })
    );

    const failures: string[] = [];
    for (let i = 0; i < templates.length; i++) {
      const result = settled[i];
      if (result.status === "fulfilled") {
        results.push({ slug: result.value.slug, success: true });
      } else {
        const msg =
          result.reason instanceof Error
            ? result.reason.message
            : String(result.reason);
        results.push({ slug: templates[i].slug, success: false });
        failures.push(`${templates[i].slug}: ${msg}`);
      }
    }

    const successCount = results.filter((r) => r.success).length;
    if (failures.length === 0) {
      progress.succeed(
        `Pushed ${successCount} template${successCount === 1 ? "" : "s"} to SES`
      );
    } else {
      progress.succeed(
        `Pushed ${successCount}/${templates.length} templates to SES`
      );
      for (const f of failures) {
        progress.fail(`SES push failed: ${f}`);
      }
    }

    return results;
  } finally {
    ses.destroy();
  }
}

// ── API Remote Check ──

async function fetchRemoteTemplates(
  target: ApiTarget,
  progress: DeploymentProgress,
  orgId?: string
): Promise<Map<string, RemoteTemplate> | null> {
  const { apiBase, token } = target;
  if (!(apiBase && token)) {
    // Unreachable control plane = can't check remote, assume all exist
    // (fall back to local-only detection)
    return null;
  }

  try {
    // Use the existing /pull endpoint which returns CLI-pushed templates
    const resp = await fetch(`${apiBase}/v1/templates/pull`, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${token}`,
        ...(orgId ? { "X-Organization-Id": orgId } : {}),
      },
    });

    if (!resp.ok) {
      // API error = can't check remote, fall back to local-only detection
      progress.info(
        "Could not check remote templates — using local change detection only"
      );
      return null;
    }

    const data = (await resp.json()) as {
      templates: Array<RemoteTemplate & { slug: string }>;
    };
    return new Map(data.templates.map((t) => [t.slug, t]));
    // baseline:allow-next-line no-swallowed-errors — network error falls back to local detection
  } catch {
    // Network error = can't check remote, fall back to local-only detection
    progress.info(
      "Could not check remote templates — using local change detection only"
    );
    return null;
  }
}

// ── API Push ──

/** A template as `GET /pull` lists it before a push. */
type RemoteTemplate = {
  lastEditedFrom?: string | null;
  updatedAt?: string;
};

/**
 * What the lockfile says the dashboard held, to send with a push. The hash
 * covers the source only, so it goes with the write time or not at all:
 * alone it would let a push replace a subject edited on the dashboard.
 *
 * Over a dashboard or API write the lockfile hasn't seen, `ifMatch: "empty"`
 * goes instead. It matches no stored source, so the push is refused even by an
 * API without `ifUpdatedAt`, and even if another push lands after the read.
 * A row without `updatedAt` counts as unseen.
 */
function lastSeen(
  entry: LockfileTemplateEntry | undefined,
  row: RemoteTemplate | undefined
): Pick<CompiledTemplate, "ifMatch" | "ifUpdatedAt"> {
  const { remoteHash, updatedAt } = entry ?? {};
  if (!(isSourceHash(remoteHash) && isServerTime(updatedAt))) {
    return {};
  }
  // Such an API still takes an edit made after that read, or if the read failed.
  if (writtenElsewhere(row?.lastEditedFrom) && row?.updatedAt !== updatedAt) {
    return { ifMatch: "empty" };
  }
  return { ifMatch: remoteHash, ifUpdatedAt: updatedAt };
}

/** A time as the API writes it. It rejects anything else in `ifUpdatedAt`. */
function isServerTime(value: unknown): value is string {
  return (
    typeof value === "string" &&
    /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value)
  );
}

/** What a 409 says about one template. */
type Refusal = {
  lastEditedFrom?: string | null;
  updatedAt?: string;
  currentSourceHash?: string | null;
};

/**
 * A conflict on content the dashboard already has from a push: an earlier one
 * was committed and its reply lost. It counts as pushed, so SES gets it too.
 * Only for a push that sent `ifMatch`; a dashboard or API write of the same
 * source may hold another subject, so it stays a conflict.
 */
function alreadyStored(t: CompiledTemplate, refusal: Refusal): boolean {
  return (
    t.ifMatch !== undefined &&
    refusal.lastEditedFrom === "cli" &&
    refusal.currentSourceHash === t.sourceHash
  );
}

/** The command that overwrites one template and nothing else. */
const forceOne = (slug: string) => `wraps email templates push ${slug} --force`;

/** Why a template was refused, for `--json`. */
function conflictReason(lastEditedFrom: string | null | undefined): string {
  if (lastEditedFrom === "dashboard") {
    return "edited on the dashboard";
  }
  if (lastEditedFrom === "api") {
    return "edited through the API";
  }
  return lastEditedFrom === "cli"
    ? "changed by another push"
    : "changed on the server";
}

/**
 * The line for a refused template, or undefined for the wording an API that
 * doesn't compare hashes gets (it reports no current one, and a pull there
 * doesn't clear the refusal).
 */
function refusedMessage(
  t: CompiledTemplate,
  refusal: Refusal
): string | undefined {
  if (typeof refusal.currentSourceHash !== "string") {
    return;
  }
  const from = refusal.lastEditedFrom;
  if (writtenElsewhere(from)) {
    return `${pc.cyan(t.slug)} was ${conflictReason(from)}. Pull first, or overwrite it with ${pc.bold(forceOne(t.slug))}. A pull brings back the source only: copy a changed subject, preview text, email type or variable into your file, or the next push replaces it.`;
  }
  return t.ifMatch === undefined
    ? undefined
    : `${pc.cyan(t.slug)} was changed since your last push or pull. See the server's version with ${pc.bold("wraps email templates pull --out-dir <dir>")}, or overwrite it with ${pc.bold(forceOne(t.slug))}.`;
}

/** Templates per `POST /v1/templates/push/batch` request (API Gateway stops at 30 s). */
export const BATCH_CHUNK_SIZE = 50;

/**
 * Send one chunk to the batch endpoint. Never throws: an unexpected failure
 * marks every template in the chunk failed and sets `errored`.
 */
async function pushBatchChunk(
  chunk: CompiledTemplate[],
  target: { apiBase: string; token: string },
  progress: DeploymentProgress,
  force?: boolean,
  orgId?: string
): Promise<{ results: TemplateApiResult[]; errored: boolean }> {
  const results: TemplateApiResult[] = [];
  try {
    const resp = await fetch(`${target.apiBase}/v1/templates/push/batch`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${target.token}`,
        ...(orgId ? { "X-Organization-Id": orgId } : {}),
      },
      body: JSON.stringify({
        templates: chunk.map((t) => ({
          slug: t.slug,
          source: t.source,
          compiledHtml: t.compiledHtml,
          compiledText: t.compiledText,
          subject: t.subject,
          previewText: t.previewText,
          emailType: t.emailType,
          variables: t.variables,
          sourceHash: t.sourceHash,
          sesTemplateName: t.sesTemplateName,
          cliProjectPath: t.cliProjectPath,
          force: force ?? false,
          ifMatch: force ? undefined : t.ifMatch,
          ifUpdatedAt: force ? undefined : t.ifUpdatedAt,
        })),
      }),
    });

    if (Number(resp.status) === 409) {
      const data = (await resp.json()) as {
        conflicts: Array<Refusal & { slug: string; message: string }>;
        results: Array<{ slug: string; id: string; updatedAt?: string }>;
      };
      for (const c of data.conflicts ?? []) {
        const sent = chunk.find((t) => t.slug === c.slug);
        if (!force && sent && alreadyStored(sent, c)) {
          results.push({
            slug: c.slug,
            updatedAt: c.updatedAt,
            success: true,
          });
          continue;
        }
        results.push({
          slug: c.slug,
          success: false,
          conflict: true,
          lastEditedFrom: c.lastEditedFrom,
        });
        progress.fail(
          (!force && sent && refusedMessage(sent, c)) ||
            `${pc.cyan(c.slug)} was edited on the dashboard. Overwrite it with ${pc.bold(forceOne(c.slug))}.`
        );
      }
      for (const { slug, id, updatedAt } of data.results ?? []) {
        results.push({ slug, id, updatedAt, success: true });
      }
    } else if (resp.ok) {
      const data = (await resp.json()) as {
        results: Array<{ slug: string; id: string; updatedAt?: string }>;
      };
      for (const { slug, id, updatedAt } of data.results) {
        results.push({ slug, id, updatedAt, success: true });
      }
    } else {
      const body = await resp.text();
      throw new Error(`API returned ${resp.status}: ${body}`);
    }
  } catch (err) {
    const cause =
      err instanceof Error && err.cause instanceof Error
        ? `: ${err.cause.message}`
        : "";
    const msg = err instanceof Error ? err.message : String(err);
    progress.fail(`Dashboard sync failed: ${msg}${cause}`);
    return {
      results: chunk.map((t) => ({ slug: t.slug, success: false })),
      errored: true,
    };
  }
  return { results: orderLike(chunk, results), errored: false };
}

/**
 * Keep results in the chunk's input order (the API returns conflicts first).
 * A template the server did not report on counts as failed.
 */
function orderLike(
  chunk: CompiledTemplate[],
  results: TemplateApiResult[]
): TemplateApiResult[] {
  const bySlug = new Map(results.map((r) => [r.slug, r]));
  return chunk.map(
    (t) => bySlug.get(t.slug) ?? { slug: t.slug, success: false }
  );
}

export async function pushToAPI(
  templates: CompiledTemplate[],
  target: ApiTarget,
  progress: DeploymentProgress,
  force?: boolean,
  orgId?: string
): Promise<TemplateApiResult[]> {
  const check = checkApiTarget(target);
  if (!check.ok) {
    progress.info(
      `${check.reason} — skipping dashboard sync. ${check.suggestion}`
    );
    return templates.map((t) => ({
      slug: t.slug,
      success: false,
      skipped: true,
    }));
  }
  const { apiBase, token } = check.target;

  const results: TemplateApiResult[] = [];

  // Use batch endpoint if multiple templates, in chunks so one request stays
  // under the API's 30 s limit.
  if (templates.length > 1) {
    const chunked = templates.length > BATCH_CHUNK_SIZE;
    let anySyncedBefore = false;
    let failedAfterSync = false;
    if (!chunked) {
      progress.start(`Syncing ${templates.length} templates to dashboard`);
    }
    for (let i = 0; i < templates.length; i += BATCH_CHUNK_SIZE) {
      const chunk = templates.slice(i, i + BATCH_CHUNK_SIZE);
      if (chunked) {
        progress.start(
          `Syncing templates ${i + 1}–${i + chunk.length} of ${templates.length}`
        );
      }
      const chunkResult = await pushBatchChunk(
        chunk,
        check.target,
        progress,
        force,
        orgId
      );
      results.push(...chunkResult.results);
      if (chunkResult.errored && anySyncedBefore) {
        failedAfterSync = true;
      }
      if (chunkResult.results.some((r) => r.success)) {
        anySyncedBefore = true;
      }
    }
    const synced = results.filter((r) => r.success).length;
    if (synced > 0) {
      const conflicted = results.filter((r) => r.conflict).length;
      const failed = results.length - synced - conflicted;
      const extra = [
        conflicted > 0 ? `${conflicted} conflicted` : "",
        failed > 0 ? `${failed} failed` : "",
      ].filter(Boolean);
      progress.succeed(
        extra.length > 0
          ? `Synced ${synced} of ${templates.length} templates to dashboard (${extra.join(", ")})`
          : `Synced ${synced} templates to dashboard`
      );
    }
    if (failedAfterSync) {
      progress.info(
        "Some templates synced before the failure; re-run the push to sync the rest."
      );
    }
  } else if (templates.length === 1) {
    const t = templates[0];
    progress.start(`Syncing ${pc.cyan(t.slug)} to dashboard`);
    try {
      const resp = await fetch(`${apiBase}/v1/templates/push`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
          ...(orgId ? { "X-Organization-Id": orgId } : {}),
        },
        body: JSON.stringify({
          slug: t.slug,
          source: t.source,
          compiledHtml: t.compiledHtml,
          compiledText: t.compiledText,
          subject: t.subject,
          previewText: t.previewText,
          emailType: t.emailType,
          variables: t.variables,
          sourceHash: t.sourceHash,
          sesTemplateName: t.sesTemplateName,
          cliProjectPath: t.cliProjectPath,
          force: force ?? false,
          ifMatch: force ? undefined : t.ifMatch,
          ifUpdatedAt: force ? undefined : t.ifUpdatedAt,
        }),
      });

      if (Number(resp.status) === 409) {
        const refusal = ((await resp.json().catch(() => null)) ??
          {}) as Refusal;
        if (!force && alreadyStored(t, refusal)) {
          results.push({
            slug: t.slug,
            updatedAt: refusal.updatedAt,
            success: true,
          });
          progress.succeed(`Synced ${pc.cyan(t.slug)} to dashboard`);
        } else {
          results.push({
            slug: t.slug,
            success: false,
            conflict: true,
            lastEditedFrom: refusal.lastEditedFrom,
          });
          progress.fail(
            (!force && refusedMessage(t, refusal)) ||
              `${pc.cyan(t.slug)} was edited on the dashboard since your last push. Overwrite it with ${pc.bold(forceOne(t.slug))}.`
          );
        }
      } else if (resp.ok) {
        const data = (await resp.json()) as {
          id: string;
          slug: string;
          updatedAt?: string;
        };
        results.push({
          slug: data.slug,
          id: data.id,
          updatedAt: data.updatedAt,
          success: true,
        });
        progress.succeed(`Synced ${pc.cyan(t.slug)} to dashboard`);
      } else {
        const body = await resp.text();
        throw new Error(`API returned ${resp.status}: ${body}`);
      }
    } catch (err) {
      const cause =
        err instanceof Error && err.cause instanceof Error
          ? `: ${err.cause.message}`
          : "";
      const msg = err instanceof Error ? err.message : String(err);
      results.push({ slug: t.slug, success: false });
      progress.fail(`Dashboard sync failed for ${t.slug}: ${msg}${cause}`);
    }
  }

  return results;
}

// ── Utilities ──

function sha256(content: string): string {
  return createHash("sha256").update(content).digest("hex");
}

// findCliNodeModules imported from ../../../utils/email/template-compiler.js
