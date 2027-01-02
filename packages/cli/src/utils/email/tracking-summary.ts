import type { TrackingChoice } from "@wraps/core";

/**
 * What the saved tracking choice really has on: opens, clicks, both, or
 * nothing (`undefined`). SES tracks an open or a click only while the event
 * destination is subscribed to it, so `enabled` alone does not say.
 */
export function trackingSummary(tracking?: TrackingChoice): string | undefined {
  if (!tracking?.enabled) {
    return;
  }
  const opens = tracking.opens !== false;
  const clicks = tracking.clicks !== false;
  if (opens && clicks) {
    return "Open & Click Tracking";
  }
  if (opens) {
    return "Open Tracking";
  }
  if (clicks) {
    return "Click Tracking";
  }
  return;
}
