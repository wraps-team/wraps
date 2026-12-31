/**
 * Contact Topics Routes
 *
 * PUT /v1/contacts/:id/topics - Replace the contact's topic subscriptions
 * (topics left out become unsubscribed; no row is deleted)
 */

import {
  db,
  fetchTopicsForSubscription,
  findContactById,
  insertContactTopics,
  listContactTopics,
  lockContactEmailStatus,
  ownScope,
  resolveTopicSlugs,
  updateContactTopics,
} from "@wraps/db";
import { sendTopicConfirmationEmail } from "@wraps/email";
import { t } from "elysia";

import { log } from "../lib/logger";
import { requirePermission } from "../lib/require-permission";
import { createAuthenticatedRoutes, getAuth } from "../middleware/auth";
import {
  checkSegmentEntry,
  checkSegmentExit,
  emitTopicSubscribed,
  emitTopicUnsubscribed,
  getSegmentMembership,
} from "../services/workflow-events";

// Common response schemas
const errorResponse = t.Object({
  error: t.String({ description: "Error message" }),
});

export const contactsTopicsRoutes = createAuthenticatedRoutes("/v1/contacts")
  // Replace topic subscriptions
  .put(
    "/:id/topics",
    async (ctx) => {
      const gate = await requirePermission(ctx, "contacts", ["write"]);
      if (!gate.ok) {
        return gate.body;
      }
      const { params, body } = ctx;
      const authContext = getAuth(ctx);

      const scope = ownScope(authContext.organizationId);

      // Check contact exists
      const existing = await findContactById(params.id, scope);

      if (!existing) {
        ctx.set.status = 404;
        return { error: "Contact not found" };
      }

      // Membership before the write, so segment triggers fire on transitions
      // only. null = snapshot failed: skip segment triggers rather than guess.
      const previousSegmentIds = await getSegmentMembership({
        contactId: params.id,
        scope,
      }).catch((err) => {
        log.error("Failed to snapshot segment membership", err, {
          organizationId: authContext.organizationId,
        });
        return null;
      });

      // Resolve topic slugs to IDs if provided
      let topicIds = body.topicIds || [];
      if (body.topicSlugs && body.topicSlugs.length > 0) {
        const resolvedIds = await resolveTopicSlugs(body.topicSlugs, scope);
        topicIds = [...topicIds, ...resolvedIds];
      }
      // contact_topic is keyed by (contactId, topicId), and the narrowing below
      // is a filter rather than a set, so a topic named twice (repeated in
      // topicIds, or given once by id and once by slug) would reach the insert
      // as two identical rows and fail on the primary key.
      topicIds = [...new Set(topicIds)];

      // Topic info to check for double opt-in (org-scoped helper)
      const topicInfos =
        topicIds.length > 0
          ? await fetchTopicsForSubscription(topicIds, scope)
          : [];
      const topicMap = new Map(topicInfos.map((t) => [t.id, t]));
      const ownedTopicIds = topicIds.filter((id) => topicMap.has(id));
      const now = new Date();

      // A contact_topic row is never deleted here: a topic left out of the
      // list becomes `unsubscribed`, so a later import or bulk subscribe
      // finds the row and does not subscribe the person again. One
      // transaction: a failure changes nothing. The contact is locked first
      // and the rows are read under the lock, so two requests for the same
      // contact run one after the other and each decides from what the other
      // wrote. What it decided is what goes out after the commit.
      const decided = await db.transaction(async (tx) => {
        const pending: string[] = [];
        const subscribed: string[] = [];
        const unsubscribed: { topicId: string; topicName: string }[] = [];

        const locked = await lockContactEmailStatus(
          params.id,
          authContext.organizationId,
          tx
        );
        if (!locked) {
          throw new Error("Contact not found");
        }
        const rows = await listContactTopics(params.id, scope, {}, tx);
        const rowOf = new Map(rows.map((r) => [r.topicId, r]));

        const listed = new Set(topicIds);
        const leftOut = rows.filter(
          (r) => !listed.has(r.topicId) && r.status !== "unsubscribed"
        );
        await updateContactTopics(
          scope,
          {
            contactIds: [params.id],
            topicIds: leftOut.map((r) => r.topicId),
            status: { isNot: "unsubscribed" },
          },
          { status: "unsubscribed", unsubscribedAt: now },
          tx
        );
        for (const r of leftOut) {
          if (r.status === "subscribed") {
            unsubscribed.push({ topicId: r.topicId, topicName: r.topicName });
          }
        }

        // What a listed topic becomes, from its row. Null: it stays as it is.
        // A subscribed topic is never touched, also when it needs double
        // opt-in and was never confirmed. Anything else is subscribed because
        // the caller named it; a topic that needs double opt-in and was never
        // confirmed waits as pending.
        const decide = (
          topicId: string,
          row: { status: string; confirmedAt: Date | null } | undefined
        ) => {
          if (row?.status === "subscribed") {
            return null;
          }
          const confirmedAt = row?.confirmedAt ?? null;
          const needsConfirmation =
            Boolean(topicMap.get(topicId)?.doubleOptIn) && !confirmedAt;
          if (needsConfirmation) {
            pending.push(topicId);
            return {
              status: "pending",
              subscribedAt: null,
              confirmedAt: null,
              unsubscribedAt: null,
            };
          }
          subscribed.push(topicId);
          return {
            status: "subscribed",
            subscribedAt: now,
            confirmedAt: confirmedAt ?? now,
            unsubscribedAt: null,
          };
        };
        const rewrite = async (
          topicId: string,
          row: { status: string; confirmedAt: Date | null } | undefined
        ) => {
          const values = decide(topicId, row);
          // A pending topic listed again stays pending: no write.
          if (!values || values.status === row?.status) {
            return;
          }
          const changed = await updateContactTopics(
            scope,
            { contactIds: [params.id], topicIds: [topicId] },
            values,
            tx
          );
          if (changed.length === 0) {
            throw new Error("A contact or topic is outside the scope");
          }
        };

        // Sorted, so writes always take the rows in the same order.
        const wanted = [...ownedTopicIds].sort();
        for (const topicId of wanted.filter((id) => rowOf.has(id))) {
          await rewrite(topicId, rowOf.get(topicId));
        }

        // New links are inserted with `ignore`. A row that appeared without
        // the lock (an import, the preference page, a confirmation link) is
        // not an error: it is read and decided like any existing one.
        const fresh = wanted.filter((id) => !rowOf.has(id));
        const values = fresh.map((topicId) => ({
          topicId,
          values: decide(topicId, undefined),
        }));
        const written = new Set(
          (
            await insertContactTopics(
              scope,
              values.flatMap(({ topicId, values: v }) =>
                v
                  ? [
                      {
                        contactId: params.id,
                        topicId,
                        status: v.status,
                        subscribedAt: v.subscribedAt,
                        confirmedAt: v.confirmedAt,
                      },
                    ]
                  : []
              ),
              "ignore",
              tx
            )
          ).map((k) => k.topicId)
        );
        const missed = fresh.filter((id) => !written.has(id));
        if (missed.length > 0) {
          // Forget what was decided for them, then decide again from the row.
          for (const id of missed) {
            for (const list of [pending, subscribed]) {
              const at = list.indexOf(id);
              if (at !== -1) {
                list.splice(at, 1);
              }
            }
          }
          const appeared = new Map(
            (
              await listContactTopics(
                params.id,
                scope,
                { topicIds: missed },
                tx
              )
            ).map((r) => [r.topicId, r])
          );
          for (const id of missed) {
            const row = appeared.get(id);
            if (!row) {
              throw new Error("A contact or topic is outside the scope");
            }
            await rewrite(id, row);
          }
        }

        return { pending, subscribed, unsubscribed };
      });

      const pendingTopics = decided.pending;

      // Send confirmation emails for pending topics
      const contactEmail = existing.email;
      if (pendingTopics.length > 0 && contactEmail) {
        await Promise.all(
          pendingTopics.map(async (topicId) => {
            const topicInfo = topicMap.get(topicId);
            if (topicInfo) {
              try {
                await sendTopicConfirmationEmail({
                  contactId: params.id,
                  contactEmail,
                  topicId,
                  topicName: topicInfo.name,
                  topicDescription: topicInfo.description,
                  organizationId: authContext.organizationId,
                });
              } catch (err) {
                log.error("Failed to send confirmation email", err, {
                  topicId,
                  organizationId: authContext.organizationId,
                });
              }
            }
          })
        );
      }

      // topic_subscribed for listed topics that were not subscribed before
      // and are not pending now
      await Promise.all(
        decided.subscribed.map((topicId) =>
          emitTopicSubscribed({
            contactId: params.id,
            scope,
            topicId,
            topicName: topicMap.get(topicId)?.name,
          }).catch((err) => {
            log.error("Failed to emit topic_subscribed event", err, {
              organizationId: authContext.organizationId,
            });
          })
        )
      );

      // topic_unsubscribed for topics that were subscribed and are left out
      await Promise.all(
        decided.unsubscribed.map((t) =>
          emitTopicUnsubscribed({
            contactId: params.id,
            scope,
            topicId: t.topicId,
            topicName: t.topicName,
          }).catch((err) => {
            log.error("Failed to emit topic_unsubscribed event", err, {
              organizationId: authContext.organizationId,
            });
          })
        )
      );

      // Check segment triggers (topic changes may affect segment membership)
      if (previousSegmentIds) {
        await Promise.all([
          checkSegmentEntry({
            contactId: params.id,
            scope,
            previousSegmentIds,
          }).catch((err) => {
            log.error("Failed to check segment entry", err, {
              organizationId: authContext.organizationId,
            });
          }),
          checkSegmentExit({
            contactId: params.id,
            scope,
            previousSegmentIds,
          }).catch((err) => {
            log.error("Failed to check segment exit", err, {
              organizationId: authContext.organizationId,
            });
          }),
        ]);
      }

      // Get updated topics to return
      const updatedTopics = await listContactTopics(params.id, scope);

      return {
        topics: updatedTopics.map((t) => ({
          topicId: t.topicId,
          topicName: t.topicName,
          status: t.status,
          subscribedAt: t.subscribedAt?.toISOString() ?? null,
        })),
        pendingTopics: pendingTopics.length > 0 ? pendingTopics : undefined,
      };
    },
    {
      params: t.Object({
        id: t.String({ description: "Contact ID", maxLength: 36 }),
      }),
      body: t.Object({
        topicIds: t.Optional(
          t.Array(t.String({ maxLength: 36 }), {
            description: "Topic IDs to subscribe",
          })
        ),
        topicSlugs: t.Optional(
          t.Array(t.String({ maxLength: 100 }), {
            description: "Topic slugs to subscribe",
          })
        ),
      }),
      response: {
        200: t.Object({
          topics: t.Array(
            t.Object({
              topicId: t.String(),
              topicName: t.String(),
              status: t.String(),
              subscribedAt: t.Union([t.String(), t.Null()]),
            })
          ),
          pendingTopics: t.Optional(t.Array(t.String())),
        }),
        403: errorResponse,
        404: errorResponse,
      },
      detail: {
        tags: ["contacts"],
        summary: "Replace contact topics",
        description:
          "Replaces the topic subscriptions of a contact: the listed topics are subscribed and every other topic the contact has becomes unsubscribed (rows are kept, with their dates). A listed topic with double opt-in becomes pending, and a confirmation email is sent, until the contact confirms; a contact who is already subscribed or confirmed before is not asked again. Use PATCH to add topics without unsubscribing from others.",
      },
    }
  );
