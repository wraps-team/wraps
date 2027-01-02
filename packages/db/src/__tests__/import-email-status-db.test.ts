/**
 * An import can block somebody and can never make anybody mailable again.
 *
 * The rule lives in SQL, against the stored row, so it is tested against the
 * database: every status a contact can hold (and none) against every status a
 * row can carry. The expected table is written out by hand. Deriving it from
 * `isEmailSendable` would make the test agree with whatever that says.
 */

import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  existingContactEmailStatusUpdate,
  newContactEmailFields,
  parseImportEmailStatus,
} from "../import-email-status";
import { db } from "../index";
import { updateContactFields } from "../repositories/contacts";
import { contact, organization } from "../schema";
import type { EmailStatus } from "../schema/contacts";

const suffix = crypto.randomUUID().slice(0, 8);
const orgId = `import-status-org-${suffix}`;
const scope = { organizationId: orgId, tenantId: null };

const NOW = new Date("2031-05-06T07:08:09.000Z");
const OLD = new Date("2020-01-02T03:04:05.000Z");

type Current = EmailStatus | null;
type Row = EmailStatus;

const CURRENT: Current[] = [
  null,
  "active",
  "soft_bounced",
  "unsubscribed",
  "bounced",
  "complained",
  "suppressed",
];
const ROWS: Row[] = [
  "active",
  "unsubscribed",
  "bounced",
  "soft_bounced",
  "complained",
  "suppressed",
];

// The stored status after the import, by stored status (down) and row status
// (across). "same" means nothing changed.
const EXPECTED: Record<string, Record<Row, Row | "same">> = {
  null: {
    active: "same",
    unsubscribed: "unsubscribed",
    bounced: "bounced",
    soft_bounced: "same",
    complained: "complained",
    suppressed: "suppressed",
  },
  active: {
    active: "same",
    unsubscribed: "unsubscribed",
    bounced: "bounced",
    soft_bounced: "same",
    complained: "complained",
    suppressed: "suppressed",
  },
  soft_bounced: {
    active: "same",
    unsubscribed: "unsubscribed",
    bounced: "bounced",
    soft_bounced: "same",
    complained: "complained",
    suppressed: "suppressed",
  },
  unsubscribed: {
    active: "same",
    unsubscribed: "same",
    bounced: "same",
    soft_bounced: "same",
    complained: "same",
    suppressed: "same",
  },
  bounced: {
    active: "same",
    unsubscribed: "same",
    bounced: "same",
    soft_bounced: "same",
    complained: "same",
    suppressed: "same",
  },
  complained: {
    active: "same",
    unsubscribed: "same",
    bounced: "same",
    soft_bounced: "same",
    complained: "same",
    suppressed: "same",
  },
  // Taking an address off the SES list makes it active again, so an opt-out in
  // a file is written over it. Nothing else is.
  suppressed: {
    active: "same",
    unsubscribed: "unsubscribed",
    bounced: "same",
    soft_bounced: "same",
    complained: "complained",
    suppressed: "same",
  },
};

const STAMP_OF: Partial<Record<Row, keyof typeof contact.$inferSelect>> = {
  unsubscribed: "emailUnsubscribedAt",
  bounced: "emailBouncedAt",
  complained: "emailComplainedAt",
  suppressed: "emailSuppressedAt",
};

const ALL_STAMPS = [
  "emailUnsubscribedAt",
  "emailBouncedAt",
  "emailComplainedAt",
  "emailSuppressedAt",
  "emailVerifiedAt",
  "emailLastSoftBouncedAt",
] as const;

describe("the import's email status on an existing contact", () => {
  beforeAll(async () => {
    await db
      .insert(organization)
      .values({
        id: orgId,
        name: "Import status org",
        slug: `import-status-${suffix}`,
        createdAt: new Date(),
      })
      .onConflictDoNothing();
  });

  afterAll(async () => {
    await db.delete(contact).where(eq(contact.organizationId, orgId));
    await db.delete(organization).where(eq(organization.id, orgId));
  });

  for (const current of CURRENT) {
    for (const rowStatus of ROWS) {
      const expected = EXPECTED[String(current)]?.[rowStatus] ?? "missing";
      it(`stored ${current ?? "null"}, row ${rowStatus}: ${expected === "same" ? "unchanged" : `becomes ${expected}`}`, async () => {
        const id = crypto.randomUUID();
        await db.insert(contact).values({
          id,
          organizationId: orgId,
          email: `${id}@example.com`,
          emailHash: `hash-${id}`,
          emailStatus: current,
          emailVerifiedAt: OLD,
          emailUnsubscribedAt: OLD,
          emailBouncedAt: OLD,
          emailComplainedAt: OLD,
          emailSuppressedAt: OLD,
          emailLastSoftBouncedAt: OLD,
          emailSoftBounceCount: 2,
        });

        const update = existingContactEmailStatusUpdate(rowStatus, NOW);
        if (update) {
          await updateContactFields(id, scope, update);
        }

        const [after] = await db
          .select()
          .from(contact)
          .where(eq(contact.id, id));
        expect(after?.emailStatus).toBe(
          expected === "same" ? current : expected
        );

        // Nothing but the one timestamp that goes with the new status moves,
        // and the soft-bounce counter and verification never do.
        const written =
          expected === "same" || expected === "missing"
            ? null
            : STAMP_OF[expected];
        for (const column of ALL_STAMPS) {
          expect(after?.[column], column).toEqual(
            column === written ? NOW : OLD
          );
        }
        expect(after?.emailSoftBounceCount).toBe(2);
      });
    }
  }

  it("binds the time as a timestamp, not in the host's zone", async () => {
    const id = crypto.randomUUID();
    await db.insert(contact).values({
      id,
      organizationId: orgId,
      email: `${id}@example.com`,
      emailHash: `hash-${id}`,
      emailStatus: "active",
    });
    const update = existingContactEmailStatusUpdate("unsubscribed", NOW);
    await updateContactFields(id, scope, update ?? {});
    const [after] = await db.select().from(contact).where(eq(contact.id, id));
    expect(after?.emailUnsubscribedAt?.toISOString()).toBe(NOW.toISOString());
  });
});

describe("the import's email status on a new contact", () => {
  const fields = (status: EmailStatus | null, hasEmail = true) =>
    newContactEmailFields({ hasEmail, status, now: NOW });

  it("is active and verified without a status", () => {
    expect(fields(null)).toEqual({
      emailStatus: "active",
      emailVerifiedAt: NOW,
    });
  });

  it("writes the row's status with its own timestamp, and is not verified", () => {
    expect(fields("unsubscribed")).toEqual({
      emailStatus: "unsubscribed",
      emailVerifiedAt: null,
      emailUnsubscribedAt: NOW,
    });
    expect(fields("bounced")).toEqual({
      emailStatus: "bounced",
      emailVerifiedAt: null,
      emailBouncedAt: NOW,
    });
    expect(fields("complained")).toEqual({
      emailStatus: "complained",
      emailVerifiedAt: null,
      emailComplainedAt: NOW,
    });
    expect(fields("suppressed")).toEqual({
      emailStatus: "suppressed",
      emailVerifiedAt: null,
      emailSuppressedAt: NOW,
    });
  });

  it("leaves soft_bounced with no timestamp, as Wraps did not see that bounce", () => {
    expect(fields("soft_bounced")).toEqual({
      emailStatus: "soft_bounced",
      emailVerifiedAt: null,
    });
  });

  it("has no email status without an email", () => {
    expect(fields("unsubscribed", false)).toEqual({
      emailStatus: null,
      emailVerifiedAt: null,
    });
  });
});

describe("reading a row's status", () => {
  it("trims and lower-cases", () => {
    expect(parseImportEmailStatus("  Unsubscribed ")).toEqual({
      ok: true,
      status: "unsubscribed",
    });
  });

  it("takes null, undefined and blank as no status", () => {
    for (const blank of [null, undefined, "", "   "]) {
      expect(parseImportEmailStatus(blank)).toEqual({ ok: true, status: null });
    }
  });

  it("refuses a value that is not a status", () => {
    for (const bad of ["subscribed", "unsub", "active,unsubscribed"]) {
      expect(parseImportEmailStatus(bad)).toEqual({ ok: false });
    }
  });
});
