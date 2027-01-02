/**
 * Import Contacts: the message for a unique-index error on the insert (real DB)
 */

import { db, member, organization, subscription, user } from "@wraps/db";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { importContacts } from "../import-contacts";

const PREFIX = `import-unique-msg-${crypto.randomUUID().slice(0, 8)}`;

const testUser = {
  id: `${PREFIX}-user-1`,
  email: `${PREFIX}@example.com`,
  name: "Import Unique Message User",
  emailVerified: true,
  createdAt: new Date(),
  updatedAt: new Date(),
  image: null,
  twoFactorEnabled: false,
  stripeCustomerId: null,
};

const testOrg = {
  id: `${PREFIX}-org-1`,
  name: "Import Unique Message Org",
  slug: `${PREFIX}-org`,
  createdAt: new Date(),
  logo: null,
  metadata: null,
};

const testMember = {
  id: `${PREFIX}-member-1`,
  organizationId: testOrg.id,
  userId: testUser.id,
  role: "owner" as const,
  createdAt: new Date(),
};

const testSubscription = {
  id: `${PREFIX}-sub-1`,
  plan: "scale",
  referenceId: testOrg.id,
  status: "active",
  createdAt: new Date(),
  updatedAt: new Date(),
};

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

vi.mock("next/headers", () => ({
  headers: () => new Headers(),
}));

vi.mock("next/cache", () => ({
  revalidatePath: vi.fn(),
}));

vi.mock("@wraps/auth", () => ({
  auth: {
    api: {
      getSession: vi.fn(async () => ({
        user: { id: testUser.id, email: testUser.email, name: testUser.name },
      })),
    },
  },
}));

vi.mock("@/lib/activation-tracking", () => ({
  trackContactsImported: vi.fn(),
}));

beforeAll(async () => {
  await db
    .insert(user)
    .values(testUser)
    .onConflictDoUpdate({ target: user.id, set: { updatedAt: new Date() } });
  await db
    .insert(organization)
    .values(testOrg)
    .onConflictDoUpdate({
      target: organization.id,
      set: { name: testOrg.name },
    });
  await db
    .insert(member)
    .values(testMember)
    .onConflictDoUpdate({ target: member.id, set: { role: testMember.role } });
  await db.delete(subscription).where(eq(subscription.referenceId, testOrg.id));
  await db.insert(subscription).values(testSubscription);
});

afterAll(async () => {
  insertState.error = null;
  await db.delete(subscription).where(eq(subscription.referenceId, testOrg.id));
  await db.delete(member).where(eq(member.id, testMember.id));
  await db.delete(organization).where(eq(organization.id, testOrg.id));
  await db.delete(user).where(eq(user.id, testUser.id));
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

describe("importContacts: unique index errors", () => {
  describe.each(SHAPES)("raised %s", (_label, shape) => {
    it.each(CASES)(
      "%s gives the matching message",
      async (constraint, message) => {
        insertState.error = shape({ code: "23505", constraint });
        try {
          const result = await importContacts(testOrg.id, {
            contacts: [{ email: `${PREFIX}-${constraint}@example.com` }],
            duplicateStrategy: "skip",
          });
          expect(result).toEqual({ success: false, error: message });
        } finally {
          insertState.error = null;
        }
      }
    );
  });
});
