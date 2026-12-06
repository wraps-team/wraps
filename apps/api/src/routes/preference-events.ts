/**
 * Preference Events Routes
 *
 * Called by the public preference center (apps/web), authenticated only by
 * the unsubscribe JWT token.
 *
 * POST /v1/preference-events                 - Retired: answers 200, emits nothing
 * POST /v1/preference-events/unsubscribe-all - "Unsubscribe from all": the
 *                                               API does the write and emits
 * POST /v1/preference-events/update          - Topic save: the API does the
 *                                               writes and emits for the rows
 *                                               it changed
 */

import { Elysia, t } from "elysia";
import { log } from "../lib/logger";
import { verifyUnsubscribeToken } from "../lib/unsubscribe-token";
import { updateTopicSubscriptions } from "../services/preference-subscriptions";
import { unsubscribeContactGlobally } from "../services/unsubscribe";

/** The preference center sends every public topic of an org on each save. */
const MAX_TOPICS_PER_UPDATE = 500;

export const preferenceEventsRoutes = new Elysia({
  prefix: "/v1/preference-events",
})
  /**
   * POST /v1/preference-events
   *
   * Retired. The preference center's topic events now come from
   * /update, for the rows the API itself changed, so a request here carries
   * nothing to emit. It answers 200 for any body and does nothing, so a
   * deployment still calling it keeps working; each call is logged with a
   * counter field so the last caller can be seen going quiet.
   */
  .post(
    "/",
    () => {
      log.warn("Retired preference-events route called; nothing emitted", {
        metric: "preference_events_retired_route_calls",
      });
      return { success: true, subscribed: 0, unsubscribed: 0 };
    },
    {
      body: t.Unknown(),
      response: {
        200: t.Object({
          success: t.Boolean(),
          subscribed: t.Number(),
          unsubscribed: t.Number(),
        }),
      },
      detail: {
        hide: true,
        deprecated: true,
        tags: ["unsubscribe"],
        summary: "Retired: emits nothing",
      },
    }
  )
  /**
   * POST /v1/preference-events/unsubscribe-all
   *
   * The preference center's "unsubscribe from all". The token is the only
   * credential; its `tid` is ignored, since the person chose "all". A contact
   * not in the token's org writes nothing and still answers 200, so only a
   * failure makes the web fall back to its own write. No rate limit: the
   * caller is the web server, whose outbound IPs every org shares (same as
   * /unsubscribe/:token).
   */
  .post(
    "/unsubscribe-all",
    async ({ body, set }) => {
      const payload = await verifyUnsubscribeToken(body.token);
      if (!payload) {
        set.status = 401;
        return { error: "Invalid or expired token" };
      }

      const result = await unsubscribeContactGlobally(payload.oid, payload.cid);
      if (!result.found) {
        log.info("Preference center unsubscribe-all: contact not in org", {
          contactId: payload.cid,
          organizationId: payload.oid,
        });
      }

      return { success: true };
    },
    {
      body: t.Object({
        token: t.String({ maxLength: 2000 }),
      }),
      response: {
        200: t.Object({
          success: t.Boolean(),
        }),
        401: t.Object({
          error: t.String(),
        }),
      },
      detail: {
        hide: true,
        tags: ["unsubscribe"],
        summary: "Unsubscribe from all emails from the preference center",
      },
    }
  )
  /**
   * POST /v1/preference-events/update
   *
   * The preference center's topic save. The token is the only credential and
   * decides the contact and the org; the body names topics to subscribe
   * (true) or unsubscribe (false). Same trust model as unsubscribe-all: the
   * caller is the web server, so there is no rate limit here.
   */
  .post(
    "/update",
    async ({ body, set }) => {
      const payload = await verifyUnsubscribeToken(body.token);
      if (!payload) {
        set.status = 401;
        return { error: "Invalid or expired token" };
      }

      const result = await updateTopicSubscriptions({
        organizationId: payload.oid,
        contactId: payload.cid,
        subscriptions: body.subscriptions,
      });
      if (!result.found) {
        set.status = 404;
        return { error: "Contact not found" };
      }

      return {
        success: true as const,
        pendingTopics: result.pendingTopics,
        subscribed: result.subscribed,
        unsubscribed: result.unsubscribed,
      };
    },
    {
      body: t.Object({
        token: t.String({ maxLength: 2000 }),
        subscriptions: t.Record(t.String({ maxLength: 200 }), t.Boolean(), {
          maxProperties: MAX_TOPICS_PER_UPDATE,
        }),
      }),
      response: {
        200: t.Object({
          success: t.Boolean(),
          pendingTopics: t.Array(t.String()),
          subscribed: t.Number(),
          unsubscribed: t.Number(),
        }),
        401: t.Object({
          error: t.String(),
        }),
        404: t.Object({
          error: t.String(),
        }),
      },
      detail: {
        hide: true,
        tags: ["unsubscribe"],
        summary: "Update topic subscriptions from the preference center",
      },
    }
  );
