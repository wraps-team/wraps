import { describe, expect, it } from "vitest";
import {
  isSenderSupplied,
  SENDER_SUPPLIED_VARIABLES,
  toSesVariableName,
} from "../index";

describe("isSenderSupplied", () => {
  it("accepts the batch sender's own keys", () => {
    for (const name of SENDER_SUPPLIED_VARIABLES) {
      expect(isSenderSupplied(name)).toBe(true);
    }
    expect(isSenderSupplied("contactPropertiesPlan")).toBe(true);
  });

  it("matches dotted names through their SES name", () => {
    expect(isSenderSupplied(toSesVariableName("contact.firstName"))).toBe(true);
    expect(isSenderSupplied(toSesVariableName("organization.name"))).toBe(true);
    expect(isSenderSupplied(toSesVariableName("contact.properties.plan"))).toBe(
      true
    );
    expect(isSenderSupplied("contact.firstName")).toBe(false);
  });

  it("leaves the short contact columns to the template's caller", () => {
    for (const name of ["firstName", "lastName", "company", "jobTitle"]) {
      expect(isSenderSupplied(name)).toBe(false);
    }
    expect(isSenderSupplied("orderId")).toBe(false);
  });
});
