/**
 * For the tests that send `?tenant=<name>` to the real app: a key, a request,
 * the answers every route gives for a tenant that can't be used, and a create
 * that runs while its tenant is being deleted.
 */
import { createHash, randomBytes } from "node:crypto";
import { apiKey, db, lockTenantByName, softDeleteTenant } from "@wraps/db";
import { sql } from "drizzle-orm";
import { Client } from "pg";
import { FULL_ACCESS_PERMISSIONS } from "../../services/api-keys";

/** Returns the key's secret. */
export async function insertKey(
  values: { organizationId: string; createdBy: string; name: string },
  permissions: readonly string[] = FULL_ACCESS_PERMISSIONS
): Promise<string> {
  const secret = `wraps_live_${randomBytes(20).toString("hex")}`;
  await db.insert(apiKey).values({
    ...values,
    keyHash: createHash("sha256").update(secret).digest("hex"),
    prefix: secret.slice(0, 14),
    permissions: [...permissions],
  });
  return secret;
}

export type Call = {
  method: string;
  path: string;
  query?: string;
  body?: Record<string, unknown>;
};

export async function request(
  app: { handle: (request: Request) => Promise<Response> },
  { method, path, query, body }: Call,
  bearer: string
) {
  const res = await app.handle(
    new Request(`http://localhost${path}${query ? `?${query}` : ""}`, {
      method,
      headers: {
        authorization: `Bearer ${bearer}`,
        ...(body ? { "content-type": "application/json" } : {}),
      },
      body: body && JSON.stringify(body),
    })
  );
  const text = await res.text();
  // biome-ignore lint/suspicious/noExplicitAny: test reads of JSON bodies
  return { status: res.status, body: (text ? JSON.parse(text) : null) as any };
}

export const tenantQuery = (name: string | null) =>
  name ? `tenant=${name}` : "";
export const join = (...queries: (string | undefined)[]) =>
  queries.filter(Boolean).join("&");

type Rows = Map<string, Record<string, unknown>>;
/** The rows that are not in `before`, or are different there, or are gone. */
export function changedIds(before: Rows, after: Rows): string[] {
  return [...new Set([...before.keys(), ...after.keys()])].filter(
    (id) => JSON.stringify(before.get(id)) !== JSON.stringify(after.get(id))
  );
}

export const HINT = ' If it belongs to a tenant, pass "tenant".';
export const badRequest = (error: string) => ({
  status: 400,
  body: { error, code: "BAD_REQUEST" },
});
const ONE_NAME = badRequest(
  '"tenant" must be one tenant\'s name: 1 to 64 letters, digits, hyphens or underscores.'
);
const unknown = (name: string) => ({
  status: 404,
  body: {
    error: `Tenant "${name}" not found. Register it with POST /v1/tenants.`,
    code: "NOT_FOUND",
  },
});
export const OUTSIDE_THE_ROLLOUT = badRequest(
  "Tenants aren't enabled for this organization, so \"tenant\" can't be used."
);
export const TENANT_IN_BODY = badRequest(
  'Pass "tenant" in the query string, not in the body.'
);
export const TENANT_IN_ROW = badRequest(
  'Pass "tenant" in the query string, once for the whole request, not in a row.'
);
export const FORBIDDEN = {
  status: 403,
  body: {
    error: "You don't have permission to perform this action",
    code: "FORBIDDEN",
  },
};

/**
 * Query strings that are refused although the organization has `tenant-a` and
 * `tenant-b`. `deleted` is a deleted tenant of the organization, `elsewhere`
 * one that only another organization has.
 */
export const queryRefusals = (names: { deleted: string; elsewhere: string }) =>
  [
    ["tenant=nobody", unknown("nobody")],
    [`tenant=${names.deleted}`, unknown(names.deleted)],
    [`tenant=${names.elsewhere}`, unknown(names.elsewhere)],
    ["tenant=tenant-a&tenant=tenant-a", ONE_NAME],
    ["tenant=tenant-a&tenant=tenant-b", ONE_NAME],
    ["tenant=", ONE_NAME],
    ["tenant", ONE_NAME],
    ["tenant=not%20a%20name", ONE_NAME],
    ["Tenant=tenant-a", ONE_NAME],
    ["tenant[]=tenant-a", ONE_NAME],
    ["%74enant=nobody", unknown("nobody")],
    [`tenant=${"a".repeat(65)}`, ONE_NAME],
  ] as const;

/** Fields of a body that are refused as `tenant` is. */
export const BODY_REFUSALS: Record<string, unknown>[] = [
  { tenant: "tenant-a" },
  { tenant: null },
  { Tenant: "tenant-a" },
  { "tenant[]": "tenant-a" },
];

/**
 * Runs `create` while a transaction that deletes the tenant is open, and
 * commits that once `create` waits for it or has answered. `waiting` is how
 * many connections waited.
 */
export async function whileTenantIsDeleted<T extends object>(
  organizationId: string,
  name: string,
  create: () => Promise<T>
): Promise<T & { waiting: number }> {
  const watcher = new Client({ connectionString: process.env.DATABASE_URL });
  await watcher.connect();
  let release = () => {};
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  let started = (_pid: number) => {};
  const holding = new Promise<number>((resolve) => {
    started = resolve;
  });
  const deleting = db.transaction(async (tx) => {
    const locked = await lockTenantByName(organizationId, name, tx);
    if (!locked) throw new Error("no tenant to delete");
    await softDeleteTenant(organizationId, locked.id, tx);
    const { rows } = await tx.execute<{ pid: number }>(
      sql`select pg_backend_pid() as pid`
    );
    started(rows[0]?.pid ?? 0);
    await released;
  });
  try {
    const pid = await Promise.race([holding, deleting.then(() => 0)]);
    let answered = false;
    const creating = create().finally(() => {
      answered = true;
    });
    let waiting = 0;
    const deadline = Date.now() + 20_000;
    while (waiting === 0 && !answered && Date.now() < deadline) {
      const { rows } = await watcher.query<{ n: number }>(
        "SELECT count(*)::int AS n FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))",
        [pid]
      );
      waiting = rows[0]?.n ?? 0;
    }
    release();
    await deleting;
    return { ...(await creating), waiting };
  } finally {
    release();
    await watcher.end();
  }
}

/** What a create answers when its tenant was deleted while it waited. */
export const DELETED_MEANWHILE = {
  waiting: 1,
  status: 404,
  body: {
    error: "The tenant was deleted while this request was running.",
    code: "NOT_FOUND",
  },
};
