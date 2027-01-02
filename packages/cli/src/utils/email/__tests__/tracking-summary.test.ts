import { describe, expect, it } from "vitest";
import { trackingSummary } from "../tracking-summary.js";

describe("trackingSummary", () => {
  it.each([
    [{ enabled: true, opens: true, clicks: true }, "Open & Click Tracking"],
    [{ enabled: true }, "Open & Click Tracking"],
    [{ enabled: true, opens: true, clicks: false }, "Open Tracking"],
    [{ enabled: true, opens: false, clicks: true }, "Click Tracking"],
    [{ enabled: true, opens: false, clicks: false }, undefined],
    [{ enabled: false }, undefined],
    [{ enabled: false, opens: true, clicks: true }, undefined],
    [undefined, undefined],
  ])("%j -> %s", (tracking, label) => {
    expect(trackingSummary(tracking)).toBe(label);
  });
});
