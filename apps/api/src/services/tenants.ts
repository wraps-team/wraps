/**
 * The organization's tenants: register, read, change, delete and restore.
 *
 * A tenant is found by (organization, name). A deleted one counts as unknown,
 * except when its name is registered again. Nothing here calls AWS: the SES
 * tenant with the same name is neither created nor deleted.
 */

import {
  countTenantRows,
  findAwsAccountForOrg,
  findTenantByName,
  findTenantByNameIncludingDeleted,
  insertTenant,
  lockTenantByName,
  restoreTenant,
  softDeleteTenant,
  type Tenant,
  type TenantFields,
  type TenantRowCounts,
  updateTenantFields,
} from "@wraps/db";
import { type AuditActor, type AuditEntry, audited } from "./audited";

export type TenantFailure = {
  ok: false;
  status: 404 | 409;
  error: string;
  /** What keeps the tenant from being deleted. */
  counts?: TenantRowCounts;
};

type TenantAction = "created" | "updated" | "deleted" | "restored";

/** `action` is what happened to the tenant, or null when nothing did. */
type TenantChange = {
  ok: true;
  tenant: Tenant;
  action: TenantAction | null;
};

export type TenantResult = TenantChange | TenantFailure;

function notFound(name: string): TenantFailure {
  return {
    ok: false,
    status: 404,
    error: `Tenant "${name}" not found. Register it with POST /v1/tenants.`,
  };
}

/** The 404 of an insert that `holdLiveTenant` stopped. */
export const TENANT_JUST_DELETED =
  "The tenant was deleted while this request was running.";

/**
 * Says whose list an audit row or a notification is about. Nothing for the
 * organization's own.
 */
export function tenantMetadata(tenant: Tenant | null) {
  return tenant ? { tenant: tenant.name } : {};
}

function nameWasDeleted(name: string): TenantFailure {
  return {
    ok: false,
    status: 409,
    error: `Tenant "${name}" was deleted. Send "restore": true to bring it back. Earlier opt-outs are gone.`,
  };
}

function auditEntry(result: TenantResult): AuditEntry | null {
  if (!(result.ok && result.action)) {
    return null;
  }
  return {
    action: `tenant.${result.action}`,
    resource: "tenant",
    resourceId: result.tenant.id,
    metadata: { name: result.tenant.name },
  };
}

/** A failure when `fields` names an AWS account the organization doesn't have. */
async function checkAwsAccount(
  organizationId: string,
  fields: TenantFields
): Promise<TenantFailure | null> {
  if (
    !fields.defaultAwsAccountId ||
    (await findAwsAccountForOrg(fields.defaultAwsAccountId, organizationId))
  ) {
    return null;
  }
  return {
    ok: false,
    status: 404,
    error: "defaultAwsAccountId: AWS account not found",
  };
}

export async function getTenantForOrg(
  organizationId: string,
  name: string
): Promise<TenantResult> {
  const tenant = await findTenantByName(organizationId, name);
  return tenant ? { ok: true, tenant, action: null } : notFound(name);
}

/**
 * Registers a tenant. A live one is returned as stored. A deleted one is
 * refused, or with `restore` made live again with its stored fields.
 */
export async function createTenantForOrg(
  organizationId: string,
  actor: AuditActor,
  name: string,
  fields: TenantFields,
  restore: boolean
): Promise<TenantResult> {
  const refused = await checkAwsAccount(organizationId, fields);
  if (refused) {
    return refused;
  }

  return audited<TenantResult>(
    organizationId,
    actor,
    async (tx) => {
      // The insert decides, so two requests at once can't both create it: the
      // second waits for the first, then reads what it stored.
      const created = await insertTenant(
        { ...fields, organizationId, name },
        tx
      );
      if (created) {
        return { ok: true, tenant: created, action: "created" };
      }

      let stored = await findTenantByNameIncludingDeleted(
        organizationId,
        name,
        tx
      );
      let action: TenantAction | null = null;
      if (stored?.deletedAt && restore) {
        // False when another request restored it first.
        if (await restoreTenant(organizationId, stored.id, tx)) {
          action = "restored";
        }
        stored = await findTenantByName(organizationId, name, tx);
      }
      if (!stored || stored.deletedAt) {
        return nameWasDeleted(name);
      }
      return { ok: true, tenant: stored, action };
    },
    auditEntry
  );
}

/** Changes the fields that are in `fields`; null clears one. */
export async function updateTenantForOrg(
  organizationId: string,
  actor: AuditActor,
  name: string,
  fields: TenantFields
): Promise<TenantResult> {
  const refused = await checkAwsAccount(organizationId, fields);
  if (refused) {
    return refused;
  }

  return audited<TenantResult>(
    organizationId,
    actor,
    async (tx) => {
      const stored = await findTenantByName(organizationId, name, tx);
      if (!stored) {
        return notFound(name);
      }
      const keys = Object.keys(fields) as (keyof TenantFields)[];
      if (keys.every((key) => fields[key] === stored[key])) {
        return { ok: true, tenant: stored, action: null };
      }
      const updated = await updateTenantFields(
        organizationId,
        stored.id,
        fields,
        tx
      );
      return updated
        ? { ok: true, tenant: updated, action: "updated" }
        : notFound(name);
    },
    auditEntry
  );
}

/** Refused while the tenant has rows that would be left without it. */
export async function deleteTenantForOrg(
  organizationId: string,
  actor: AuditActor,
  name: string
): Promise<TenantResult> {
  return audited<TenantResult>(
    organizationId,
    actor,
    async (tx) => {
      const tenant = await lockTenantByName(organizationId, name, tx);
      if (!tenant) {
        return notFound(name);
      }
      const counts = await countTenantRows(organizationId, tenant.id, tx);
      if (Object.values(counts).some((count) => count > 0)) {
        return {
          ok: false,
          status: 409,
          error: `Tenant "${name}" can't be deleted while it has contacts, topics, segments, workflows, or broadcasts that are drafts, scheduled or sending.`,
          counts,
        };
      }
      await softDeleteTenant(organizationId, tenant.id, tx);
      return { ok: true, tenant, action: "deleted" };
    },
    auditEntry
  );
}
