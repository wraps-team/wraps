/**
 * Topic CRUD and subscriber listing for the public API.
 *
 * Lifted from `apps/web/src/actions/topics.ts`. The dashboard action is
 * Next-only (`revalidatePath`, `orgAction`, `getAuditContext` reads `headers()`),
 * so the query and audit logic is copied here instead of imported. Behaviour
 * (validation text, slug rules, audit actions, count joins) matches the action.
 *
 * Every query on topics and contacts takes the caller's tenant scope, including
 * lookups by id.
 */

import {
  auditLog,
  countTopicAudience,
  db,
  deleteTopic,
  findTopic,
  findTopicBySlug,
  findTopicWithCreator,
  insertTopic,
  listTopicSubscribers,
  listTopicsWithCreator,
  type TenantScope,
  type TopicUpdate,
  updateTopicFields,
  user,
} from "@wraps/db";
import { eq } from "drizzle-orm";

export type ServiceFailure = {
  ok: false;
  status: 400 | 404 | 409;
  error: string;
};

export type ServiceResult<T> = { ok: true; value: T } | ServiceFailure;

export type TopicView = {
  id: string;
  name: string;
  slug: string;
  description: string | null;
  public: boolean;
  doubleOptIn: boolean;
  subscriberCount: number;
  sendableCount: number;
  pendingCount: number;
  createdAt: Date;
  updatedAt: Date;
  createdBy: { id: string; name: string; email: string } | null;
};

export type SubscriberStatus = "subscribed" | "pending" | "unsubscribed";

export type TopicSubscriberView = {
  contactId: string;
  email: string;
  status: string;
  subscribedAt: Date | null;
  unsubscribedAt: Date | null;
};

export type CreateTopicInput = {
  name: string;
  slug?: string;
  description?: string;
  public?: boolean;
  doubleOptIn?: boolean;
};

export type UpdateTopicInput = {
  name?: string;
  slug?: string;
  description?: string | null;
  public?: boolean;
  doubleOptIn?: boolean;
};

/** The person behind the request. Mutations are audited against this. */
export type TopicActor = {
  /** For an API key, its creator (null once gone). */
  userId: string | null;
  ipAddress: string | null;
  userAgent: string | null;
};

type DbTransaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

function fail(status: ServiceFailure["status"], error: string): ServiceFailure {
  return { ok: false, status, error };
}

/** Copied from `apps/web/src/lib/topics.ts` (`generateSlug`). */
export function generateSlug(name: string): string {
  return name
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9\s-]/g, "")
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
}

function toView(
  t: {
    id: string;
    name: string;
    slug: string;
    description: string | null;
    public: boolean;
    doubleOptIn: boolean;
    createdAt: Date;
    updatedAt: Date;
    createdByUser: { id: string; name: string; email: string } | null;
  },
  audience:
    | { subscribed: number; sendable: number; pending: number }
    | undefined
): TopicView {
  return {
    id: t.id,
    name: t.name,
    slug: t.slug,
    description: t.description,
    public: t.public,
    doubleOptIn: t.doubleOptIn,
    subscriberCount: audience?.subscribed ?? 0,
    sendableCount: audience?.sendable ?? 0,
    pendingCount: audience?.pending ?? 0,
    createdAt: t.createdAt,
    updatedAt: t.updatedAt,
    createdBy: t.createdByUser,
  };
}

async function actorEmail(userId: string | null): Promise<string | null> {
  if (!userId) {
    return null;
  }
  const [row] = await db
    .select({ email: user.email })
    .from(user)
    .where(eq(user.id, userId))
    .limit(1);
  return row?.email ?? null;
}

/**
 * Runs `fn` and the audit-log insert in one transaction, the same as the
 * dashboard's `ctx.audited`. A failed mutation leaves no audit row.
 */
async function audited<T>(
  organizationId: string,
  actor: TopicActor,
  fn: (tx: DbTransaction) => Promise<T>,
  fields: (result: T) => {
    action: string;
    resource: string;
    resourceId: string | null;
    metadata: Record<string, unknown>;
  }
): Promise<T> {
  const email = await actorEmail(actor.userId);
  return db.transaction(async (tx) => {
    const result = await fn(tx);
    const entry = fields(result);
    await tx.insert(auditLog).values({
      organizationId,
      userId: actor.userId,
      actorEmail: email,
      action: entry.action,
      resource: entry.resource,
      resourceId: entry.resourceId,
      metadata: entry.metadata,
      ipAddress: actor.ipAddress,
      userAgent: actor.userAgent,
    });
    return result;
  });
}

export async function listTopicsForOrg(
  scope: TenantScope
): Promise<TopicView[]> {
  const topics = await listTopicsWithCreator(scope);

  const audience = await countTopicAudience(
    scope,
    topics.map((t) => t.id)
  );

  return topics.map((t) => toView(t, audience.get(t.id)));
}

export async function getTopicForOrg(
  scope: TenantScope,
  topicId: string
): Promise<TopicView | null> {
  const t = await findTopicWithCreator(topicId, scope);
  if (!t) {
    return null;
  }

  const audience = (await countTopicAudience(scope, [topicId])).get(topicId);
  return toView(t, audience);
}

export async function createTopicForOrg(
  scope: TenantScope,
  actor: TopicActor,
  data: CreateTopicInput
): Promise<ServiceResult<TopicView>> {
  if (!data.name || data.name.trim().length < 1) {
    return fail(400, "Topic name is required");
  }

  const slug = data.slug
    ? data.slug.toLowerCase().trim()
    : generateSlug(data.name);
  if (!slug || slug.length < 1) {
    return fail(400, "Invalid topic slug");
  }

  const existing = await findTopicBySlug(slug, scope);
  if (existing) {
    return fail(409, "A topic with this slug already exists");
  }

  const created = await audited(
    scope.organizationId,
    actor,
    (tx) =>
      insertTopic(
        {
          organizationId: scope.organizationId,
          tenantId: scope.tenantId,
          name: data.name.trim(),
          slug,
          description: data.description?.trim() || null,
          public: data.public ?? true,
          doubleOptIn: data.doubleOptIn ?? false,
          createdBy: actor.userId,
        },
        tx
      ),
    (r) => ({
      action: "topic.created",
      resource: "topic",
      resourceId: r.id,
      metadata: { topicId: r.id, name: r.name, slug: r.slug },
    })
  );

  const view = await getTopicForOrg(scope, created.id);
  if (!view) {
    return fail(404, "Topic not found");
  }
  return { ok: true, value: view };
}

export async function updateTopicForOrg(
  scope: TenantScope,
  actor: TopicActor,
  topicId: string,
  data: UpdateTopicInput
): Promise<ServiceResult<TopicView>> {
  const existing = await findTopic(topicId, scope);
  if (!existing) {
    return fail(404, "Topic not found");
  }

  const updateData: TopicUpdate = {
    updatedAt: new Date(),
  };

  if (data.name !== undefined) {
    if (!data.name || data.name.trim().length < 1) {
      return fail(400, "Topic name is required");
    }
    updateData.name = data.name.trim();
  }

  if (data.slug !== undefined) {
    const slug = data.slug.toLowerCase().trim();
    if (!slug || slug.length < 1) {
      return fail(400, "Invalid topic slug");
    }

    const duplicate = await findTopicBySlug(slug, scope, topicId);
    if (duplicate) {
      return fail(409, "A topic with this slug already exists");
    }

    updateData.slug = slug;
  }

  if (data.description !== undefined) {
    updateData.description = data.description?.trim() || null;
  }
  if (data.public !== undefined) {
    updateData.public = data.public;
  }
  if (data.doubleOptIn !== undefined) {
    updateData.doubleOptIn = data.doubleOptIn;
  }

  await audited(
    scope.organizationId,
    actor,
    (tx) => updateTopicFields(topicId, scope, updateData, tx),
    () => ({
      action: "topic.updated",
      resource: "topic",
      resourceId: topicId,
      metadata: { topicId, name: updateData.name ?? existing.name },
    })
  );

  const view = await getTopicForOrg(scope, topicId);
  if (!view) {
    return fail(404, "Topic not found");
  }
  return { ok: true, value: view };
}

/**
 * Deletes a topic. Subscriptions cascade (`contact_topic`). The route is
 * responsible for the `confirm=true` gate; this function does not check it.
 */
export async function deleteTopicForOrg(
  scope: TenantScope,
  actor: TopicActor,
  topicId: string
): Promise<ServiceResult<{ success: true }>> {
  const existing = await findTopic(topicId, scope);
  if (!existing) {
    return fail(404, "Topic not found");
  }

  await audited(
    scope.organizationId,
    actor,
    (tx) => deleteTopic(topicId, scope, tx),
    () => ({
      action: "topic.deleted",
      resource: "topic",
      resourceId: topicId,
      metadata: { topicId },
    })
  );

  return { ok: true, value: { success: true } };
}

export async function listTopicSubscribersForOrg(
  scope: TenantScope,
  topicId: string,
  options: { page: number; pageSize: number; status?: SubscriberStatus }
): Promise<
  ServiceResult<{
    subscribers: TopicSubscriberView[];
    total: number;
    page: number;
    pageSize: number;
  }>
> {
  const { page, pageSize } = options;

  const topicExists = await findTopic(topicId, scope);
  if (!topicExists) {
    return fail(404, "Topic not found");
  }

  const { subscribers, total } = await listTopicSubscribers(
    topicId,
    scope,
    options
  );

  return {
    ok: true,
    value: {
      subscribers: subscribers.map((r) => ({ ...r, email: r.email || "" })),
      total,
      page,
      pageSize,
    },
  };
}
