/**
 * The per-org compile budget: each compile is a renderer invoke, so it is
 * counted on top of the plan's request limit. Shared by POST
 * /v1/templates/compile and the ops routes that compile (commit, keep).
 */
import { isSelfHosted } from "../(ee)/lib/license";
import { formatMinuteKey, incrementCounter } from "../middleware/rate-limit";
import { log } from "./logger";

/** Per org, on top of the plan's request limit: each call is a renderer invoke. */
export const COMPILE_PER_MINUTE = 60;

/** True when the org is over its compile budget this minute. Fails open, like the plan limiter. */
export async function overCompileBudget(
  organizationId: string
): Promise<boolean> {
  if (isSelfHosted()) {
    return false;
  }
  try {
    const count = await incrementCounter(
      organizationId,
      `compile:${formatMinuteKey(new Date())}`,
      60
    );
    return count > COMPILE_PER_MINUTE;
  } catch (error) {
    log.error("Compile rate limiter failing open", error, { organizationId });
    return false;
  }
}
