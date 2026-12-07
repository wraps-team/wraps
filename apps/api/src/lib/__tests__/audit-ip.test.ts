import { describe, expect, it } from "vitest";
import { auditIp } from "../audit-ip";

function request(headers: Record<string, string>): Request {
  return new Request("http://localhost/v1/anything", { headers });
}

describe("auditIp: audit rows record the client address from the trusted source", () => {
  it("prefers x-source-ip over every X-Forwarded-For entry", () => {
    expect(
      auditIp(
        request({
          "x-forwarded-for": "203.0.113.9, 198.51.100.1",
          "x-source-ip": "198.51.100.1",
        })
      )
    ).toBe("198.51.100.1");
  });

  it("uses x-source-ip even when it differs from X-Forwarded-For", () => {
    expect(
      auditIp(
        request({
          "x-forwarded-for": "203.0.113.9",
          "x-source-ip": "192.0.2.44",
        })
      )
    ).toBe("192.0.2.44");
  });

  it("without x-source-ip, uses the rightmost X-Forwarded-For entry", () => {
    expect(
      auditIp(request({ "x-forwarded-for": "203.0.113.9,  198.51.100.7 " }))
    ).toBe("198.51.100.7");
  });

  it("returns null when neither header is present", () => {
    expect(auditIp(request({}))).toBeNull();
  });

  it("returns null for an empty X-Forwarded-For", () => {
    expect(auditIp(request({ "x-forwarded-for": " " }))).toBeNull();
  });
});
