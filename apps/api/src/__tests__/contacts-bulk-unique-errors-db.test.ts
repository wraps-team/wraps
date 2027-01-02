/**
 * importContactsForOrg: the message for a unique-index error on the insert
 * (real DB)
 */

import { ownScope } from "@wraps/db";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  cleanupBaseOrg,
  seedBaseOrg,
} from "../(ee)/__tests__/fixtures/real-db";
import { importContactsForOrg } from "../services/contacts-bulk";

const insertState = vi.hoisted(() => ({ error: null as unknown }));

vi.mock("@wraps/db", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@wraps/db")>();
  return {
    ...actual,
    insertContacts: vi.fn(
      async (...args: Parameters<typeof actual.insertContacts>) => {
        if (insertState.error) {
          throw insertState.error;
        }
        return actual.insertContacts(...args);
      }
    ),
  };
});

vi.mock("@wraps/auth/notify", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@wraps/auth/notify")>();
  return { ...actual, notifyUser: vi.fn(async () => undefined) };
});

const PREFIX = `bulk-unique-${crypto.randomUUID().slice(0, 8)}`;
let ids: Awaited<ReturnType<typeof seedBaseOrg>>["ids"];

beforeAll(async () => {
  ({ ids } = await seedBaseOrg(PREFIX));
});

afterAll(async () => {
  insertState.error = null;
  await cleanupBaseOrg(PREFIX);
});

const EMAIL_MESSAGE =
  "Two rows in this file share an email address. Remove the repeat and import again.";
const PHONE_MESSAGE =
  "Two rows in this file share a phone number. Remove the repeat and import again.";
const GENERIC_MESSAGE =
  "This file repeats a contact that has to be unique. Remove the repeat and import again.";

const CASES: [string, string][] = [
  ["contact_unique_org_email_idx", EMAIL_MESSAGE],
  ["contact_unique_own_email_idx", EMAIL_MESSAGE],
  ["contact_unique_tenant_email_idx", EMAIL_MESSAGE],
  ["contact_unique_org_phone_idx", PHONE_MESSAGE],
  ["contact_unique_own_phone_idx", PHONE_MESSAGE],
  ["contact_unique_tenant_phone_idx", PHONE_MESSAGE],
  ["contact_unique_own_external_id_idx", GENERIC_MESSAGE],
  ["some_other_unique_idx", GENERIC_MESSAGE],
];

const SHAPES: [string, (pg: object) => unknown][] = [
  ["directly", (pg) => pg],
  [
    "as the cause of another error",
    (pg) => new Error("insert failed", { cause: pg }),
  ],
];

describe("importContactsForOrg: unique index errors", () => {
  describe.each(SHAPES)("raised %s", (_label, shape) => {
    it.each(CASES)(
      "%s gives the matching message",
      async (constraint, message) => {
        insertState.error = shape({ code: "23505", constraint });
        try {
          const result = await importContactsForOrg({
            scope: ownScope(ids.org),
            tenant: null,
            userId: ids.user,
            contacts: [{ email: `${PREFIX}-${constraint}@example.com` }],
            duplicateStrategy: "skip",
            planId: null,
            ipAddress: null,
            userAgent: null,
          });
          expect(result).toEqual({ ok: false, status: 409, error: message });
        } finally {
          insertState.error = null;
        }
      }
    );
  });
});
