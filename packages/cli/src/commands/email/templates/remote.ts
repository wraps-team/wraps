/**
 * Remote management of templates: `wraps email templates list|get|pull|publish|duplicate|delete`.
 *
 * These talk to the organization's templates API. Local authoring (init, push,
 * preview) stays in its own files. `pull` writes one `<slug>.tsx` per template
 * into the same folder `push` reads by default (`wraps/templates/`), with the
 * source byte-for-byte, and the shared library files into `wraps/`. In a
 * project (`wraps/wraps.config.ts`) it records what the server holds in the
 * lockfile, so the next push replaces exactly that.
 *
 * Errors: every failure prints through `fail()`, which sets `process.exitCode`
 * and emits the JSON envelope (or a clack message in human mode). Nothing here
 * raises an exception to the caller.
 *
 * Route facts this file relies on (see docs/agents/graph/agent-surface-parity-tier1/learned-rules.md):
 * - A 409 body carries its text in `message`, not `error`. `apiFailure()` reads `message` first.
 * - `awsAccountId` is an awsAccount row id, which `GET /v1/account/health` lists as `accounts[].id`.
 * - `publish` writes to SES, so it requires `--yes`. Nothing is sent before the flag check.
 * - `delete` removes templates, so it requires `--yes`. One id uses `DELETE /v1/templates/:id`;
 *   two or more use `DELETE /v1/templates` with body `{ ids }` (max 100, all-or-nothing).
 */
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";
import { log, note } from "@clack/prompts";
import pc from "picocolors";
import { validateLibraryPath } from "../../../utils/email/library-path.js";
import { loadWrapsConfig } from "../../../utils/email/template-compiler.js";
import {
  getServerLibraryFile,
  type LibraryTarget,
  listServerLibrary,
  sha256Hex,
} from "../../../utils/email/template-library.js";
import {
  sesTemplateNameFor,
  writtenElsewhere,
} from "../../../utils/email/template-push-state.js";
import {
  checkApiTarget,
  resolveApiTarget,
  type UsableApiTarget,
} from "../../../utils/shared/api-target.js";
import { WrapsError } from "../../../utils/shared/errors.js";
import {
  isJsonMode,
  jsonError,
  jsonSuccess,
} from "../../../utils/shared/json-output.js";
import {
  type Lockfile,
  loadLockfile,
  saveLockfile,
} from "../../../utils/shared/lockfile.js";
import { resolvePushOrg } from "../../../utils/shared/push-org.js";

type TemplatesListOptions = {
  limit?: string;
  cursor?: string;
  status?: string;
  channel?: string;
  search?: string;
  json?: boolean;
  token?: string;
  region?: string;
};

type TemplatesGetOptions = {
  id?: string;
  withoutSource?: boolean;
  json?: boolean;
  token?: string;
  region?: string;
};

type TemplatesPublishOptions = {
  id?: string;
  awsAccountId?: string;
  yes?: boolean;
  json?: boolean;
  token?: string;
  region?: string;
};

type TemplatesPullOptions = {
  outDir?: string;
  dryRun?: boolean;
  yes?: boolean;
  json?: boolean;
  token?: string;
  region?: string;
  verbose?: boolean;
};

type TemplatesDuplicateOptions = {
  id?: string;
  json?: boolean;
  token?: string;
  region?: string;
};

type TemplatesDeleteOptions = {
  ids?: string[];
  yes?: boolean;
  dryRun?: boolean;
  json?: boolean;
  token?: string;
  region?: string;
};

/** Raw template row as the templates routes return it. Optional fields are absent on some routes. */
type ApiTemplate = {
  id: string;
  name: string;
  description?: string | null;
  subject?: string | null;
  previewText?: string | null;
  emailType: string;
  channel: string;
  status: string;
  slug?: string | null;
  publishedAt?: string | null;
  createdAt: string;
  updatedAt: string;
  sourceHash?: string | null;
  variables?: unknown[];
  lastEditedFrom?: string | null;
  source?: string | null;
  compiledHtml?: string | null;
  compiledText?: string | null;
};

/** A row from `GET /v1/templates/pull`. The route's 200 schema lists more columns; only these fields are read. */
type PullRow = {
  id: string;
  slug?: string | null;
  source?: string | null;
  updatedAt?: string;
  lastEditedFrom?: string | null;
};

type Failure = { code: string; message: string; suggestion: string };

type ErrorBody = { error?: unknown; message?: unknown; requestId?: unknown };

const CMD = {
  list: "email.templates.list",
  get: "email.templates.get",
  pull: "email.templates.pull",
  publish: "email.templates.publish",
  duplicate: "email.templates.duplicate",
  delete: "email.templates.delete",
} as const;

const TEMPLATE_STATUSES: string[] = ["DRAFT", "PUBLISHED", "ARCHIVED"];
const TEMPLATE_CHANNELS: string[] = ["email", "sms"];

/** The bulk delete route takes at most this many ids per request. */
const DELETE_BULK_MAX = 100;

/** pull reads the route in pages of this size. The route caps `limit` at 200. */
const PULL_PAGE_SIZE = 200;
/** Safety stop for a cursor that never ends: 1000 pages of 200 is 200k templates. */
const PULL_MAX_PAGES = 1000;
/** A slug becomes a file name (`<slug>.tsx`), so only plain names are written. */
const SAFE_SLUG = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;

const PUBLISH_CONFLICT_SUGGESTION =
  "SES already holds a template of this name in this AWS account and region, and Wraps may not overwrite it. Do what the message says: rename the template (the SES name comes from it), or, for a template pushed from the CLI, run `wraps email templates push`. Publishing again unchanged is refused the same way.";

// ── Shared plumbing ──

/**
 * Print one failure and mark the process as failed. JSON mode gets the envelope;
 * human mode gets a clack message and the next step.
 */
function fail(command: string, failure: Failure): void {
  if (isJsonMode()) {
    jsonError(command, failure);
  } else {
    log.error(failure.message);
    log.info(failure.suggestion);
  }
  process.exitCode = 1;
}

function failValidation(
  command: string,
  message: string,
  suggestion: string
): void {
  fail(command, { code: "VALIDATION_FAILED", message, suggestion });
}

function failMissingId(command: string, usage: string): void {
  fail(command, {
    code: "MISSING_REQUIRED_FLAG",
    message: "A template id is required.",
    suggestion: `Usage: ${usage}. Find ids with \`wraps email templates list\`.`,
  });
}

function failUnexpected(command: string): void {
  fail(command, {
    code: "API_ERROR",
    message: "The Wraps API sent a response this command could not read.",
    suggestion: "Retry. If it keeps failing, contact support.",
  });
}

async function connect(
  command: string,
  token: string | undefined
): Promise<UsableApiTarget | null> {
  const check = checkApiTarget(await resolveApiTarget({ token }));
  if (check.ok) {
    return check.target;
  }
  fail(command, {
    code: "NOT_AUTHENTICATED",
    message: check.reason,
    suggestion: check.suggestion,
  });
  return null;
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function firstText(value: unknown): string | null {
  return typeof value === "string" && value.trim() !== "" ? value : null;
}

/** Performs one API request. On a network failure it reports the error and returns null. */
async function call(
  command: string,
  target: UsableApiTarget,
  path: string,
  init: {
    method?: "GET" | "POST" | "DELETE";
    body?: unknown;
    orgId?: string;
  } = {}
): Promise<Response | null> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${target.token}`,
    ...(init.orgId ? { "X-Organization-Id": init.orgId } : {}),
  };
  if (init.body !== undefined) {
    headers["Content-Type"] = "application/json";
  }
  try {
    return await fetch(`${target.apiBase}${path}`, {
      method: init.method ?? "GET",
      headers,
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
    });
  } catch (err) {
    fail(command, {
      code: "NETWORK_ERROR",
      message: `Could not reach the Wraps API: ${errorText(err)}`,
      suggestion:
        "Check your network connection and WRAPS_API_URL, then retry.",
    });
    return null;
  }
}

/**
 * Map a non-2xx response to a stable code. Status decides the code, never the
 * body's own `code` field, so each status keeps one code across routes.
 */
async function apiFailure(resp: Response): Promise<Failure> {
  const body = (await resp.json().catch(() => null)) as ErrorBody | null;
  // Template conflicts carry the human text in `message`; `error` is just the word "conflict".
  const message =
    firstText(body?.message) ?? firstText(body?.error) ?? `HTTP ${resp.status}`;
  const requestId = firstText(body?.requestId);

  if (resp.status === 401) {
    return {
      code: "NOT_AUTHENTICATED",
      message,
      suggestion:
        "The API key was rejected. Run `wraps auth login`, or pass a valid key with --token or WRAPS_API_KEY.",
    };
  }
  if (resp.status === 403) {
    return {
      code: "FORBIDDEN",
      message,
      suggestion:
        "Your role or this API key's scopes do not allow this. A signed-in session (wraps auth login) is checked against your role; an API key is checked against its own scopes. Template writes need the templates write permission (key scope campaigns:write). Ask an owner or admin, then retry.",
    };
  }
  if (resp.status === 404) {
    return {
      code: "NOT_FOUND",
      message,
      suggestion:
        "Check the id. Template ids come from `wraps email templates list`; AWS account ids come from `wraps email health`.",
    };
  }
  if (resp.status === 409) {
    return {
      code: "CONFLICT",
      message,
      suggestion:
        "The template changed or conflicts with another one. Check its current state with `wraps email templates get <id>`, then retry.",
    };
  }
  if (resp.status === 429) {
    return {
      code: "RATE_LIMITED",
      message,
      suggestion: "Too many requests. Wait a minute, then retry.",
    };
  }
  if (resp.status === 400 || resp.status === 422) {
    return {
      code: "VALIDATION_FAILED",
      message,
      suggestion:
        "The API rejected the request. Fix what the message names, then retry.",
    };
  }
  if (resp.status >= 500) {
    return {
      code: "SERVER_ERROR",
      message,
      suggestion: requestId
        ? `Retry shortly. If it keeps failing, contact support with request id ${requestId}.`
        : "Retry shortly. If it keeps failing, contact support.",
    };
  }
  return {
    code: "API_ERROR",
    message,
    suggestion:
      "Check the message, then retry. If it keeps failing, contact support.",
  };
}

async function readBody<T>(resp: Response): Promise<T | null> {
  return (await resp.json().catch(() => null)) as T | null;
}

function withQuery(path: string, params: URLSearchParams): string {
  const query = params.toString();
  return query ? `${path}?${query}` : path;
}

/** Parse an optional integer flag. The arg parser keeps numeric flags as strings, so convert here. */
function parseLimit(
  raw: string | undefined,
  max: number
): { ok: true; value?: number } | { ok: false; message: string } {
  if (raw === undefined) {
    return { ok: true };
  }
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1 || value > max) {
    return {
      ok: false,
      message: `--limit must be a whole number from 1 to ${max}, got "${raw}".`,
    };
  }
  return { ok: true, value };
}

// ── Output shapes ──
// Data keys are fixed per sub-command. Optional API fields become null, so a
// key never disappears from the envelope.

function listItem(row: ApiTemplate) {
  return {
    id: row.id,
    name: row.name,
    description: row.description ?? null,
    subject: row.subject ?? null,
    previewText: row.previewText ?? null,
    emailType: row.emailType,
    channel: row.channel,
    status: row.status,
    slug: row.slug ?? null,
    publishedAt: row.publishedAt ?? null,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

type TemplateDetail = ReturnType<typeof listItem> & {
  sourceHash: string | null;
  variables: unknown[];
  lastEditedFrom: string | null;
  source: string | null;
  compiledHtml: string | null;
  compiledText: string | null;
};

function detailItem(row: ApiTemplate): TemplateDetail {
  return {
    ...listItem(row),
    sourceHash: row.sourceHash ?? null,
    variables: row.variables ?? [],
    lastEditedFrom: row.lastEditedFrom ?? null,
    source: row.source ?? null,
    compiledHtml: row.compiledHtml ?? null,
    compiledText: row.compiledText ?? null,
  };
}

function printDetail(title: string, t: TemplateDetail): void {
  const kv = (label: string, value: string | null) =>
    `${pc.dim(label.padEnd(10))} ${value ?? pc.dim("—")}`;
  const sourceLine =
    t.source === null
      ? null
      : `${t.source.split("\n").length} lines (use --json to read the source)`;
  note(
    [
      kv("ID", t.id),
      kv("Name", t.name),
      kv("Slug", t.slug),
      kv("Status", t.status),
      kv("Channel", t.channel),
      kv("Subject", t.subject),
      kv("Updated", t.updatedAt),
      kv("Source", sourceLine),
    ].join("\n"),
    title
  );
}

// ── Commands ──

type ListFilters = { limit?: number; status?: string; channel?: string };

/** Checks `list` flags before any request. Returns the parsed filters, or the first problem found. */
function parseListFlags(
  options: TemplatesListOptions
):
  | { ok: true; filters: ListFilters }
  | { ok: false; message: string; suggestion: string } {
  const limit = parseLimit(options.limit, 100);
  if (!limit.ok) {
    return {
      ok: false,
      message: limit.message,
      suggestion: "Use a whole number from 1 to 100.",
    };
  }
  const status = options.status?.toUpperCase();
  if (status && !TEMPLATE_STATUSES.includes(status)) {
    return {
      ok: false,
      message: `--status must be one of ${TEMPLATE_STATUSES.join(", ")}, got "${options.status}".`,
      suggestion: "Pass one of those values to --status.",
    };
  }
  const channel = options.channel?.toLowerCase();
  if (channel && !TEMPLATE_CHANNELS.includes(channel)) {
    return {
      ok: false,
      message: `--channel must be one of ${TEMPLATE_CHANNELS.join(", ")}, got "${options.channel}".`,
      suggestion: "Pass email or sms to --channel.",
    };
  }
  return { ok: true, filters: { limit: limit.value, status, channel } };
}

function listQuery(
  options: TemplatesListOptions,
  filters: ListFilters
): URLSearchParams {
  const params = new URLSearchParams();
  if (filters.limit !== undefined) {
    params.set("limit", String(filters.limit));
  }
  if (options.cursor) {
    params.set("cursor", options.cursor);
  }
  if (filters.status) {
    params.set("status", filters.status);
  }
  if (filters.channel) {
    params.set("channel", filters.channel);
  }
  if (options.search) {
    params.set("search", options.search);
  }
  return params;
}

/**
 * `wraps email templates list`. Cursor-paged: pass `nextCursor` back as `--cursor`.
 * Flags are validated before any request is made.
 */
export async function templatesList(
  options: TemplatesListOptions
): Promise<void> {
  const command = CMD.list;
  const parsed = parseListFlags(options);
  if (!parsed.ok) {
    failValidation(command, parsed.message, parsed.suggestion);
    return;
  }

  const target = await connect(command, options.token);
  if (!target) {
    return;
  }

  const resp = await call(
    command,
    target,
    withQuery("/v1/templates", listQuery(options, parsed.filters))
  );
  if (!resp) {
    return;
  }
  if (!resp.ok) {
    fail(command, await apiFailure(resp));
    return;
  }
  const body = await readBody<{
    data?: ApiTemplate[];
    nextCursor?: string | null;
  }>(resp);
  if (!body) {
    failUnexpected(command);
    return;
  }

  const templates = (body.data ?? []).map(listItem);
  const nextCursor = body.nextCursor ?? null;

  if (isJsonMode()) {
    jsonSuccess(command, { templates, nextCursor });
    return;
  }

  if (templates.length === 0) {
    log.info("No templates found.");
    return;
  }
  note(
    templates
      .map(
        (t) =>
          `${t.name}  ${pc.dim(t.id)}  ${t.status}  ${t.slug ?? pc.dim("no slug")}`
      )
      .join("\n"),
    `Templates (${templates.length})`
  );
  if (nextCursor) {
    log.info(`More templates: add ${pc.cyan(`--cursor ${nextCursor}`)}`);
  }
}

/** `wraps email templates get <id>`. `--without-source` omits the TSX source from the response. */
export async function templatesGet(
  options: TemplatesGetOptions
): Promise<void> {
  const command = CMD.get;
  const id = options.id?.trim() ?? "";
  if (!id) {
    failMissingId(command, "wraps email templates get <id>");
    return;
  }

  const target = await connect(command, options.token);
  if (!target) {
    return;
  }

  const params = new URLSearchParams({
    source: options.withoutSource ? "false" : "true",
  });
  const resp = await call(
    command,
    target,
    withQuery(`/v1/templates/${encodeURIComponent(id)}`, params)
  );
  if (!resp) {
    return;
  }
  if (!resp.ok) {
    fail(command, await apiFailure(resp));
    return;
  }
  const body = await readBody<ApiTemplate>(resp);
  if (!body) {
    failUnexpected(command);
    return;
  }

  const template = detailItem(body);
  if (isJsonMode()) {
    jsonSuccess(command, template);
    return;
  }
  printDetail(`Template ${template.slug ?? template.id}`, template);
}

/**
 * Resolve the AWS account to publish through, when `--aws-account-id` is absent.
 * The API would otherwise pick an arbitrary account, so this only succeeds when
 * exactly one account is connected. Returns null after reporting an error.
 */
async function resolveAwsAccount(
  command: string,
  target: UsableApiTarget
): Promise<string | null> {
  const resp = await call(command, target, "/v1/account/health");
  if (!resp) {
    return null;
  }
  if (!resp.ok) {
    fail(command, await apiFailure(resp));
    return null;
  }
  const body = await readBody<{
    accounts?: Array<{ id: string; region: string }>;
  }>(resp);
  if (!body) {
    failUnexpected(command);
    return null;
  }

  const accounts = body.accounts ?? [];
  const [only] = accounts;
  if (accounts.length === 1 && only) {
    return only.id;
  }
  if (accounts.length === 0) {
    fail(command, {
      code: "NO_AWS_ACCOUNT",
      message:
        "No AWS account is connected to this organization, so there is nowhere to publish.",
      suggestion: "Set up an AWS account with `wraps email init`, then retry.",
    });
    return null;
  }
  fail(command, {
    code: "MISSING_REQUIRED_FLAG",
    message: `This organization has ${accounts.length} AWS accounts, so one must be named: ${accounts
      .map((a) => `${a.id} (${a.region})`)
      .join(", ")}.`,
    suggestion:
      "Re-run with --aws-account-id <id>, using an id from the list above or from `wraps email health`.",
  });
  return null;
}

/**
 * `wraps email templates publish <id> --yes`. This writes the template to SES
 * and makes it live, so it refuses without `--yes` before any request is made.
 */
export async function templatesPublish(
  options: TemplatesPublishOptions
): Promise<void> {
  const command = CMD.publish;
  const id = options.id?.trim() ?? "";
  if (!id) {
    failMissingId(command, "wraps email templates publish <id> --yes");
    return;
  }
  if (!options.yes) {
    fail(command, {
      code: "CONFIRMATION_REQUIRED",
      message: `Publishing ${id} makes its current content live in SES. Nothing was published.`,
      suggestion: `Review it first with \`wraps email templates get ${id}\`, then re-run with --yes.`,
    });
    return;
  }

  const target = await connect(command, options.token);
  if (!target) {
    return;
  }

  const awsAccountId =
    options.awsAccountId?.trim() || (await resolveAwsAccount(command, target));
  if (!awsAccountId) {
    return;
  }

  const resp = await call(
    command,
    target,
    `/v1/templates/${encodeURIComponent(id)}/publish`,
    { method: "POST", body: { awsAccountId } }
  );
  if (!resp) {
    return;
  }
  if (!resp.ok) {
    const failure = await apiFailure(resp);
    // On publish, 409 means SES already holds a template of this name that
    // Wraps may not overwrite. The same request is refused again.
    if (resp.status === 409) {
      failure.suggestion = PUBLISH_CONFLICT_SUGGESTION;
    }
    fail(command, failure);
    return;
  }
  const body = await readBody<{
    sesTemplateName?: string;
    publishedAt?: string;
  }>(resp);
  if (!body) {
    failUnexpected(command);
    return;
  }

  const data = {
    id,
    awsAccountId,
    sesTemplateName: body.sesTemplateName ?? null,
    publishedAt: body.publishedAt ?? null,
  };
  if (isJsonMode()) {
    jsonSuccess(command, data);
    return;
  }
  log.success(
    `Published ${id} to SES${data.sesTemplateName ? ` as ${data.sesTemplateName}` : ""}.`
  );
}

/** `wraps email templates duplicate <id>`. The copy is always a DRAFT. */
export async function templatesDuplicate(
  options: TemplatesDuplicateOptions
): Promise<void> {
  const command = CMD.duplicate;
  const id = options.id?.trim() ?? "";
  if (!id) {
    failMissingId(command, "wraps email templates duplicate <id>");
    return;
  }

  const target = await connect(command, options.token);
  if (!target) {
    return;
  }

  const resp = await call(
    command,
    target,
    `/v1/templates/${encodeURIComponent(id)}/duplicate`,
    { method: "POST" }
  );
  if (!resp) {
    return;
  }
  if (!resp.ok) {
    fail(command, await apiFailure(resp));
    return;
  }
  const body = await readBody<ApiTemplate>(resp);
  if (!body) {
    failUnexpected(command);
    return;
  }

  const copy = detailItem(body);
  if (isJsonMode()) {
    jsonSuccess(command, copy);
    return;
  }
  log.success(`Created draft copy ${copy.id} (${copy.name}).`);
}

/**
 * Reads a failed delete response. A 409 names the templates still in use and a
 * 404 on the single route names the missing id; both get delete-specific next
 * steps. Every other status uses the shared mapping.
 */
async function deleteFailure(
  resp: Response,
  singleId: string | undefined
): Promise<Failure> {
  if (resp.status === 409) {
    const body = (await resp.json().catch(() => null)) as {
      error?: unknown;
      blockingIds?: unknown;
    } | null;
    const blockingIds = Array.isArray(body?.blockingIds)
      ? body.blockingIds.filter((id): id is string => typeof id === "string")
      : [];
    return {
      code: "CONFLICT",
      message: `${firstText(body?.error) ?? "A broadcast or workflow still uses one of these templates."} Blocking template ids: ${blockingIds.join(", ") || "none reported"}.`,
      suggestion:
        "Point each draft broadcast that uses a blocking template at another one (`wraps broadcasts update <id> --template-id <other-id>`, or `--clear-template-id`). Finish or cancel each scheduled, queued or processing broadcast that uses one (`wraps broadcasts cancel <id> --yes`), and pause each enabled workflow in the dashboard, or, for a workflow defined in code, remove the template from its steps and run `wraps email workflows push` again (if the push reports a dashboard edit, ask the user before using `--force`, which overwrites those edits). Find the workflows with `wraps workflows list` and the broadcasts in the dashboard. Then re-run the delete. Nothing was deleted.",
    };
  }
  if (resp.status === 404 && singleId !== undefined) {
    return {
      code: "NOT_FOUND",
      message: `Template ${singleId} was not found in this organization. Nothing was deleted.`,
      suggestion:
        "Check the id with `wraps email templates list`, then re-run the delete.",
    };
  }
  return apiFailure(resp);
}

/** The ids to delete: trimmed, non-empty, and de-duplicated in input order. */
function deleteIds(options: TemplatesDeleteOptions): string[] {
  return [
    ...new Set(
      (options.ids ?? []).map((id) => id.trim()).filter((id) => id !== "")
    ),
  ];
}

/** Dry run: prints what would be deleted and which route it would use. No request. */
function printDeleteDryRun(
  command: string,
  ids: string[],
  route: "single" | "bulk"
): void {
  if (isJsonMode()) {
    jsonSuccess(command, {
      dryRun: true,
      route,
      wouldDelete: ids,
      deleted: [],
      notFound: [],
      count: 0,
    });
    return;
  }
  log.info(
    `Dry run: would delete ${ids.length} template(s) via the ${route} route: ${ids.join(", ")}. Nothing was deleted.`
  );
}

/**
 * Sends the delete. One id goes to the single route; more go to the bulk route
 * with the ids in the body. Both carry `confirm=true`.
 */
function sendDelete(
  command: string,
  target: UsableApiTarget,
  ids: string[],
  singleId: string | undefined
): Promise<Response | null> {
  const confirm = new URLSearchParams({ confirm: "true" });
  if (singleId === undefined) {
    return call(command, target, withQuery("/v1/templates", confirm), {
      method: "DELETE",
      body: { ids },
    });
  }
  return call(
    command,
    target,
    withQuery(`/v1/templates/${encodeURIComponent(singleId)}`, confirm),
    { method: "DELETE" }
  );
}

/**
 * Reads a successful delete response into `{ deleted, notFound }`. Returns null
 * after reporting an unreadable response.
 */
async function readDeleteResult(
  command: string,
  resp: Response,
  ids: string[],
  singleId: string | undefined
): Promise<{ deleted: string[]; notFound: string[] } | null> {
  if (singleId !== undefined) {
    const body = await readBody<{ success?: boolean }>(resp);
    if (!body || body.success !== true) {
      failUnexpected(command);
      return null;
    }
    return { deleted: [singleId], notFound: [] };
  }
  const body = await readBody<{ deleted?: number; notFound?: unknown }>(resp);
  if (!(body && Array.isArray(body.notFound))) {
    failUnexpected(command);
    return null;
  }
  const notFound = body.notFound.filter(
    (id): id is string => typeof id === "string"
  );
  return {
    deleted: ids.filter((id) => !notFound.includes(id)),
    notFound,
  };
}

function printDeleteResult(
  route: "single" | "bulk",
  result: { deleted: string[]; notFound: string[] }
): void {
  const { deleted, notFound } = result;
  log.success(
    route === "single"
      ? `Deleted template ${deleted[0]}.`
      : `Deleted ${deleted.length} template(s).`
  );
  if (notFound.length > 0) {
    log.warn(
      `Not found in this organization, so skipped: ${notFound.join(", ")}.`
    );
  }
}

/**
 * `wraps email templates delete <id...> --yes`. One id uses the single route;
 * two or more use the bulk route. Both report the same shape:
 * `{ dryRun, route, deleted, notFound, count }`.
 *
 * Refuses without `--yes` before any request. `--dry-run` previews the ids and
 * the route, with no request and no auth check. A bulk delete is all-or-nothing:
 * a template still in use fails the whole call with 409 and nothing is deleted.
 */
export async function templatesDelete(
  options: TemplatesDeleteOptions
): Promise<void> {
  const command = CMD.delete;
  const ids = deleteIds(options);
  if (ids.length === 0) {
    failMissingId(command, "wraps email templates delete <id...> --yes");
    return;
  }
  if (ids.length > DELETE_BULK_MAX) {
    failValidation(
      command,
      `${ids.length} template ids were given, but one delete accepts at most ${DELETE_BULK_MAX}. Nothing was deleted.`,
      `Split the ids into batches of ${DELETE_BULK_MAX} or fewer, and run one delete per batch with --yes.`
    );
    return;
  }

  const [first] = ids;
  const singleId = ids.length === 1 ? first : undefined;
  const route = singleId === undefined ? "bulk" : "single";

  if (options.dryRun) {
    printDeleteDryRun(command, ids, route);
    return;
  }
  if (!options.yes) {
    fail(command, {
      code: "CONFIRMATION_REQUIRED",
      message: `Deleting ${ids.length} template(s) removes them and their versions. A published SES copy is removed too if Wraps has a record of creating it, unless another template still uses that name. If any template is still used by a draft, scheduled, queued or processing broadcast, or an enabled workflow, the whole delete is refused. Nothing was deleted.`,
      suggestion: `Preview with \`wraps email templates delete ${ids.join(" ")} --dry-run\`, then re-run with --yes.`,
    });
    return;
  }

  const target = await connect(command, options.token);
  if (!target) {
    return;
  }
  const resp = await sendDelete(command, target, ids, singleId);
  if (!resp) {
    return;
  }
  if (!resp.ok) {
    fail(command, await deleteFailure(resp, singleId));
    return;
  }
  const result = await readDeleteResult(command, resp, ids, singleId);
  if (!result) {
    return;
  }

  if (isJsonMode()) {
    jsonSuccess(command, {
      dryRun: false,
      route,
      deleted: result.deleted,
      notFound: result.notFound,
      count: result.deleted.length,
    });
    return;
  }
  printDeleteResult(route, result);
}

/**
 * Read every code-pushed template in the organization.
 *
 * Uses the paginated form of `GET /v1/templates/pull` (`limit` set), not the
 * legacy unpaginated form. The unpaginated form returns everything in one
 * response with no `nextCursor`. The paginated form is bounded per request.
 * This command follows `nextCursor` until it is null, then writes, so a partial
 * read is never written.
 *
 * Consequence: `nextCursor` is not part of pull's envelope. A partial result is
 * never written, so there is no cursor to resume from.
 */
async function fetchAllPullRows(
  command: string,
  target: UsableApiTarget,
  orgId: string | undefined
): Promise<PullRow[] | null> {
  const rows: PullRow[] = [];
  const seenCursors = new Set<string>();
  let cursor: string | null = null;

  for (let page = 0; page < PULL_MAX_PAGES; page++) {
    const params = new URLSearchParams({
      limit: String(PULL_PAGE_SIZE),
      source: "true",
    });
    if (cursor) {
      params.set("cursor", cursor);
    }

    const resp = await call(
      command,
      target,
      withQuery("/v1/templates/pull", params),
      { orgId }
    );
    if (!resp) {
      return null;
    }
    if (!resp.ok) {
      fail(command, await apiFailure(resp));
      return null;
    }
    const body = await readBody<{
      templates?: PullRow[];
      nextCursor?: string | null;
    }>(resp);
    if (!body) {
      failUnexpected(command);
      return null;
    }

    rows.push(...(body.templates ?? []));
    if (!body.nextCursor) {
      return rows;
    }
    if (seenCursors.has(body.nextCursor)) {
      fail(command, {
        code: "API_ERROR",
        message:
          "The API returned a page cursor it had already returned. Nothing was written.",
        suggestion: "Retry. If it keeps failing, contact support.",
      });
      return null;
    }
    seenCursors.add(body.nextCursor);
    cursor = body.nextCursor;
  }

  fail(command, {
    code: "API_ERROR",
    message: `Stopped after ${PULL_MAX_PAGES} pages, so the organization has more templates than pull reads. Nothing was written.`,
    suggestion:
      "Contact support. Pull needs a larger page limit for this organization.",
  });
  return null;
}

/** One file pull may write. */
type PlannedFile = {
  path: string;
  source: string;
  exists: boolean;
  /** The local file already has the server's content, so it isn't written. */
  identical: boolean;
  /** Edited here while the server's copy didn't change: left as it is. */
  keep: boolean;
  written: boolean;
};

type PulledFile = PlannedFile & {
  id: string;
  slug: string;
  updatedAt?: string;
  lastEditedFrom?: string | null;
};

type LibraryPulledFile = PlannedFile & {
  /** Relative to `wraps/`, as the server and the lockfile name it. */
  libraryPath: string;
};

type SkippedRow = { id: string; slug: string | null; reason: string };

const newPlannedFile = (path: string, source: string): PlannedFile => ({
  path,
  source,
  exists: existsSync(path),
  identical: false,
  keep: false,
  written: false,
});

/**
 * Decides which rows become files and which are skipped. Nothing is written here.
 * A row is skipped when its slug cannot be a file name, is missing, or is taken by an earlier row.
 */
function planPullFiles(
  rows: PullRow[],
  outDir: string
): { files: PulledFile[]; skipped: SkippedRow[] } {
  const files: PulledFile[] = [];
  const skipped: SkippedRow[] = [];
  const slugs = new Set<string>();
  // Two slugs that differ only in case are one file on macOS and Windows.
  const spellings = new Map<string, number>();
  for (const slug of new Set(rows.map((row) => row.slug))) {
    const folded = slug?.toLowerCase() ?? "";
    spellings.set(folded, (spellings.get(folded) ?? 0) + 1);
  }
  for (const row of rows) {
    const slug = row.slug ?? null;
    if (!slug) {
      skipped.push({ id: row.id, slug: null, reason: "template has no slug" });
      continue;
    }
    if (!SAFE_SLUG.test(slug)) {
      skipped.push({
        id: row.id,
        slug,
        reason: "slug cannot be used as a file name",
      });
      continue;
    }
    if ((spellings.get(slug.toLowerCase()) ?? 0) > 1) {
      skipped.push({
        id: row.id,
        slug,
        reason: "another template's slug differs from it only in case",
      });
      continue;
    }
    if (slugs.has(slug)) {
      skipped.push({
        id: row.id,
        slug,
        reason: "another template already uses this slug",
      });
      continue;
    }
    if (typeof row.source !== "string") {
      skipped.push({ id: row.id, slug, reason: "template has no source" });
      continue;
    }
    slugs.add(slug);
    files.push({
      ...newPlannedFile(join(outDir, `${slug}.tsx`), row.source),
      id: row.id,
      slug,
      updatedAt: row.updatedAt,
      lastEditedFrom: row.lastEditedFrom,
    });
  }
  return { files, skipped };
}

/**
 * Marks the files that already match, and returns those whose local content
 * would be lost: it differs from the server's and from what the lockfile says
 * was last pushed or pulled (`lastSynced`). A file edited here whose server
 * copy is still the last synced one has nothing to bring in: unless
 * `overwrite`, it is kept and doesn't block.
 */
async function findLocalChanges<T extends PlannedFile>(
  files: T[],
  lastSynced: (file: T) => string | undefined,
  overwrite: boolean
): Promise<T[]> {
  const changed: T[] = [];
  for (const file of files) {
    if (!file.exists) {
      continue;
    }
    let local: string | null = null;
    try {
      local = await readFile(file.path, "utf8");
      // baseline:allow-next-line no-swallowed-errors — unreadable counts as changed, so it isn't overwritten
    } catch {}
    file.identical = local === file.source;
    const synced = lastSynced(file);
    if (file.identical || (local !== null && sha256Hex(local) === synced)) {
      continue;
    }
    if (!overwrite && local !== null && sha256Hex(file.source) === synced) {
      file.keep = true;
    } else {
      changed.push(file);
    }
  }
  return changed;
}

/** Writes the files that differ. Returns false after reporting a failure. */
async function writePulledFiles(
  command: string,
  files: PlannedFile[]
): Promise<boolean> {
  for (const file of files) {
    if (file.identical || file.keep) {
      continue;
    }
    try {
      await mkdir(dirname(file.path), { recursive: true });
      await writeFile(file.path, file.source, "utf8");
      file.written = true;
    } catch (err) {
      fail(command, {
        code: "WRITE_FAILED",
        message: `Could not write ${file.path}: ${errorText(err)}`,
        suggestion:
          "Check that the folder is one you can write to, then retry. Files written before the error are kept.",
      });
      return false;
    }
  }
  return true;
}

/** The project pull runs in: `wraps/wraps.config.ts` under the current directory. */
type PullProject = {
  orgId?: string;
  /** null outside a project: nothing is recorded. */
  record: {
    lockfile: Lockfile;
    org: string;
    /** The folder `push` reads templates from. */
    templatesDir: string;
  } | null;
};

/** Returns null after reporting a failure. */
async function openProject(
  command: string,
  target: UsableApiTarget,
  wrapsDir: string,
  yes: boolean | undefined
): Promise<PullProject | null> {
  if (!existsSync(join(wrapsDir, "wraps.config.ts"))) {
    return { record: null };
  }
  try {
    const config = await loadWrapsConfig(wrapsDir);
    const org = await resolvePushOrg({
      target,
      configOrg: config.org,
      yes,
      action: "pull",
    });
    const lockfile = await loadLockfile(wrapsDir);
    if (
      org &&
      lockfile.org &&
      lockfile.org.toLowerCase() !== org.slug.toLowerCase()
    ) {
      // The lockfile's hashes and IDs belong to another org.
      lockfile.templates = {};
      lockfile.workflows = {};
      lockfile.library = {};
    }
    return {
      orgId: org?.id,
      record: {
        lockfile,
        org: org?.slug ?? config.org,
        templatesDir: resolve(wrapsDir, config.templatesDir || "./templates"),
      },
    };
  } catch (err) {
    fail(command, {
      code: err instanceof WrapsError ? err.code : "CONFIG_ERROR",
      message: errorText(err),
      suggestion:
        err instanceof WrapsError && err.suggestion
          ? err.suggestion
          : "Fix wraps/wraps.config.ts, then retry.",
    });
    return null;
  }
}

type SkippedPath = { path: string; reason: string };

/** Why a path the server sent won't be written under `wraps/`, or null. */
function refusedPath(wrapsDir: string, path: string): string | null {
  const valid = validateLibraryPath(path);
  if (!valid.ok) {
    return valid.reason;
  }
  // `Templates/x.tsx` is a template on a case-insensitive disk.
  const folded = validateLibraryPath(path.toLowerCase());
  if (!folded.ok) {
    return folded.reason;
  }
  return resolve(wrapsDir, path).startsWith(resolve(wrapsDir) + sep)
    ? null
    : "the path is outside wraps/";
}

/**
 * Downloads the library files that may be written under `wraps/`. Writes
 * nothing. Returns null after reporting a failure.
 */
async function planLibraryPull(
  command: string,
  to: LibraryTarget,
  wrapsDir: string,
  verbose: boolean | undefined
): Promise<{ files: LibraryPulledFile[]; skipped: SkippedPath[] } | null> {
  const failLibrary = (error: WrapsError) => {
    fail(command, {
      code: error.code,
      message: `${error.message} Nothing was written.`,
      suggestion: error.suggestion ?? "Retry.",
    });
    return null;
  };
  const server = await listServerLibrary(to);
  if (server.kind === "failed") {
    return failLibrary(server.error);
  }
  if (server.kind === "absent") {
    if (verbose && !isJsonMode()) {
      log.info(
        "This API has no template library for your organization, so no library files were pulled."
      );
    }
    return { files: [], skipped: [] };
  }

  const paths = server.files.map((f) => f.path).sort();
  const timesSeen = new Map<string, number>();
  for (const path of paths) {
    const folded = path.toLowerCase();
    timesSeen.set(folded, (timesSeen.get(folded) ?? 0) + 1);
  }
  const files: LibraryPulledFile[] = [];
  const skipped: SkippedPath[] = [];
  for (const path of paths) {
    const refused =
      refusedPath(wrapsDir, path) ??
      ((timesSeen.get(path.toLowerCase()) ?? 0) > 1
        ? "another library file differs from it only in case"
        : null);
    if (refused) {
      skipped.push({ path, reason: refused });
      continue;
    }
    try {
      const source = await getServerLibraryFile(to, path);
      files.push({
        ...newPlannedFile(join(wrapsDir, path), source),
        libraryPath: path,
      });
    } catch (err) {
      if (err instanceof WrapsError) {
        return failLibrary(err);
      }
      throw err;
    }
  }
  return { files, skipped };
}

/**
 * Records what the server holds, so the next push replaces exactly that.
 * Returns the templates the dashboard or the API wrote since the last record:
 * pull brought back their source, and the next push replaces the rest.
 */
async function recordPull(
  wrapsDir: string,
  outDir: string,
  record: NonNullable<PullProject["record"]>,
  files: PulledFile[],
  library: LibraryPulledFile[]
): Promise<string[]> {
  const editedElsewhere: string[] = [];
  if (files.length === 0 && library.length === 0) {
    return editedElsewhere;
  }
  const { lockfile } = record;
  // A hash recorded for a file push doesn't read would let push overwrite the
  // server with a copy that never saw this content.
  if (record.templatesDir === outDir) {
    for (const file of files) {
      const { slug, source, updatedAt, lastEditedFrom } = file;
      if (existsSync(join(outDir, `${slug}.ts`))) {
        continue;
      }
      const remoteHash = sha256Hex(source);
      const entry = lockfile.templates[slug];
      if (
        writtenElsewhere(lastEditedFrom) &&
        (updatedAt === undefined || entry?.updatedAt !== updatedAt)
      ) {
        editedElsewhere.push(slug);
      }
      // `localHash` is what SES holds, which a pull doesn't change.
      lockfile.templates[slug] = entry
        ? { ...entry, remoteHash, updatedAt }
        : {
            localHash: "",
            remoteHash,
            updatedAt,
            sesTemplateName: sesTemplateNameFor(slug),
            lastPushed: "",
          };
    }
  }
  for (const { libraryPath, source } of library) {
    const hash = sha256Hex(source);
    lockfile.library[libraryPath] = { remoteHash: hash, localHash: hash };
  }
  lockfile.org = record.org;
  lockfile.lastSync = new Date().toISOString();
  await saveLockfile(wrapsDir, lockfile);
  return editedElsewhere;
}

/** A file that differs from the server's and was edited here, or has no record to tell. */
type LocalEdit = {
  path: string;
  /** `refuse` stops a pull without `--yes`; `keep` is left as it is without it. */
  action: "refuse" | "keep" | "overwrite";
};

const pathList = (files: Array<{ path: string }>) =>
  files.map((f) => f.path).join(", ");

/** What pull did, for a person. */
function printPulled(input: {
  dryRun: boolean;
  outDir: string;
  wrapsDir: string;
  templates: PlannedFile[];
  library: PlannedFile[];
  localEdits: LocalEdit[];
}): void {
  const { dryRun, outDir, wrapsDir, templates, library, localEdits } = input;
  const edited = (action: LocalEdit["action"]) =>
    localEdits.filter((e) => e.action === action);
  const writes = (f: PlannedFile) => !(f.identical || f.keep);
  const toWrite = templates.filter(writes).length;
  const libraryToWrite = library.filter(writes).length;
  if (dryRun) {
    log.info(
      `Dry run: ${toWrite} template(s) would be written to ${outDir} and ${libraryToWrite} library file(s) under ${wrapsDir}. Nothing was written.`
    );
  } else {
    log.success(`Wrote ${toWrite} template(s) to ${outDir}.`);
    if (libraryToWrite > 0) {
      log.success(`Wrote ${libraryToWrite} library file(s) under ${wrapsDir}.`);
    }
  }
  const all = [...templates, ...library];
  const same = all.filter((f) => f.identical).length;
  if (same > 0) {
    log.info(`${same} file(s) already match the server.`);
  }
  const refused = edited("refuse");
  if (dryRun && refused.length > 0) {
    log.info(
      `Without --yes this pull would be refused: ${refused.length} file(s) have local changes it would overwrite: ${pathList(refused)}.`
    );
  }
  const overwritten = edited("overwrite");
  if (dryRun && overwritten.length > 0) {
    log.info(
      `--yes would replace ${overwritten.length} file(s) with local edits: ${pathList(overwritten)}.`
    );
  }
  const kept = edited("keep");
  if (kept.length > 0) {
    log.info(
      `${kept.length} file(s) with local edits left as they are: the server has nothing new for them. Use --yes to replace them: ${pathList(kept)}.`
    );
  }
}

/**
 * `wraps email templates pull [--out-dir <dir>] [--dry-run] [--yes]`.
 *
 * Writes `<slug>.tsx` per template to `--out-dir`, defaulting to
 * `wraps/templates` under the current directory, the folder `wraps email
 * templates push` reads, and the shared library files under `wraps/` (not with
 * another `--out-dir`). Overwrite protection: a file edited since the last
 * push or pull, or one that differs with no record of either, stops the whole
 * pull unless `--yes` is given. A file that already matches is not written.
 * `--dry-run` never writes and never refuses; it reports what would happen,
 * including which files exist.
 */
export async function templatesPull(
  options: TemplatesPullOptions
): Promise<void> {
  const command = CMD.pull;
  const wrapsDir = join(process.cwd(), "wraps");
  const defaultOutDir = resolve(wrapsDir, "templates");
  const outDir = resolve(options.outDir || defaultOutDir);

  const target = await connect(command, options.token);
  if (!target) {
    return;
  }
  const project = await openProject(command, target, wrapsDir, options.yes);
  if (!project) {
    return;
  }
  const rows = await fetchAllPullRows(command, target, project.orgId);
  if (!rows) {
    return;
  }
  const { files, skipped } = planPullFiles(rows, outDir);

  const pullsLibrary = outDir === defaultOutDir;
  const library = pullsLibrary
    ? await planLibraryPull(
        command,
        { target, orgId: project.orgId },
        wrapsDir,
        options.verbose
      )
    : { files: [], skipped: [] };
  if (!library) {
    return;
  }

  // A lockfile describes the files in this project's folders, not another one.
  const record = pullsLibrary ? project.record : null;
  const changed: PlannedFile[] = [
    ...(await findLocalChanges(
      files,
      (f) =>
        record?.templatesDir === outDir
          ? record.lockfile.templates[f.slug]?.remoteHash
          : undefined,
      options.yes === true
    )),
    ...(await findLocalChanges(
      library.files,
      (f) => record?.lockfile.library[f.libraryPath]?.localHash,
      options.yes === true
    )),
  ];
  // `--yes` replaces the kept files too, so whatever offers it names them.
  const kept = [...files, ...library.files].filter((f) => f.keep);
  const localEdits: LocalEdit[] = [
    ...changed.map((f) => ({
      path: f.path,
      action: options.yes ? ("overwrite" as const) : ("refuse" as const),
    })),
    ...kept.map((f) => ({ path: f.path, action: "keep" as const })),
  ];
  const dryRun = options.dryRun === true;
  if (!dryRun && changed.length > 0 && !options.yes) {
    const also =
      kept.length > 0
        ? ` --yes would also replace ${kept.length} file(s) with local edits the server has nothing new for, which are otherwise left as they are: ${pathList(kept)}.`
        : "";
    fail(command, {
      code: "WOULD_OVERWRITE",
      message: `${changed.length} local file(s) have changes that would be overwritten. Nothing was written: ${pathList(changed)}.${also}`,
      suggestion:
        "Copy any edit you want to keep elsewhere, then re-run with --yes to replace the files named above. --out-dir writes templates somewhere else, and --dry-run previews.",
    });
    return;
  }
  if (!dryRun) {
    if (!(await writePulledFiles(command, [...files, ...library.files]))) {
      return;
    }
    const newlyEdited = record
      ? await recordPull(wrapsDir, outDir, record, files, library.files)
      : [];
    if (newlyEdited.length > 0 && !isJsonMode()) {
      log.warn(
        `Last edited on the dashboard or through the API: ${newlyEdited.join(", ")}. A pull brings back the source only, so check the subject, preview text, email type and variables there: your next push replaces them with your file's.`
      );
    }
  }

  if (isJsonMode()) {
    jsonSuccess(command, {
      outDir,
      dryRun,
      files: files.map(({ id, slug, path, exists, written }) => ({
        id,
        slug,
        path,
        exists,
        written,
      })),
      skipped,
      // Every run, dry ones too: a script can't have missed it the first time.
      editedElsewhere: files
        .filter((f) => writtenElsewhere(f.lastEditedFrom))
        .map(({ slug, lastEditedFrom }) => ({ slug, lastEditedFrom })),
      localEdits,
      library: {
        files: library.files.map(({ libraryPath, exists, written }) => ({
          path: libraryPath,
          exists,
          written,
        })),
        skipped: library.skipped,
      },
    });
    return;
  }

  printPulled({
    dryRun,
    outDir,
    wrapsDir,
    templates: files,
    library: library.files,
    localEdits,
  });
  if (!pullsLibrary) {
    log.info(
      "Library files (modules your templates import) are not pulled with --out-dir."
    );
  }
  for (const row of skipped) {
    log.warn(`Skipped ${row.slug ?? row.id}: ${row.reason}.`);
  }
  for (const row of library.skipped) {
    log.warn(`Skipped ${row.path}: ${row.reason}.`);
  }
}
