import { describe, expect, it } from "vitest";
import { safeReturnTo } from "../step-up/return-to";

const base = "https://app.example.com/api/auth";

describe("safeReturnTo", () => {
  it.each([
    ["//evil.com"],
    ["/\\evil.com"],
    ["/%5Cevil.com"],
    ["/%5cevil.com"],
    ["https://evil.com"],
    ["https://app.example.com.evil.com/x"],
    ["evil"],
    ["javascript:alert(1)"],
    ["/ok\tx"],
    ["/%09/evil.com"],
    ["/%0A/evil.com"],
    ["/%E0%A4%A"],
    // Dot segments normalise to a protocol-relative path.
    ["/.//evil.com"],
    ["/a/..//evil.com"],
    ["/%2e//evil.com"],
    ["/%2e%2e//evil.com"],
    ["/./\\evil.com"],
    [""],
  ])("refuses %j", (raw) => {
    expect(safeReturnTo(raw, base)).toBeNull();
  });

  it.each([
    ["/ok?x=1", "/ok?x=1"],
    ["/settings/api-keys", "/settings/api-keys"],
    ["/a#fragment", "/a"],
    ["/%2F%2Fevil.com", "/%2F%2Fevil.com"],
  ])("keeps %j as %j", (raw, stored) => {
    expect(safeReturnTo(raw, base)).toBe(stored);
  });
});
