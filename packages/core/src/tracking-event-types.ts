import type { SESEventType } from "./types.js";

/**
 * The open and click tracking choice, as saved in `tracking`. A field that is
 * `undefined` is no choice: older metadata without the fields keeps what it has.
 */
export type TrackingChoice = {
  enabled?: boolean;
  opens?: boolean;
  clicks?: boolean;
};

const isOff = (value: boolean | undefined) => value === false;

/**
 * Drop OPEN and CLICK from a list of event types according to the tracking
 * choice, without any check on what is left. Use it for a picker's initial
 * values; use `eventTypesForTracking` for the list that reaches SES.
 */
export function dropUntrackedEventTypes(
  types: readonly SESEventType[],
  tracking?: TrackingChoice
): SESEventType[] {
  const dropOpen = isOff(tracking?.enabled) || isOff(tracking?.opens);
  const dropClick = isOff(tracking?.enabled) || isOff(tracking?.clicks);
  return types.filter(
    (type) =>
      !((type === "OPEN" && dropOpen) || (type === "CLICK" && dropClick))
  );
}

/**
 * The event types to subscribe an SES event destination to, given the
 * person's open and click tracking choice.
 *
 * SES adds the open pixel and rewrites links only while the configuration set
 * is subscribed to OPEN and CLICK, so the choice is applied to the list that
 * reaches SES. `opens: false` removes OPEN, `clicks: false` removes CLICK and
 * `enabled: false` removes both. Only a value of exactly `false` counts.
 *
 * Pass the resolved list: decide what an empty list means ("all") before
 * calling, so a list that is empty only after the filter never turns into
 * "all". Throws when the filter removes every type of a non-empty list.
 * An empty input stays empty.
 */
export function eventTypesForTracking(
  types: readonly SESEventType[],
  tracking?: TrackingChoice
): SESEventType[] {
  const kept = dropUntrackedEventTypes(types, tracking);
  if (kept.length === 0 && types.length > 0) {
    throw new Error(
      "events.types has no SES event type left once tracking.opens and tracking.clicks (or tracking.enabled) are off. Add a type such as BOUNCE or COMPLAINT to events.types, or turn tracking.opens / tracking.clicks back on."
    );
  }
  return kept;
}
