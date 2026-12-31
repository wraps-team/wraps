import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { hashPhone } from "../repositories/contacts";

describe("hashPhone", () => {
  it("gives one hash to every spelling of the same number", () => {
    const spellings = [
      "+1 555 123 4567",
      "+15551234567",
      "1-555-123-4567",
      "(1) 555 123 4567",
    ];
    const hashes = new Set(spellings.map((s) => hashPhone(s)));
    expect(hashes.size).toBe(1);
    expect([...hashes][0]).toBe(
      createHash("sha256").update("15551234567").digest("hex")
    );
  });

  it("gives a different number a different hash", () => {
    expect(hashPhone("+15551234568")).not.toBe(hashPhone("+15551234567"));
  });

  it("returns null when no digit is left", () => {
    expect(hashPhone("n/a")).toBeNull();
    expect(hashPhone("")).toBeNull();
  });
});
