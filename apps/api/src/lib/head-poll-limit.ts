/**
 * The limiter for `GET /v1/templates/:id/ops/head`, which sits outside
 * `rateLimitMiddleware`: an open editor polls it every 2 s, so a dashboard
 * session would spend most of the free plan's 50 requests a minute on it.
 *
 * - An API key counts against the plan's minute counter, as the middleware
 *   does.
 * - A session has its own counter per (organization, user), across every
 *   template: four editor tabs at the 2 s cadence.
 *
 * Skipped on self-host, and fails open on a DynamoDB error, like the
 * middleware.
 */
import { isSelfHosted } from "../(ee)/lib/license";
import type { AuthContext } from "../middleware/auth";
import {
  formatMinuteKey,
  incrementCounter,
  planMinuteLimit,
} from "../middleware/rate-limit";
import { log } from "./logger";
import {
  type RateLimitWindow,
  setRateLimitExceededHeaders,
  setRateLimitHeaders,
} from "./rate-limit-headers";

/** Session head polls per minute per (organization, user). */
export const HEAD_SESSION_PER_MINUTE = 120;

const MINUTE_SECONDS = 60;

type HeaderSet = Parameters<typeof setRateLimitHeaders>[0];

/** True when the call was refused: the 429 headers are already set. */
export async function overHeadPollLimit(
  auth: Pick<AuthContext, "organizationId" | "userId" | "apiKeyId" | "planId">,
  set: HeaderSet
): Promise<boolean> {
  if (isSelfHosted()) {
    return false;
  }
  const now = new Date();
  const minuteKey = formatMinuteKey(now);
  const byKey = auth.apiKeyId !== null;
  const limit = byKey ? planMinuteLimit(auth.planId) : HEAD_SESSION_PER_MINUTE;
  const window = (remaining: number): RateLimitWindow => ({
    name: "minute",
    limit,
    remaining,
    windowSeconds: MINUTE_SECONDS,
    resetSeconds: MINUTE_SECONDS - now.getUTCSeconds(),
  });
  try {
    const count = await incrementCounter(
      auth.organizationId,
      byKey ? `minute:${minuteKey}` : `head:${auth.userId}:${minuteKey}`,
      MINUTE_SECONDS
    );
    if (count > limit) {
      setRateLimitExceededHeaders(set, window(0));
      return true;
    }
    setRateLimitHeaders(set, [window(limit - count)]);
  } catch (error) {
    log.error("Head poll limiter failing open", error, {
      organizationId: auth.organizationId,
    });
  }
  return false;
}
