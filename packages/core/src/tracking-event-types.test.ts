import { describe, expect, it } from "vitest";
import { ALL_EVENT_TYPES } from "./constants.js";
import { eventTypesForTracking } from "./tracking-event-types.js";

const without = (...drop: string[]) =>
  ALL_EVENT_TYPES.filter((type) => !drop.includes(type));

describe("eventTypesForTracking", () => {
  it("changes nothing when there is no tracking choice", () => {
    expect(eventTypesForTracking([...ALL_EVENT_TYPES], undefined)).toEqual(
      ALL_EVENT_TYPES
    );
    expect(eventTypesForTracking([...ALL_EVENT_TYPES], {})).toEqual(
      ALL_EVENT_TYPES
    );
  });

  it("changes nothing when opens and clicks are on", () => {
    expect(
      eventTypesForTracking([...ALL_EVENT_TYPES], {
        enabled: true,
        opens: true,
        clicks: true,
      })
    ).toEqual(ALL_EVENT_TYPES);
  });

  it("removes OPEN only when opens is false", () => {
    expect(
      eventTypesForTracking([...ALL_EVENT_TYPES], { opens: false })
    ).toEqual(without("OPEN"));
  });

  it("removes CLICK only when clicks is false", () => {
    expect(
      eventTypesForTracking([...ALL_EVENT_TYPES], { clicks: false })
    ).toEqual(without("CLICK"));
  });

  it("removes both when enabled is false, whatever opens and clicks say", () => {
    expect(
      eventTypesForTracking([...ALL_EVENT_TYPES], {
        enabled: false,
        opens: true,
        clicks: true,
      })
    ).toEqual(without("OPEN", "CLICK"));
  });

  it("treats undefined fields as no choice", () => {
    expect(
      eventTypesForTracking([...ALL_EVENT_TYPES], {
        enabled: undefined,
        opens: undefined,
        clicks: undefined,
      })
    ).toEqual(ALL_EVENT_TYPES);
  });

  it("keeps the order of the list it is given", () => {
    expect(
      eventTypesForTracking(["CLICK", "BOUNCE", "OPEN", "SEND"], {
        opens: false,
      })
    ).toEqual(["CLICK", "BOUNCE", "SEND"]);
  });

  it("never removes BOUNCE or COMPLAINT", () => {
    const result = eventTypesForTracking([...ALL_EVENT_TYPES], {
      enabled: false,
      opens: false,
      clicks: false,
    });
    expect(result).toContain("BOUNCE");
    expect(result).toContain("COMPLAINT");
  });

  it("does not mutate its input", () => {
    const input = [...ALL_EVENT_TYPES];
    eventTypesForTracking(input, { opens: false, clicks: false });
    expect(input).toEqual(ALL_EVENT_TYPES);
  });

  it("does not turn an emptied list into the full set", () => {
    expect(() =>
      eventTypesForTracking(["OPEN", "CLICK"], { opens: false, clicks: false })
    ).toThrow(/tracking\.opens.*tracking\.clicks|events\.types/s);
  });

  it("names both settings when nothing is left", () => {
    expect(() => eventTypesForTracking(["OPEN"], { opens: false })).toThrow(
      /events\.types/
    );
    expect(() => eventTypesForTracking(["OPEN"], { opens: false })).toThrow(
      /tracking\.opens/
    );
  });

  it("leaves an already empty list alone", () => {
    expect(eventTypesForTracking([], { opens: false })).toEqual([]);
  });
});
