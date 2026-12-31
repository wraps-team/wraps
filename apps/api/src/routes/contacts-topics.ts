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

      // Existing subscriptions: the status before the write decides which
      // events go out, and a confirmed topic stays confirmed.
      const existingSubscriptions = await listContactTopics(params.id, scope);

      const previousStatus = new Map(
        existingSubscriptions.map((s) => [s.topicId, s.status])
      );
      const confirmedTopics = new Map(
        existingSubscriptions
          .filter((s) => s.confirmedAt !== null)
          .map((s) => [s.topicId, s.confirmedAt])
      );
      // Track actively subscribed topics for unsubscribe events
      const activelySubscribedTopics = existingSubscriptions.filter(
        (s) => s.status === "subscribed"
      );

      const pendingTopics: string[] = [];
      // Topic info to check for double opt-in (org-scoped helper)
      const topicInfos =
        topicIds.length > 0
          ? await fetchTopicsForSubscription(topicIds, scope)
          : [];
      const topicMap = new Map(topicInfos.map((t) => [t.id, t]));
      const ownedTopicIds = topicIds.filter((id) => topicMap.has(id));
      const now = new Date();

      type Link = {
        topicId: string;
        status: "pending" | "subscribed";
        subscribedAt: Date | null;
        confirmedAt: Date | null;
      };
      const links: Link[] = ownedTopicIds.map((topicId) => {
        const requiresConfirmation = topicMap.get(topicId)?.doubleOptIn;
        const previouslyConfirmed = confirmedTopics.has(topicId);

        // Skip confirmation if previously confirmed (re-subscription)
        const needsConfirmation = requiresConfirmation && !previouslyConfirmed;

        if (needsConfirmation) {
          pendingTopics.push(topicId);
        }

        return {
          topicId,
          status: needsConfirmation ? "pending" : "subscribed",
          subscribedAt: needsConfirmation ? null : now,
          confirmedAt: needsConfirmation
            ? null
            : (confirmedTopics.get(topicId) ?? now),
        };
      });

      // A contact_topic row is never deleted here: a topic left out of the
      // list becomes `unsubscribed`, so a later import or bulk subscribe
      // finds the row and does not subscribe the person again. All in one
      // transaction: a failure changes nothing.
      await db.transaction(async (tx) => {
        const listed = new Set(topicIds);
        const leftOut = existingSubscriptions
          .filter((s) => !listed.has(s.topicId) && s.status !== "unsubscribed")
          .map((s) => s.topicId);
        await updateContactTopics(
          scope,
          {
            contactIds: [params.id],
            topicIds: leftOut,
            status: { isNot: "unsubscribed" },
          },
          { status: "unsubscribed", unsubscribedAt: now },
          tx
        );

        const valuesOf = (link: Link) => ({
          status: link.status,
          subscribedAt: link.subscribedAt,
          confirmedAt: link.confirmedAt,
          unsubscribedAt: null,
        });
        const rewrite = async (link: Link) => {
          const changed = await updateContactTopics(
            scope,
            { contactIds: [params.id], topicIds: [link.topicId] },
            valuesOf(link),
            tx
          );
          if (changed.length === 0) {
            throw new Error("A contact or topic is outside the scope");
          }
        };

        // A listed topic that has a row keeps it: only a changed status is
        // written, so an already subscribed one keeps its subscribedAt.
        for (const link of links) {
          const before = previousStatus.get(link.topicId);
          if (before !== undefined && before !== link.status) {
            await rewrite(link);
          }
        }

        // New links are inserted with `ignore`: a row that appeared since the
        // read is not an error, it is rewritten like any existing one.
        const fresh = links.filter((l) => !previousStatus.has(l.topicId));
        const written = new Set(
          (
            await insertContactTopics(
              scope,
              fresh.map((l) => ({
                contactId: params.id,
                topicId: l.topicId,
                status: l.status,
                subscribedAt: l.subscribedAt,
                confirmedAt: l.confirmedAt,
              })),
              "ignore",
              tx
            )
          ).map((k) => k.topicId)
        );
        for (const link of fresh) {
          if (!written.has(link.topicId)) {
            await rewrite(link);
          }
        }
      });

      // Send confirmation emails for newly pending topics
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

      // Emit topic_subscribed for listed topics that were not subscribed
      // before and are not pending now
      const newlySubscribedTopics = links
        .filter(
          (l) =>
            l.status === "subscribed" &&
            previousStatus.get(l.topicId) !== "subscribed"
        )
        .map((l) => l.topicId);

      await Promise.all(
        newlySubscribedTopics.map((topicId) =>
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

      // Emit topic_unsubscribed events for removed topics (were actively subscribed, not in new list)
      const removedTopics = activelySubscribedTopics.filter(
        (t) => !topicIds.includes(t.topicId)
      );

      if (removedTopics.length > 0) {
        await Promise.all(
          removedTopics.map((t) =>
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
      }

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
          "Replaces the topic subscriptions of a contact: the listed topics are subscribed and every other topic the contact has becomes unsubscribed (rows are kept, with their dates). Use PATCH to add topics without unsubscribing from others.",
      },
    }
  );
