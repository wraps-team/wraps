/**
 * Batch Sending Routes
 *
 * POST /v1/batch - Create a new batch send
 * GET /v1/batch/:id - Get batch send status
 * PATCH /v1/batch/:id - Edit a scheduled batch send before it starts
 */

import {
  and,
  batchSend,
  cancelBroadcast,
  countBroadcastRecipients,
  countBroadcastSkipped,
  createBroadcast,
  db,
  eq,
  fetchTopicsForSubscription,
  findAwsAccountForOrg,
  findBroadcast,
  findSegment,
  findTemplateForValidation,
  getBroadcastClickBreakdown,
  listBroadcastRecipients,
  listBroadcasts,
  markBroadcastNotScheduled,
  promoteBroadcast,
  updateScheduledBroadcast,
} from "@wraps/db";
import { type Static, t } from "elysia";
import { checkBroadcastEntitlements } from "../lib/plan-features";
import { requirePermission } from "../lib/require-permission";
import { createAuthenticatedRoutes, getAuth } from "../middleware/auth";
import { planGateMiddleware } from "../middleware/plan-gate";
import { rateLimitMiddleware } from "../middleware/rate-limit";
import { enqueueJob } from "../services/queue";
import {
  createBroadcastSchedule,
  deleteBroadcastSchedule,
} from "../services/scheduler";

// Batch send request schema
const createBatchSchema = t.Object({
  channel: t.Optional(
    t.Union([t.Literal("email"), t.Literal("sms")], {
      description: "Channel to send through",
    })
  ),
  name: t.Optional(
    t.String({ description: "Name for the batch send", maxLength: 255 })
  ),
  // Recipient targeting
  audienceType: t.Optional(
    t.Union([t.Literal("all"), t.Literal("topic"), t.Literal("segment")], {
      description: "Audience targeting type",
    })
  ),
  topicId: t.Optional(
    t.String({ description: "Topic ID to target", maxLength: 36 })
  ),
  segmentId: t.Optional(
    t.String({ description: "Segment ID to target", maxLength: 36 })
  ),
  // Email-specific fields
  subject: t.Optional(
    t.String({ description: "Email subject line", maxLength: 998 })
  ),
  previewText: t.Optional(
    t.String({ description: "Email preview text", maxLength: 500 })
  ),
  from: t.Optional(
    t.String({ description: "From email address", maxLength: 255 })
  ),
  fromName: t.Optional(
    t.String({ description: "From display name", maxLength: 100 })
  ),
  replyTo: t.Optional(
    t.String({ description: "Reply-to email address", maxLength: 255 })
  ),
  templateId: t.Optional(
    t.String({ description: "Email template ID", maxLength: 36 })
  ),
  htmlContent: t.Optional(
    t.String({ description: "Raw HTML content (if not using template)" })
  ),
  // Variable mappings for custom template variables
  variableMappings: t.Optional(
    t.Array(
      t.Object({
        variableName: t.String({ description: "Template variable name" }),
        source: t.Union([
          t.Object({
            type: t.Literal("static"),
            value: t.String({ description: "Static value" }),
          }),
          t.Object({
            type: t.Literal("contact"),
            field: t.String({ description: "Contact field name" }),
          }),
        ]),
      }),
      { description: "Variable mappings for custom template variables" }
    )
  ),
  // SMS-specific fields (Phase 3)
  body: t.Optional(t.String({ description: "SMS body text", maxLength: 1600 })),
  senderId: t.Optional(
    t.String({ description: "SMS sender ID", maxLength: 20 })
  ),
  // Scheduling
  scheduledFor: t.Optional(
    t.String({
      description: "ISO 8601 datetime for scheduled send",
      format: "date-time",
    })
  ),
  // AWS account to use
  awsAccountId: t.String({
    description: "AWS account ID to use for sending",
    maxLength: 36,
  }),
  // Pre-counted recipients (from web action validation)
  totalRecipients: t.Optional(
    t.Number({ description: "Pre-counted recipient count" })
  ),
});

const skippedCountSchema = t.Number({
  description:
    "Recipients skipped because the template's required variables were missing for them. Derived from per-recipient rows; 0 for broadcasts that predate them.",
});

// Batch send response schema
const batchResponseSchema = t.Object({
  id: t.String({ description: "Batch ID" }),
  status: t.String({
    description:
      "Batch status (queued, scheduled, processing, completed, failed, cancelled)",
  }),
  channel: t.String({ description: "Channel (email or sms)" }),
  totalRecipients: t.Number({ description: "Total number of recipients" }),
  createdAt: t.String({
    description: "Creation timestamp",
    format: "date-time",
  }),
  warning: t.Optional(
    t.String({
      description:
        "Set when the broadcast was accepted but something about it needs saying — e.g. it was marked scheduled in an environment with no scheduler configured, so it will never fire.",
    })
  ),
});

// Same shape the segments routes return for an unknown or foreign id.
const notFoundResponseSchema = t.Object({ error: t.String() });
const errorResponseSchema = t.Object({ error: t.String() });

/**
 * A `scheduledFor` in the past used to fall through to `isScheduled = false`
 * and send immediately. Clock skew between the browser and the server, or a
 * retried request, silently converted "schedule for later" into "send now" —
 * an irreversible action the caller did not ask for. Reject instead.
 *
 * The tolerance absorbs ordinary skew: anything inside it was plainly meant as
 * "now" and sends now, which is what the caller expected either way.
 */
const SCHEDULE_PAST_TOLERANCE_MS = 60 * 1000;

/**
 * Outside production, EventBridge Scheduler is usually unconfigured and
 * createBroadcastSchedule is a no-op. The batch still gets status 'scheduled',
 * so without this the dashboard reported "Scheduled" for a send that would
 * never fire — a self-hosted deployment's first scheduled broadcast just
 * vanished.
 */
const SCHEDULER_UNCONFIGURED_WARNING =
  "Scheduling is not configured in this environment, so this broadcast will not send automatically. Send it now, or configure EventBridge Scheduler (BATCH_QUEUE_ARN and SCHEDULER_ROLE_ARN).";

/**
 * How close to its send time a scheduled broadcast stops accepting edits. The
 * worker reads the row when the schedule fires; an edit landing after that
 * read would apply to later chunks only, splitting one send across two
 * versions of the broadcast.
 */
const SCHEDULED_EDIT_CUTOFF_MS = 60 * 1000;

const SCHEDULE_RECREATE_FAILED_MESSAGE =
  "The schedule for this broadcast could not be moved after an edit, so it will not send automatically. Edit it again to reschedule, or cancel it.";

async function markBroadcastScheduleUnconfigured(
  batchId: string,
  organizationId: string
): Promise<void> {
  await markBroadcastNotScheduled(
    batchId,
    organizationId,
    SCHEDULER_UNCONFIGURED_WARNING
  );
}

function resolveSchedule(
  raw: string | undefined
):
  | { ok: true; scheduledFor: Date | undefined; isScheduled: boolean }
  | { ok: false; error: string } {
  if (!raw) {
    return { ok: true, scheduledFor: undefined, isScheduled: false };
  }
  const scheduledFor = new Date(raw);
  if (Number.isNaN(scheduledFor.getTime())) {
    return { ok: false, error: "scheduledFor is not a valid date" };
  }
  const msFromNow = scheduledFor.getTime() - Date.now();
  if (msFromNow < -SCHEDULE_PAST_TOLERANCE_MS) {
    return {
      ok: false,
      error:
        "The scheduled time is in the past. Pick a future time, or send now — a past schedule will not be converted into an immediate send.",
    };
  }
  if (msFromNow <= 0) {
    return { ok: true, scheduledFor: undefined, isScheduled: false };
  }
  return { ok: true, scheduledFor, isScheduled: true };
}

/**
 * The body can name a segment, topic or template by id. Each id is stored on
 * the broadcast and read back at send time, so it must belong to the caller's
 * organization: an id from another org, or a deleted one, would otherwise be
 * accepted and produce a broadcast that targets nothing. Every lookup is
 * org-scoped, so a foreign id comes back empty and is reported as not found,
 * the same 404 the segments routes return. Returns the error message for the
 * first reference that does not resolve, or null when all of them do.
 */
async function findUnresolvedReference(
  body: { segmentId?: string; topicId?: string; templateId?: string },
  organizationId: string
): Promise<string | null> {
  if (body.segmentId) {
    const row = await findSegment(body.segmentId, organizationId);
    if (!row) {
      return "Segment not found";
    }
  }
  if (body.topicId) {
    // Org-scoped topic lookup by id; there is no single-row finder for topics.
    const [row] = await fetchTopicsForSubscription(
      [body.topicId],
      organizationId
    );
    if (!row) {
      return "Topic not found";
    }
  }
  if (body.templateId) {
    const row = await findTemplateForValidation(
      body.templateId,
      organizationId
    );
    if (!row) {
      return "Template not found";
    }
  }
  return null;
}

/** The fields an edit to a scheduled broadcast takes. */
export const scheduledEditBodySchema = t.Object({
  channel: t.Optional(t.Union([t.Literal("email"), t.Literal("sms")])),
  name: t.Optional(t.Nullable(t.String({ maxLength: 255 }))),
  audienceType: t.Optional(
    t.Union([t.Literal("all"), t.Literal("topic"), t.Literal("segment")])
  ),
  topicId: t.Optional(t.Nullable(t.String({ maxLength: 36 }))),
  segmentId: t.Optional(t.Nullable(t.String({ maxLength: 36 }))),
  subject: t.Optional(t.Nullable(t.String({ maxLength: 998 }))),
  previewText: t.Optional(t.Nullable(t.String({ maxLength: 500 }))),
  from: t.Optional(t.Nullable(t.String({ maxLength: 255 }))),
  fromName: t.Optional(t.Nullable(t.String({ maxLength: 100 }))),
  replyTo: t.Optional(t.Nullable(t.String({ maxLength: 255 }))),
  templateId: t.Optional(t.Nullable(t.String({ maxLength: 36 }))),
  htmlContent: t.Optional(t.Nullable(t.String())),
  variableMappings: t.Optional(
    t.Nullable(
      t.Array(
        t.Object({
          variableName: t.String(),
          source: t.Union([
            t.Object({
              type: t.Literal("static"),
              value: t.String(),
            }),
            t.Object({
              type: t.Literal("contact"),
              field: t.String(),
            }),
          ]),
        })
      )
    )
  ),
  body: t.Optional(t.Nullable(t.String({ maxLength: 1600 }))),
  senderId: t.Optional(t.Nullable(t.String({ maxLength: 20 }))),
  scheduledFor: t.Optional(t.String({ format: "date-time" })),
  awsAccountId: t.Optional(t.String({ maxLength: 36 })),
  totalRecipients: t.Optional(t.Number()),
});

export type ScheduledEditBody = Static<typeof scheduledEditBodySchema>;

export const scheduledEditResponseSchema = t.Object({
  id: t.String(),
  status: t.String(),
  scheduledFor: t.String({ format: "date-time" }),
  warning: t.Optional(t.String()),
});

/** How an edit to a scheduled broadcast behaves, for the route's OpenAPI text. */
export const SCHEDULED_EDIT_DESCRIPTION =
  "Edits a scheduled batch send that has not started. Omitted fields keep their stored value; `null` clears a field. The broadcast stays scheduled: `scheduledFor` must be in the future, and changing it, the AWS account or the channel moves the EventBridge schedule. Rejected with 409 within 60 seconds of the send time or once sending has started.";

/**
 * Edits a scheduled broadcast that has not started.
 *
 * PATCH /v1/batch/:id lives in batch-lifecycle.ts, which edits drafts itself
 * and calls this for a scheduled broadcast. One route serves both because
 * the two routers share the /v1/batch prefix: when each declared its own
 * PATCH /:id, the one mounted first took every request and drafts got 400.
 */
export async function editScheduledBroadcast(
  ctx: { params: { id: string }; set: { status?: number | string } },
  body: ScheduledEditBody
) {
  const { params, set } = ctx;
  const authContext = getAuth(ctx);

  const existing = await findBroadcast(params.id, authContext.organizationId);

  if (!existing) {
    set.status = 404;
    throw new Error("Batch not found");
  }

  if (existing.status !== "scheduled") {
    set.status = 400;
    throw new Error(
      `Cannot edit batch in '${existing.status}' status. Only draft and scheduled batches can be edited.`
    );
  }

  // Inside this window the schedule may already have fired with the old
  // row, so an edit could land between chunks of one send.
  if (
    existing.scheduledFor &&
    existing.scheduledFor.getTime() - Date.now() < SCHEDULED_EDIT_CUTOFF_MS
  ) {
    set.status = 409;
    throw new Error(
      "This broadcast is about to start sending and can no longer be edited. Cancel it instead."
    );
  }

  const awsAccountId = body.awsAccountId ?? existing.awsAccountId;
  if (!awsAccountId) {
    set.status = 400;
    throw new Error("awsAccountId is required");
  }
  const account = await findAwsAccountForOrg(
    awsAccountId,
    authContext.organizationId
  );
  if (!account) {
    set.status = 403;
    throw new Error("AWS account does not belong to this organization");
  }

  const unresolved = await findUnresolvedReference(
    {
      segmentId: body.segmentId ?? undefined,
      topicId: body.topicId ?? undefined,
      templateId: body.templateId ?? undefined,
    },
    authContext.organizationId
  );
  if (unresolved) {
    set.status = 404;
    return { error: unresolved };
  }

  // An edit keeps the broadcast scheduled. Sending now is a different,
  // irreversible action, so a time that has arrived is rejected rather
  // than turned into an immediate send.
  let scheduledFor = existing.scheduledFor;
  if (body.scheduledFor !== undefined) {
    const schedule = resolveSchedule(body.scheduledFor);
    if (!schedule.ok) {
      set.status = 400;
      throw new Error(schedule.error);
    }
    if (!(schedule.isScheduled && schedule.scheduledFor)) {
      set.status = 400;
      throw new Error(
        "scheduledFor must be in the future. To send now, cancel this broadcast and send a copy."
      );
    }
    scheduledFor = schedule.scheduledFor;
  }
  if (!scheduledFor) {
    set.status = 400;
    throw new Error("scheduledFor is required");
  }

  const audienceType = body.audienceType ?? existing.audienceType;
  const entitlement = checkBroadcastEntitlements(authContext.planId, {
    audienceType: audienceType as "all" | "topic" | "segment" | undefined,
    scheduled: true,
  });
  if (!entitlement.ok) {
    set.status = 403;
    throw new Error(entitlement.message);
  }

  const channel = body.channel ?? existing.channel;

  // The EventBridge payload carries the send time, account and channel;
  // everything else is read from the row when the schedule fires. Only
  // touch the schedule when one of those three moves, so an edit to the
  // from address cannot lose a schedule that was working.
  // A previous move that failed to re-create the schedule left the row
  // without one; any edit, even at the same time, has to create it.
  const scheduleChanged =
    scheduledFor.getTime() !== existing.scheduledFor?.getTime() ||
    awsAccountId !== existing.awsAccountId ||
    channel !== existing.channel ||
    existing.errorMessage === SCHEDULE_RECREATE_FAILED_MESSAGE;

  // Delete before the update: the schedule name is fixed per batch, so the
  // new one cannot be created while the old exists, and the old one must
  // not fire against the edited row at the old time.
  if (scheduleChanged) {
    await deleteBroadcastSchedule(existing.id);
  }

  // `null` clears a field; an omitted field keeps the stored value.
  const keep = <T>(value: T | null | undefined, current: T | null) =>
    value === undefined ? current : value;

  const batch = await updateScheduledBroadcast(
    params.id,
    authContext.organizationId,
    {
      awsAccountId,
      channel,
      name: keep(body.name, existing.name),
      audienceType,
      topicId: keep(body.topicId, existing.topicId),
      segmentId: keep(body.segmentId, existing.segmentId),
      subject: keep(body.subject, existing.subject),
      previewText: keep(body.previewText, existing.previewText),
      from: keep(body.from, existing.from),
      fromName: keep(body.fromName, existing.fromName),
      replyTo: keep(body.replyTo, existing.replyTo),
      emailTemplateId: keep(body.templateId, existing.emailTemplateId),
      htmlContent: keep(body.htmlContent, existing.htmlContent),
      variableMappings: keep(body.variableMappings, existing.variableMappings),
      body: keep(body.body, existing.body),
      senderId: keep(body.senderId, existing.senderId),
      scheduledFor,
      ...(body.totalRecipients === undefined
        ? {}
        : { totalRecipients: body.totalRecipients }),
    }
  );

  if (!batch) {
    // The worker flipped it to processing (or it was cancelled) between
    // the read above and this write.
    set.status = 409;
    throw new Error(
      "This broadcast has already started sending or was cancelled, so it was not changed."
    );
  }

  let scheduleWarning: string | undefined;
  if (scheduleChanged) {
    try {
      const schedulingResult = await createBroadcastSchedule({
        batchId: batch.id,
        organizationId: authContext.organizationId,
        awsAccountId,
        scheduledFor,
        channel: channel as "email" | "sms",
      });
      if (!schedulingResult.created) {
        scheduleWarning = SCHEDULER_UNCONFIGURED_WARNING;
        await markBroadcastScheduleUnconfigured(
          batch.id,
          authContext.organizationId
        );
      } else if (existing.errorMessage === SCHEDULE_RECREATE_FAILED_MESSAGE) {
        // The schedule exists again; stop telling the detail page it won't send.
        await updateScheduledBroadcast(batch.id, authContext.organizationId, {
          errorMessage: null,
        });
      }
    } catch (error) {
      // The old schedule is gone. Say so on the row instead of leaving a
      // broadcast that reads "scheduled" and never fires.
      await markBroadcastNotScheduled(
        batch.id,
        authContext.organizationId,
        SCHEDULE_RECREATE_FAILED_MESSAGE
      );
      throw error;
    }
  }

  return {
    id: batch.id,
    status: batch.status,
    scheduledFor: scheduledFor.toISOString(),
    ...(scheduleWarning ? { warning: scheduleWarning } : {}),
  };
}

export const batchRoutes = createAuthenticatedRoutes("/v1/batch")
  .use(rateLimitMiddleware)
  .use(planGateMiddleware("batch"))
  .post(
    "/",
    async (ctx) => {
      const { body, set } = ctx;
      const authContext = getAuth(ctx);

      const gate = await requirePermission(ctx, "broadcasts", ["send"]);
      if (!gate.ok) {
        return gate.body;
      }

      // Validate awsAccountId belongs to the authenticated organization
      const account = await findAwsAccountForOrg(
        body.awsAccountId,
        authContext.organizationId
      );

      if (!account) {
        set.status = 403;
        return {
          id: "",
          status: "error",
          channel: body.channel ?? "email",
          totalRecipients: 0,
          createdAt: new Date().toISOString(),
          error: "AWS account does not belong to this organization",
        };
      }

      // Reject foreign or unknown ids before anything is counted or written.
      const unresolved = await findUnresolvedReference(
        body,
        authContext.organizationId
      );
      if (unresolved) {
        set.status = 404;
        return { error: unresolved };
      }

      // Use pre-counted recipients if provided, otherwise count here
      const recipientCount =
        body.totalRecipients ??
        (await countBroadcastRecipients(
          authContext.organizationId,
          body.channel ?? "email",
          {
            audienceType: body.audienceType,
            topicId: body.topicId,
            segmentId: body.segmentId,
          }
        ));

      const schedule = resolveSchedule(body.scheduledFor);
      if (!schedule.ok) {
        set.status = 400;
        throw new Error(schedule.error);
      }
      const { scheduledFor, isScheduled } = schedule;

      // The route gate only proves the plan can broadcast at all. Topic and
      // segment audiences and scheduled sends are separate entitlements.
      const entitlement = checkBroadcastEntitlements(authContext.planId, {
        audienceType: body.audienceType,
        scheduled: isScheduled,
      });
      if (!entitlement.ok) {
        set.status = 403;
        throw new Error(entitlement.message);
      }

      const batch = await createBroadcast({
        organizationId: authContext.organizationId,
        awsAccountId: body.awsAccountId,
        channel: body.channel ?? "email",
        name: body.name ?? `Batch ${new Date().toISOString()}`,
        status: isScheduled ? "scheduled" : "queued",
        audienceType: body.audienceType ?? "all",
        topicId: body.topicId,
        segmentId: body.segmentId,
        subject: body.subject,
        previewText: body.previewText,
        from: body.from,
        fromName: body.fromName,
        replyTo: body.replyTo,
        emailTemplateId: body.templateId,
        htmlContent: body.htmlContent,
        variableMappings: body.variableMappings,
        body: body.body,
        senderId: body.senderId,
        scheduledFor,
        totalRecipients: recipientCount,
        createdBy: authContext.userId,
      });

      let scheduleWarning: string | undefined;
      if (isScheduled && scheduledFor) {
        const schedulingResult = await createBroadcastSchedule({
          batchId: batch.id,
          organizationId: authContext.organizationId,
          awsAccountId: body.awsAccountId,
          scheduledFor,
          channel: (body.channel ?? "email") as "email" | "sms",
        });
        if (!schedulingResult.created) {
          scheduleWarning = SCHEDULER_UNCONFIGURED_WARNING;
          // Persist it so the broadcast detail page says the same thing later,
          // not just the toast at creation time.
          await markBroadcastScheduleUnconfigured(
            batch.id,
            authContext.organizationId
          );
        }
      } else {
        await enqueueJob({
          batchId: batch.id,
          organizationId: authContext.organizationId,
          awsAccountId: body.awsAccountId,
          channel: batch.channel,
          chunkIndex: 0,
        });
      }

      return {
        id: batch.id,
        status: batch.status,
        channel: batch.channel,
        totalRecipients: recipientCount,
        createdAt: batch.createdAt.toISOString(),
        ...(scheduleWarning ? { warning: scheduleWarning } : {}),
      };
    },
    {
      body: createBatchSchema,
      response: {
        200: batchResponseSchema,
        403: errorResponseSchema,
        404: notFoundResponseSchema,
      },
      detail: {
        tags: ["batch"],
        summary: "Create batch send",
        description:
          "Creates a new batch send job and queues it for processing",
      },
    }
  )
  .get(
    "/",
    async (ctx) => {
      const gate = await requirePermission(ctx, "broadcasts", ["read"]);
      if (!gate.ok) {
        return gate.body;
      }
      const { query } = ctx;
      const authContext = getAuth(ctx);

      const { batches, total } = await listBroadcasts(
        authContext.organizationId,
        {
          page: query.page,
          pageSize: query.pageSize,
          status: query.status,
          channel: query.channel,
          search: query.search,
        }
      );

      // `skipped` is derived from per-recipient rows (no batch_send counter);
      // `sent` and `failed` stay on the counters. countBroadcastSkipped enters
      // through message_send_batch_idx and filters each batch's rows on status.
      const skippedByBatch = await countBroadcastSkipped(
        batches.map((b) => b.id),
        authContext.organizationId
      );

      return {
        data: batches.map((batch) => ({
          id: batch.id,
          name: batch.name,
          status: batch.status,
          channel: batch.channel,
          subject: batch.subject,
          totalRecipients: batch.totalRecipients,
          processedRecipients: batch.processedRecipients,
          sent: batch.sent,
          delivered: batch.delivered,
          opened: batch.opened,
          clicked: batch.clicked,
          bounced: batch.bounced,
          complained: batch.complained,
          suppressed: batch.suppressed,
          failed: batch.failed,
          skipped: skippedByBatch.get(batch.id) ?? 0,
          scheduledFor: batch.scheduledFor?.toISOString() ?? null,
          startedAt: batch.startedAt?.toISOString() ?? null,
          completedAt: batch.completedAt?.toISOString() ?? null,
          createdAt: batch.createdAt.toISOString(),
          template: batch.emailTemplate
            ? { id: batch.emailTemplate.id, name: batch.emailTemplate.name }
            : null,
          awsAccount: batch.awsAccount
            ? {
                id: batch.awsAccount.id,
                name: batch.awsAccount.name,
                region: batch.awsAccount.region,
              }
            : null,
        })),
        page: query.page ?? 1,
        pageSize: query.pageSize ?? 20,
        total,
      };
    },
    {
      query: t.Object({
        page: t.Optional(t.Number({ default: 1, minimum: 1 })),
        pageSize: t.Optional(
          t.Number({ default: 20, minimum: 1, maximum: 100 })
        ),
        status: t.Optional(
          t.Union([
            t.Literal("draft"),
            t.Literal("scheduled"),
            t.Literal("queued"),
            t.Literal("processing"),
            t.Literal("completed"),
            t.Literal("failed"),
            t.Literal("cancelled"),
          ])
        ),
        channel: t.Optional(t.Union([t.Literal("email"), t.Literal("sms")])),
        search: t.Optional(t.String({ maxLength: 200 })),
      }),
      response: {
        403: errorResponseSchema,
        200: t.Object({
          data: t.Array(
            t.Object({
              id: t.String(),
              name: t.Union([t.String(), t.Null()]),
              status: t.String(),
              channel: t.String(),
              subject: t.Union([t.String(), t.Null()]),
              totalRecipients: t.Number(),
              processedRecipients: t.Number(),
              sent: t.Number(),
              delivered: t.Number(),
              opened: t.Number(),
              clicked: t.Number(),
              bounced: t.Number(),
              complained: t.Number(),
              suppressed: t.Number(),
              failed: t.Number(),
              skipped: skippedCountSchema,
              scheduledFor: t.Union([t.String(), t.Null()]),
              startedAt: t.Union([t.String(), t.Null()]),
              completedAt: t.Union([t.String(), t.Null()]),
              createdAt: t.String(),
              template: t.Union([
                t.Object({ id: t.String(), name: t.String() }),
                t.Null(),
              ]),
              awsAccount: t.Union([
                t.Object({
                  id: t.String(),
                  name: t.String(),
                  region: t.String(),
                }),
                t.Null(),
              ]),
            })
          ),
          page: t.Number(),
          pageSize: t.Number(),
          total: t.Number(),
        }),
      },
      detail: {
        tags: ["batch"],
        summary: "List batch sends",
        description:
          "Lists batch sends for the organization, paginated and optionally filtered by status, channel, or search.",
      },
    }
  )
  .get(
    "/:id",
    async (ctx) => {
      const gate = await requirePermission(ctx, "broadcasts", ["read"]);
      if (!gate.ok) {
        return gate.body;
      }
      const { params, set } = ctx;
      const authContext = getAuth(ctx);

      const batch = await findBroadcast(params.id, authContext.organizationId);

      if (!batch) {
        set.status = 404;
        throw new Error("Batch not found");
      }

      const skipped =
        (
          await countBroadcastSkipped([params.id], authContext.organizationId)
        ).get(params.id) ?? 0;

      return {
        id: batch.id,
        status: batch.status,
        channel: batch.channel,
        name: batch.name,
        totalRecipients: batch.totalRecipients,
        processedRecipients: batch.processedRecipients,
        sent: batch.sent,
        delivered: batch.delivered,
        failed: batch.failed,
        skipped,
        opened: batch.opened,
        clicked: batch.clicked,
        bounced: batch.bounced,
        complained: batch.complained,
        suppressed: batch.suppressed,
        startedAt: batch.startedAt?.toISOString() ?? null,
        completedAt: batch.completedAt?.toISOString() ?? null,
        createdAt: batch.createdAt.toISOString(),
      };
    },
    {
      params: t.Object({
        id: t.String({ description: "Batch ID", maxLength: 36 }),
      }),
      response: {
        403: errorResponseSchema,
        200: t.Object({
          id: t.String(),
          status: t.String(),
          channel: t.String(),
          name: t.Union([t.String(), t.Null()]),
          totalRecipients: t.Number(),
          processedRecipients: t.Number(),
          sent: t.Number(),
          delivered: t.Number(),
          failed: t.Number(),
          skipped: skippedCountSchema,
          opened: t.Number(),
          clicked: t.Number(),
          bounced: t.Number(),
          complained: t.Number(),
          suppressed: t.Number(),
          startedAt: t.Union([t.String(), t.Null()]),
          completedAt: t.Union([t.String(), t.Null()]),
          createdAt: t.String(),
        }),
      },
      detail: {
        tags: ["batch"],
        summary: "Get batch status",
        description:
          "Returns the current status of a batch send job. Counts are maintained incrementally during the send and reflect SES events received so far.",
      },
    }
  )
  .get(
    "/:id/recipients",
    async (ctx) => {
      const gate = await requirePermission(ctx, "broadcasts", ["read"]);
      if (!gate.ok) {
        return gate.body;
      }
      const { params, query, set } = ctx;
      const authContext = getAuth(ctx);

      const batch = await findBroadcast(params.id, authContext.organizationId);

      if (!batch) {
        set.status = 404;
        throw new Error("Batch not found");
      }

      const { rows, total } = await listBroadcastRecipients(
        params.id,
        authContext.organizationId,
        {
          status: query.status,
          limit: query.limit,
          offset: query.offset,
        }
      );

      return {
        data: rows.map((row) => ({
          id: row.id,
          recipient: row.recipient,
          status: row.status,
          error: row.error,
          bounceType: row.bounceType,
          bounceSubType: row.bounceSubType,
          sentAt: row.sentAt?.toISOString() ?? null,
          createdAt: row.createdAt.toISOString(),
        })),
        limit: query.limit ?? 50,
        offset: query.offset ?? 0,
        total,
      };
    },
    {
      params: t.Object({
        id: t.String({ description: "Batch ID", maxLength: 36 }),
      }),
      query: t.Object({
        status: t.Optional(
          t.Union([
            t.Literal("pending"),
            t.Literal("queued"),
            t.Literal("sent"),
            t.Literal("delivered"),
            t.Literal("opened"),
            t.Literal("clicked"),
            t.Literal("bounced"),
            t.Literal("complained"),
            t.Literal("suppressed"),
            t.Literal("failed"),
            t.Literal("opted_out"),
            t.Literal("skipped"),
          ])
        ),
        limit: t.Optional(t.Number({ default: 50, minimum: 1, maximum: 1000 })),
        offset: t.Optional(t.Number({ default: 0, minimum: 0 })),
      }),
      response: {
        403: errorResponseSchema,
        200: t.Object({
          data: t.Array(
            t.Object({
              id: t.String(),
              recipient: t.String(),
              status: t.String(),
              error: t.Union([t.String(), t.Null()]),
              bounceType: t.Union([t.String(), t.Null()]),
              bounceSubType: t.Union([t.String(), t.Null()]),
              sentAt: t.Union([t.String(), t.Null()]),
              createdAt: t.String(),
            })
          ),
          limit: t.Number(),
          offset: t.Number(),
          total: t.Number(),
        }),
      },
      detail: {
        tags: ["batch"],
        summary: "List batch recipients",
        description:
          "Returns per-recipient outcomes for a batch send. `limit` is capped at 1000 rows per page — this route returns JSON through Lambda, which has a response-size ceiling that a larger page could exceed.",
      },
    }
  )
  .get(
    "/:id/clicks",
    async (ctx) => {
      const gate = await requirePermission(ctx, "broadcasts", ["read"]);
      if (!gate.ok) {
        return gate.body;
      }
      const { params, set } = ctx;
      const authContext = getAuth(ctx);

      const batch = await findBroadcast(params.id, authContext.organizationId);

      if (!batch) {
        set.status = 404;
        throw new Error("Batch not found");
      }

      const breakdown = await getBroadcastClickBreakdown(
        params.id,
        authContext.organizationId
      );

      return {
        data: breakdown.clicksByUrl,
        unsubscribeCount: breakdown.unsubscribeCount,
        totalDistinctUrls: breakdown.totalDistinctUrls,
        truncated: breakdown.totalDistinctUrls > breakdown.clicksByUrl.length,
      };
    },
    {
      params: t.Object({
        id: t.String({ description: "Batch ID", maxLength: 36 }),
      }),
      response: {
        403: errorResponseSchema,
        200: t.Object({
          data: t.Array(
            t.Object({
              url: t.String(),
              count: t.Number(),
            })
          ),
          unsubscribeCount: t.Number(),
          totalDistinctUrls: t.Number(),
          truncated: t.Boolean(),
        }),
      },
      detail: {
        tags: ["batch"],
        summary: "Clicked links",
        description:
          "Returns the top clicked links for a batch send, ordered by click count and capped at 50 URLs — `truncated` is true when more distinct URLs exist than are returned. Per-recipient unsubscribe and preference-centre links are aggregated into `unsubscribeCount` and excluded from `data`.",
      },
    }
  )
  .post(
    "/:id/send",
    async (ctx) => {
      const { body, params, set } = ctx;
      const authContext = getAuth(ctx);

      const gate = await requirePermission(ctx, "broadcasts", ["send"]);
      if (!gate.ok) {
        return gate.body;
      }

      // Load the batch scoped by (id, orgId) — without status filter so we can
      // distinguish 404 (no row in org) from 400 (row exists but not draft).
      const existing = await findBroadcast(
        params.id,
        authContext.organizationId
      );

      if (!existing) {
        set.status = 404;
        throw new Error("Batch not found");
      }

      if (existing.status !== "draft") {
        set.status = 400;
        throw new Error(
          `Cannot promote batch in '${existing.status}' status. Only drafts can be promoted.`
        );
      }

      // Validate awsAccountId belongs to the authenticated org
      const account = await findAwsAccountForOrg(
        body.awsAccountId,
        authContext.organizationId
      );

      if (!account) {
        set.status = 403;
        throw new Error("AWS account does not belong to this organization");
      }

      const unresolved = await findUnresolvedReference(
        body,
        authContext.organizationId
      );
      if (unresolved) {
        set.status = 404;
        return { error: unresolved };
      }

      const schedule = resolveSchedule(body.scheduledFor);
      if (!schedule.ok) {
        set.status = 400;
        throw new Error(schedule.error);
      }
      const { scheduledFor, isScheduled } = schedule;

      // Same entitlements as create, on the audience the draft will be sent to.
      const entitlement = checkBroadcastEntitlements(authContext.planId, {
        audienceType: (body.audienceType ?? existing.audienceType) as
          | "all"
          | "topic"
          | "segment"
          | undefined,
        scheduled: isScheduled,
      });
      if (!entitlement.ok) {
        set.status = 403;
        throw new Error(entitlement.message);
      }

      const channel = body.channel ?? existing.channel ?? "email";

      // Promote in-place: update the draft row, status-gated for concurrency.
      const batch = await promoteBroadcast(
        params.id,
        authContext.organizationId,
        {
          awsAccountId: body.awsAccountId,
          channel,
          name: body.name ?? existing.name,
          status: isScheduled ? "scheduled" : "queued",
          audienceType: body.audienceType ?? existing.audienceType,
          topicId: body.topicId ?? existing.topicId,
          segmentId: body.segmentId ?? existing.segmentId,
          subject: body.subject ?? existing.subject,
          previewText: body.previewText ?? existing.previewText,
          from: body.from ?? existing.from,
          fromName: body.fromName ?? existing.fromName,
          replyTo: body.replyTo ?? existing.replyTo,
          emailTemplateId: body.templateId ?? existing.emailTemplateId,
          htmlContent: body.htmlContent ?? existing.htmlContent,
          variableMappings: body.variableMappings ?? existing.variableMappings,
          body: body.body ?? existing.body,
          senderId: body.senderId ?? existing.senderId,
          scheduledFor: scheduledFor ?? null,
          totalRecipients: body.totalRecipients,
          createdBy: authContext.userId,
        }
      );

      if (!batch) {
        // Concurrent promote (or row disappeared) — fail loudly, no side effects.
        set.status = 409;
        throw new Error("Expected to promote exactly 1 draft row, updated 0");
      }

      let scheduleWarning: string | undefined;
      if (isScheduled && scheduledFor) {
        const schedulingResult = await createBroadcastSchedule({
          batchId: batch.id,
          organizationId: authContext.organizationId,
          awsAccountId: body.awsAccountId,
          scheduledFor,
          channel: channel as "email" | "sms",
        });
        if (!schedulingResult.created) {
          scheduleWarning = SCHEDULER_UNCONFIGURED_WARNING;
          await markBroadcastScheduleUnconfigured(
            batch.id,
            authContext.organizationId
          );
        }
      } else {
        await enqueueJob({
          batchId: batch.id,
          organizationId: authContext.organizationId,
          awsAccountId: body.awsAccountId,
          channel: batch.channel,
          chunkIndex: 0,
        });
      }

      set.status = 201;
      return {
        id: batch.id,
        status: batch.status,
        ...(scheduleWarning ? { warning: scheduleWarning } : {}),
      };
    },
    {
      params: t.Object({
        id: t.String({
          description: "Draft batch ID to promote",
          maxLength: 36,
        }),
      }),
      body: t.Object({
        channel: t.Optional(t.Union([t.Literal("email"), t.Literal("sms")])),
        name: t.Optional(t.String({ maxLength: 255 })),
        audienceType: t.Optional(
          t.Union([t.Literal("all"), t.Literal("topic"), t.Literal("segment")])
        ),
        topicId: t.Optional(t.String({ maxLength: 36 })),
        segmentId: t.Optional(t.String({ maxLength: 36 })),
        subject: t.Optional(t.String({ maxLength: 998 })),
        previewText: t.Optional(t.String({ maxLength: 500 })),
        from: t.Optional(t.String({ maxLength: 255 })),
        fromName: t.Optional(t.String({ maxLength: 100 })),
        replyTo: t.Optional(t.String({ maxLength: 255 })),
        templateId: t.Optional(t.String({ maxLength: 36 })),
        htmlContent: t.Optional(t.String()),
        variableMappings: t.Optional(
          t.Array(
            t.Object({
              variableName: t.String(),
              source: t.Union([
                t.Object({
                  type: t.Literal("static"),
                  value: t.String(),
                }),
                t.Object({
                  type: t.Literal("contact"),
                  field: t.String(),
                }),
              ]),
            })
          )
        ),
        body: t.Optional(t.String({ maxLength: 1600 })),
        senderId: t.Optional(t.String({ maxLength: 20 })),
        scheduledFor: t.Optional(t.String({ format: "date-time" })),
        awsAccountId: t.String({ maxLength: 36 }),
        totalRecipients: t.Number(),
      }),
      response: {
        201: t.Object({
          id: t.String(),
          status: t.String(),
          warning: t.Optional(t.String()),
        }),
        403: errorResponseSchema,
        404: notFoundResponseSchema,
      },
      detail: {
        tags: ["batch"],
        summary: "Promote draft batch send",
        description:
          "Promotes an existing draft batch_send to an active send (queued or scheduled).",
      },
    }
  )
  .delete(
    "/:id",
    async (ctx) => {
      const { params, set } = ctx;
      const authContext = getAuth(ctx);

      const gate = await requirePermission(ctx, "broadcasts", ["write"]);
      if (!gate.ok) {
        return gate.body;
      }

      // Find the batch (scoped by organization)
      const batch = await findBroadcast(params.id, authContext.organizationId);

      if (!batch) {
        set.status = 404;
        throw new Error("Batch not found");
      }

      // Can only cancel scheduled, queued, or processing batches
      if (!["scheduled", "queued", "processing"].includes(batch.status)) {
        set.status = 400;
        throw new Error(
          `Cannot cancel batch in '${batch.status}' status. Only scheduled, queued, or processing batches can be cancelled.`
        );
      }

      // If scheduled, delete the EventBridge schedule
      if (batch.status === "scheduled") {
        await deleteBroadcastSchedule(batch.id);
      }

      await cancelBroadcast(batch.id, authContext.organizationId);

      return { success: true, id: batch.id, status: "cancelled" };
    },
    {
      params: t.Object({
        id: t.String({ description: "Batch ID to cancel", maxLength: 36 }),
      }),
      response: {
        200: t.Object({
          success: t.Boolean(),
          id: t.String(),
          status: t.String(),
        }),
        403: errorResponseSchema,
      },
      detail: {
        tags: ["batch"],
        summary: "Cancel batch send",
        description:
          "Cancels a scheduled or queued batch send. If scheduled, also deletes the EventBridge schedule.",
      },
    }
  )
  .post(
    "/:id/resume",
    async (ctx) => {
      const { params, body, set } = ctx;
      const authContext = getAuth(ctx);

      const gate = await requirePermission(ctx, "broadcasts", ["send"]);
      if (!gate.ok) {
        return gate.body;
      }

      // Kill switch — turn off without a redeploy if resume starts misbehaving.
      if (process.env.BROADCAST_RESUME_ENABLED === "false") {
        set.status = 503;
        return { error: "Broadcast resume is temporarily disabled" };
      }

      const [batch] = await db
        .select()
        .from(batchSend)
        .where(
          and(
            eq(batchSend.id, params.id),
            eq(batchSend.organizationId, authContext.organizationId)
          )
        )
        .limit(1);

      if (!batch) {
        set.status = 404;
        return { error: "Batch not found" };
      }

      if (!(batch.status === "processing" || batch.status === "failed")) {
        set.status = 409;
        return {
          error: `Cannot resume batch in '${batch.status}' status. Only 'processing' or 'failed' batches can be resumed.`,
        };
      }

      // SMS resume is out of scope — worker would immediately stamp the
      // batch as failed again via the unsupported-channel path.
      if (batch.channel !== "email") {
        set.status = 409;
        return {
          error: `Resume is only supported for email batches. Channel: ${batch.channel}`,
        };
      }

      // AWS account disconnected after the batch was scheduled — operator
      // must reconnect before we can resume.
      if (!batch.awsAccountId) {
        set.status = 409;
        return {
          error:
            "AWS account is not attached to this batch; reconnect it before resuming.",
        };
      }

      // Resume point: caller override wins, else use the durable heartbeat.
      // Off-by-one safety: lastChunkIndex == null means NO chunk completed,
      // so resume at 0 with cursor undefined (NOT 1 with null cursor).
      const override = body?.fromChunkIndex;
      const nextIndex =
        override == null
          ? batch.lastChunkIndex == null
            ? 0
            : batch.lastChunkIndex + 1
          : override;
      const cursor =
        override != null ? undefined : (batch.lastCursor ?? undefined);

      // Append audit trail on batchSend.errorDetails — Axiom logs age out
      // after 30d but the DB audit sticks around.
      const existingDetails =
        (batch.errorDetails as Record<string, unknown> | null) ?? {};
      const existingResumes = Array.isArray(existingDetails.resumes)
        ? (existingDetails.resumes as Record<string, unknown>[])
        : [];
      const resumedBy = authContext.userId ?? authContext.apiKeyId ?? "unknown";
      const nextDetails = {
        ...existingDetails,
        resumes: [
          ...existingResumes,
          {
            resumedAt: new Date().toISOString(),
            resumedBy,
            fromChunkIndex: nextIndex,
          },
        ],
      };

      await db
        .update(batchSend)
        .set({
          status: "processing",
          lastChunkAt: new Date(),
          errorDetails: nextDetails,
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(batchSend.id, batch.id),
            eq(batchSend.organizationId, authContext.organizationId)
          )
        );

      await enqueueJob({
        batchId: batch.id,
        organizationId: authContext.organizationId,
        awsAccountId: batch.awsAccountId,
        channel: batch.channel,
        chunkIndex: nextIndex,
        cursor,
      });

      return { resumed: true, fromChunkIndex: nextIndex };
    },
    {
      params: t.Object({
        id: t.String({ description: "Batch ID to resume", maxLength: 36 }),
      }),
      body: t.Optional(
        t.Object({
          fromChunkIndex: t.Optional(
            t.Number({
              description:
                "Operator override — restart from this chunkIndex with a fresh cursor. Omit to use the durable heartbeat.",
              minimum: 0,
            })
          ),
        })
      ),
      response: {
        403: errorResponseSchema,
      },
      detail: {
        tags: ["batch"],
        summary: "Resume batch send",
        description:
          "Resumes a 'processing' or 'failed' email batch from the last successfully completed chunk. Writes a resume entry to errorDetails and enqueues the next chunk.",
      },
    }
  );
