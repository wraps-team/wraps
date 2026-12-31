/**
 * Which contact field a unique index name belongs to.
 */

import { describe, expect, it } from "vitest";
import {
  contactUniqueFieldForConstraint,
  contactUniqueViolationField,
} from "../repositories/contacts";

const CASES = [
  ["contact_unique_org_email_idx", "email"],
  ["contact_unique_own_email_idx", "email"],
  ["contact_unique_tenant_email_idx", "email"],
  ["contact_unique_org_phone_idx", "phone"],
  ["contact_unique_own_phone_idx", "phone"],
  ["contact_unique_tenant_phone_idx", "phone"],
  ["contact_unique_org_external_id_idx", "externalId"],
  ["contact_unique_own_external_id_idx", "externalId"],
  ["contact_unique_tenant_external_id_idx", "externalId"],
] as const;

describe("contactUniqueFieldForConstraint", () => {
  it.each(CASES)("%s guards %s", (name, field) => {
    expect(contactUniqueFieldForConstraint(name)).toBe(field);
  });

  it.each(CASES)("%s is read from a wrapped 23505 as %s", (name, field) => {
    const error = new Error("insert failed", {
      cause: { code: "23505", constraint: name },
    });
    expect(contactUniqueViolationField(error)).toBe(field);
  });

  it("gives no field for a name it does not know", () => {
    expect(contactUniqueFieldForConstraint("topic_unique_org_slug_idx")).toBe(
      null
    );
    expect(contactUniqueFieldForConstraint("")).toBe(null);
    expect(contactUniqueFieldForConstraint(undefined)).toBe(null);
  });
});
