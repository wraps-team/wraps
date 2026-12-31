/**
 * One phone number, one phone_hash, whichever path wrote it: an API import
 * with one spelling and POST/PATCH /v1/contacts with another must collide.
 *
 * Real rows in the test Postgres. Fixture ids use the `ph-hash` prefix.
 */

import { contact, db, hashContactValue, hashPhone } from "@wraps/db";
import { eq, inArray } from "drizzle-orm";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import {
  cleanupBaseOrg,
  seedBaseOrg,
} from "../(ee)/__tests__/fixtures/real-db";
import { contactsRoutes } from "../routes/contacts";
import { contactsBulkRoutes } from "../routes/contacts-bulk";
import { createErrorHarness } from "./error-handler-harness";

vi.mock("@wraps/auth/notify", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@wraps/auth/notify")>();
  return { ...actual, notifyUser: vi.fn(async () => undefined) };
});

const PREFIX = `ph-hash-${crypto.randomUUID().slice(0, 8)}`;
let ids: Awaited<ReturnType<typeof seedBaseOrg>>["ids"];

function app() {
  const { app: base } = createErrorHarness();
  return base
    .derive(() => ({
      auth: {
        apiKeyId: null,
        organizationId: ids.org,
        userId: ids.user,
        planId: "pro",
      },
    }))
    .use(contactsBulkRoutes)
    .use(contactsRoutes);
}

function send(method: string, path: string, body: unknown) {
  return app().handle(
    new Request(`http://localhost${path}`, {
      method,
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    })
  );
}

async function rows() {
  return db.select().from(contact).where(eq(contact.organizationId, ids.org));
}

async function clearRows() {
  await db.delete(contact).where(inArray(contact.organizationId, [ids.org]));
}

beforeAll(async () => {
  ids = (await seedBaseOrg(PREFIX)).ids;
});

beforeEach(clearRows);

afterAll(async () => {
  await clearRows();
  await cleanupBaseOrg(PREFIX);
});

async function importPhone(phone: string, tag: string) {
  const res = await send("POST", "/v1/contacts/import", {
    contacts: [{ email: `${tag}-${PREFIX}@example.com`, phone }],
    duplicateStrategy: "skip",
  });
  expect(res.status).toBe(200);
  expect((await res.json()).created).toBe(1);
}

describe("one phone hash for every path", () => {
  it("POST /v1/contacts answers 409 for another spelling of an imported number", async () => {
    await importPhone("+1 555 123 4567", "imp");

    const res = await send("POST", "/v1/contacts", {
      phone: "1-555-123-4567",
    });

    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({
      error: "Contact with this phone already exists",
    });
    expect(await rows()).toHaveLength(1);
  });

  it("PATCH to another contact's number in another spelling answers 409 and keeps one holder", async () => {
    await importPhone("+1 555 123 4567", "imp");
    const created = await send("POST", "/v1/contacts", {
      email: `other-${PREFIX}@example.com`,
    });
    expect(created.status).toBe(201);
    const { id } = await created.json();

    const res = await send("PATCH", `/v1/contacts/${id}`, {
      phone: "(1) 555 123 4567",
    });

    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({
      error: "Contact with this phone already exists",
    });
    const withHash = (await rows()).filter((r) => r.phoneHash);
    expect(withHash).toHaveLength(1);
  });

  it("stores the phone as given and hashes its digits", async () => {
    const res = await send("POST", "/v1/contacts", {
      phone: "+1 555 123 4567",
    });
    expect(res.status).toBe(201);
    const [row] = await rows();
    expect(row.phone).toBe("+1 555 123 4567");
    expect(row.phoneHash).toBe(hashPhone("15551234567"));
  });

  it("accepts a phone without digits more than once and stores no hash", async () => {
    for (const tag of ["a", "b"]) {
      const res = await send("POST", "/v1/contacts", {
        email: `${tag}-${PREFIX}@example.com`,
        phone: "n/a",
      });
      expect(res.status).toBe(201);
    }
    const imported = await send("POST", "/v1/contacts/import", {
      contacts: [
        { email: `c-${PREFIX}@example.com`, phone: "n/a" },
        { email: `d-${PREFIX}@example.com`, phone: "n/a" },
      ],
      duplicateStrategy: "skip",
    });
    expect(imported.status).toBe(200);
    expect((await imported.json()).created).toBe(2);

    const all = await rows();
    expect(all).toHaveLength(4);
    expect(all.every((r) => r.phoneHash === null)).toBe(true);
  });
});

// A contact the API wrote before the digits hash existed: its hash is of the
// number as written.
describe("a contact whose phone hash was made from the number as written", () => {
  const PHONE = "+15551234567";

  async function legacyContact() {
    const id = crypto.randomUUID();
    await db.insert(contact).values({
      id,
      organizationId: ids.org,
      email: `legacy-${PREFIX}@example.com`,
      emailHash: hashContactValue(`legacy-${PREFIX}@example.com`),
      phone: PHONE,
      phoneHash: hashContactValue(PHONE),
    });
    return id;
  }

  it("POST of the same spelling answers 409 and adds nothing", async () => {
    await legacyContact();

    const res = await send("POST", "/v1/contacts", { phone: PHONE });

    expect(res.status).toBe(409);
    expect(await rows()).toHaveLength(1);
  });

  it("PATCH of another contact to that number answers 409 and changes nothing", async () => {
    await legacyContact();
    const created = await send("POST", "/v1/contacts", {
      email: `other-${PREFIX}@example.com`,
    });
    const { id } = await created.json();

    const res = await send("PATCH", `/v1/contacts/${id}`, { phone: PHONE });

    expect(res.status).toBe(409);
    const [other] = (await rows()).filter((r) => r.id === id);
    expect(other.phone).toBeNull();
    expect(other.phoneHash).toBeNull();
  });

  it("PATCH of the contact itself with its own number works and stores the digits hash", async () => {
    const id = await legacyContact();

    const res = await send("PATCH", `/v1/contacts/${id}`, { phone: PHONE });

    expect(res.status).toBe(200);
    const [self] = await rows();
    expect(self.phone).toBe(PHONE);
    expect(self.phoneHash).toBe(hashPhone(PHONE));
  });
});
