/**
 * The three functions that write `contact_topic`, against a real database: which
 * pairs of contact and topic they accept, and what they do to every column.
 */
import { asc, eq, inArray } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { db } from "../index";
import {
  type ContactTopicConflict,
  type ContactTopicInsert,
  countSubscribedContacts,
  deleteContactTopics,
  insertContactTopics,
  updateContactTopics,
} from "../repositories/contact-topics";
import { isContactTopicConflict } from "../repositories/contacts";
import { contact, contactTopic, organization, tenant, topic } from "../schema";
import type { TenantScope } from "../tenant-scope";

const suffix = crypto.randomUUID().slice(0, 8);
const org1 = `contact-topics-write-1-${suffix}`;
const org2 = `contact-topics-write-2-${suffix}`;
const tenantA = crypto.randomUUID();
const tenantB = crypto.randomUUID();

const owner = (organizationId: string, tenantId: string | null) => ({
  scope: { organizationId, tenantId } satisfies TenantScope,
  contactId: crypto.randomUUID(),
  topicId: crypto.randomUUID(),
});
const own = owner(org1, null);
const a = owner(org1, tenantA);
const b = owner(org1, tenantB);
const other = owner(org2, null);
const OWNERS = [own, a, b, other];

// More rows of the own scope, for the tests on the columns.
const secondContactId = crypto.randomUUID();
const secondTopicId = crypto.randomUUID();
const thirdTopicId = crypto.randomUUID();

const CONTACT_IDS = [...OWNERS.map((o) => o.contactId), secondContactId];

type Link = typeof contactTopic.$inferSelect;

const at = (iso: string) => new Date(iso);
// Milliseconds, and an hour that is another day in a time zone west of UTC.
const SUBSCRIBED = at("2026-01-02T03:04:05.678Z");
const UNSUBSCRIBED = at("2026-02-03T04:05:06.789Z");
const CONFIRMED = at("2026-03-04T05:06:07.891Z");
const NOW = at("2026-07-08T02:09:10.123Z");
const LATER = at("2026-08-09T01:10:11.234Z");

const readLinks = (): Promise<Link[]> =>
  db
    .select()
    .from(contactTopic)
    .where(inArray(contactTopic.contactId, CONTACT_IDS))
    .orderBy(asc(contactTopic.contactId), asc(contactTopic.topicId));

/** A link of the own scope in the given status, with a date in every column. */
const ownLink = (status: string, topicId = own.topicId): Link => ({
  contactId: own.contactId,
  topicId,
  status,
  subscribedAt: SUBSCRIBED,
  unsubscribedAt: UNSUBSCRIBED,
  confirmedAt: CONFIRMED,
});

const insertRow = (row: Partial<ContactTopicInsert> = {}) => ({
  contactId: own.contactId,
  topicId: own.topicId,
  status: "subscribed",
  ...row,
});

/** Writes the links directly, past the functions under test. */
const seed = (...links: Link[]) => db.insert(contactTopic).values(links);

const rejection = (promise: Promise<unknown>): Promise<unknown> =>
  promise.then(
    () => {
      throw new Error("Expected a rejection");
    },
    (error: unknown) => error
  );

beforeAll(async () => {
  await db.insert(organization).values(
    [org1, org2].map((id) => ({
      id,
      name: id,
      slug: id,
      createdAt: new Date(),
    }))
  );
  await db.insert(tenant).values([
    { id: tenantA, organizationId: org1, name: "a" },
    { id: tenantB, organizationId: org1, name: "b" },
  ]);
  const contacts = [
    ...OWNERS.map((o) => ({ ...o.scope, id: o.contactId })),
    { ...own.scope, id: secondContactId },
  ];
  await db.insert(contact).values(
    contacts.map((row) => ({
      ...row,
      email: `${row.id}@example.com`,
      emailHash: row.id,
    }))
  );
  const topics = [
    ...OWNERS.map((o) => ({ ...o.scope, id: o.topicId })),
    { ...own.scope, id: secondTopicId },
    { ...own.scope, id: thirdTopicId },
  ];
  await db
    .insert(topic)
    .values(topics.map((row) => ({ ...row, name: "Topic", slug: row.id })));
});

beforeEach(async () => {
  await db
    .delete(contactTopic)
    .where(inArray(contactTopic.contactId, CONTACT_IDS));
});

afterAll(async () => {
  await db.delete(organization).where(inArray(organization.id, [org1, org2]));
});

describe("which pairs a scope can write", () => {
  const scopes = [
    { name: "own", home: own },
    { name: "tenant A", home: a },
  ];
  const link = (contactOf: typeof own, topicOf: typeof own) => ({
    contactId: contactOf.contactId,
    topicId: topicOf.topicId,
  });
  /** In neither scope: the contact, the topic, or both are outside. */
  const wrongPairs = [
    { pair: "own contact, tenant A's topic", ...link(own, a) },
    { pair: "tenant A's contact, own topic", ...link(a, own) },
    { pair: "tenant A's contact, tenant B's topic", ...link(a, b) },
    { pair: "own contact, other organization's topic", ...link(own, other) },
    { pair: "other organization's contact, own topic", ...link(other, own) },
    {
      pair: "tenant A's contact, other organization's topic",
      ...link(a, other),
    },
    {
      pair: "other organization's contact, tenant A's topic",
      ...link(other, a),
    },
    { pair: "tenant B's contact and topic", ...link(b, b) },
    { pair: "other organization's contact and topic", ...link(other, other) },
  ];
  const wrongIn = scopes.flatMap(({ name, home }) =>
    wrongPairs.map((wrong) => ({ name, home, ...wrong }))
  );
  const stored = (key: { contactId: string; topicId: string }): Link => ({
    ...ownLink("subscribed"),
    ...key,
  });

  it.each(scopes)("$name: writes its own pair", async ({ home }) => {
    const { scope, contactId } = home;
    const pair = link(home, home);

    expect(
      await insertContactTopics(
        scope,
        [{ ...pair, status: "subscribed", subscribedAt: SUBSCRIBED }],
        "throw"
      )
    ).toEqual([pair]);
    expect(await readLinks()).toEqual([
      { ...stored(pair), unsubscribedAt: null, confirmedAt: null },
    ]);
    expect(
      await countSubscribedContacts(scope, [contactId], [home.topicId])
    ).toBe(1);

    const change = { status: "unsubscribed", unsubscribedAt: NOW };
    const target = { contactIds: [contactId], topicIds: [home.topicId] };
    expect(await updateContactTopics(scope, target, change)).toEqual([pair]);
    expect(
      await updateContactTopics(scope, { ...target, topicIds: "all" }, change)
    ).toEqual([pair]);
    expect(await readLinks()).toEqual([
      { ...stored(pair), ...change, confirmedAt: null },
    ]);

    expect(await deleteContactTopics(scope, contactId)).toEqual([pair]);
    expect(await readLinks()).toEqual([]);
  });

  it.each(wrongIn)(
    "$name: inserts no link for $pair",
    async ({ home, contactId, topicId }) => {
      const rows = [{ contactId, topicId, status: "subscribed" }];

      for (const mode of ["ignore", "resubscribe"] as const) {
        expect(await insertContactTopics(home.scope, rows, mode)).toEqual([]);
      }
      expect(
        await rejection(insertContactTopics(home.scope, rows, "throw"))
      ).toEqual(new Error("A contact or topic is outside the scope"));
      expect(await readLinks()).toEqual([]);
    }
  );

  it.each(wrongIn)(
    "$name: changes, counts and deletes nothing for $pair",
    async ({ home, contactId, topicId }) => {
      const before = stored({ contactId, topicId });
      await seed(before);
      const values = { status: "unsubscribed", unsubscribedAt: NOW };

      for (const topicIds of [[topicId], "all" as const]) {
        expect(
          await updateContactTopics(
            home.scope,
            { contactIds: [contactId], topicIds },
            values
          )
        ).toEqual([]);
      }
      expect(
        await countSubscribedContacts(home.scope, [contactId], [topicId])
      ).toBe(0);
      expect(await deleteContactTopics(home.scope, contactId)).toEqual([]);
      expect(await readLinks()).toEqual([before]);
    }
  );

  it("ignore writes the pairs in the scope and leaves out the others", async () => {
    const written = await insertContactTopics(
      own.scope,
      [link(own, a), link(own, own), link(other, own)].map((key) => ({
        ...key,
        status: "subscribed",
      })),
      "ignore"
    );

    expect(written).toEqual([link(own, own)]);
    expect(await readLinks()).toMatchObject([link(own, own)]);
  });
});

describe("insertContactTopics", () => {
  const STATUSES = ["pending", "subscribed", "unsubscribed"];
  const existing = STATUSES.map((status) => ({ status }));
  const row = insertRow({ subscribedAt: NOW, confirmedAt: LATER });

  it.each(existing)("throw fails on a $status link", async ({ status }) => {
    await seed(ownLink(status));

    const error = await rejection(
      insertContactTopics(own.scope, [row], "throw")
    );

    expect(isContactTopicConflict(error)).toBe(true);
    expect(await readLinks()).toEqual([ownLink(status)]);
  });

  it.each(existing)(
    "ignore leaves a $status link as it is",
    async ({ status }) => {
      await seed(ownLink(status));

      expect(await insertContactTopics(own.scope, [row], "ignore")).toEqual([]);
      expect(await readLinks()).toEqual([ownLink(status)]);
    }
  );

  it.each(existing)(
    "resubscribe makes a $status link subscribed and keeps confirmedAt",
    async ({ status }) => {
      await seed(ownLink(status));

      expect(
        await insertContactTopics(own.scope, [row], "resubscribe")
      ).toEqual([{ contactId: own.contactId, topicId: own.topicId }]);
      expect(await readLinks()).toEqual([
        {
          ...ownLink("subscribed"),
          subscribedAt: NOW,
          unsubscribedAt: null,
        },
      ]);
    }
  );

  it.each<ContactTopicConflict>(["throw", "ignore", "resubscribe"])(
    "%s stores the exact dates of a new link",
    async (mode) => {
      await insertContactTopics(own.scope, [row], mode);

      expect(await readLinks()).toEqual([{ ...row, unsubscribedAt: null }]);
    }
  );

  it("a missing subscribedAt is the column's default, and null stays null", async () => {
    await insertContactTopics(
      own.scope,
      [
        insertRow({ topicId: own.topicId }),
        insertRow({
          topicId: secondTopicId,
          status: "pending",
          subscribedAt: null,
          confirmedAt: null,
        }),
      ],
      "throw"
    );
    // The same moment through the column's own default.
    await db
      .insert(contactTopic)
      .values({ contactId: own.contactId, topicId: thirdTopicId });

    const links = new Map((await readLinks()).map((l) => [l.topicId, l]));
    const byDefault = links.get(thirdTopicId)?.subscribedAt?.getTime() ?? 0;
    const written = links.get(own.topicId);
    expect(written).toEqual({
      ...insertRow(),
      subscribedAt: expect.any(Date),
      unsubscribedAt: null,
      confirmedAt: null,
    });
    const age = byDefault - (written?.subscribedAt?.getTime() ?? 0);
    expect(age).toBeGreaterThanOrEqual(0);
    expect(age).toBeLessThan(60_000);
    expect(links.get(secondTopicId)).toEqual({
      ...insertRow({ topicId: secondTopicId, status: "pending" }),
      subscribedAt: null,
      unsubscribedAt: null,
      confirmedAt: null,
    });
  });

  it("throw writes no row when one is outside the scope", async () => {
    const error = await rejection(
      insertContactTopics(
        own.scope,
        [insertRow(), insertRow({ topicId: a.topicId })],
        "throw"
      )
    );

    expect(error).toEqual(new Error("A contact or topic is outside the scope"));
    expect(isContactTopicConflict(error)).toBe(false);
    expect(await readLinks()).toEqual([]);
  });

  it("throw writes no new row when one link exists", async () => {
    await seed(ownLink("unsubscribed"));

    const error = await rejection(
      insertContactTopics(
        own.scope,
        [insertRow({ topicId: secondTopicId }), insertRow()],
        "throw"
      )
    );

    expect(isContactTopicConflict(error)).toBe(true);
    expect(await readLinks()).toEqual([ownLink("unsubscribed")]);
  });

  it("returns only the links it wrote", async () => {
    await seed(ownLink("unsubscribed"));

    const written = await insertContactTopics(
      own.scope,
      [
        insertRow({ topicId: thirdTopicId }),
        insertRow(),
        insertRow({ topicId: secondTopicId }),
      ],
      "ignore"
    );

    // In the order given.
    expect(written).toEqual([
      { contactId: own.contactId, topicId: thirdTopicId },
      { contactId: own.contactId, topicId: secondTopicId },
    ]);
  });

  it("keeps the order of the rows past the ninth", async () => {
    const topicIds = Array.from({ length: 12 }, () => crypto.randomUUID());
    await db.insert(topic).values(
      topicIds.map((id) => ({
        ...own.scope,
        id,
        name: "Topic",
        slug: id,
      }))
    );

    const written = await insertContactTopics(
      own.scope,
      topicIds.map((topicId) => insertRow({ topicId })),
      "throw"
    );

    expect(written.map((l) => l.topicId)).toEqual(topicIds);
  });
});

describe("updateContactTopics", () => {
  const target = { contactIds: [own.contactId], topicIds: [own.topicId] };

  it("a missing key keeps its column", async () => {
    await seed(ownLink("pending"));

    await updateContactTopics(own.scope, target, { status: "subscribed" });

    expect(await readLinks()).toEqual([ownLink("subscribed")]);
  });

  it("null clears a column", async () => {
    await seed(ownLink("subscribed"));

    await updateContactTopics(own.scope, target, {
      status: "pending",
      subscribedAt: null,
      confirmedAt: null,
      unsubscribedAt: null,
    });

    expect(await readLinks()).toEqual([
      {
        ...ownLink("pending"),
        subscribedAt: null,
        confirmedAt: null,
        unsubscribedAt: null,
      },
    ]);
  });

  it("stores the exact dates", async () => {
    await seed(ownLink("pending"));
    const values = {
      status: "subscribed",
      subscribedAt: NOW,
      confirmedAt: LATER,
      unsubscribedAt: CONFIRMED,
    };

    await updateContactTopics(own.scope, target, values);

    expect(await readLinks()).toEqual([{ ...ownLink(""), ...values }]);
  });

  const conditions = [
    { name: "no condition", status: undefined, moves: ["p", "s", "u"] },
    { name: "is", status: { is: "subscribed" }, moves: ["s"] },
    { name: "isNot", status: { isNot: "unsubscribed" }, moves: ["p", "s"] },
  ];

  it.each(conditions)(
    "$name: changes and returns only the links it names",
    async ({ status, moves }) => {
      const links = [
        { key: "p", link: ownLink("pending", own.topicId) },
        { key: "s", link: ownLink("subscribed", secondTopicId) },
        { key: "u", link: ownLink("unsubscribed", thirdTopicId) },
      ];
      await seed(...links.map(({ link }) => link));

      const changed = await updateContactTopics(
        own.scope,
        { contactIds: [own.contactId], topicIds: "all", status },
        { status: "unsubscribed", unsubscribedAt: NOW }
      );

      const byTopic = (x: { topicId: string }, y: { topicId: string }) =>
        x.topicId < y.topicId ? -1 : 1;
      expect(changed.sort(byTopic)).toEqual(
        links
          .filter(({ key }) => moves.includes(key))
          .map(({ link }) => ({
            contactId: link.contactId,
            topicId: link.topicId,
          }))
          .sort(byTopic)
      );
      expect((await readLinks()).sort(byTopic)).toEqual(
        links
          .map(({ key, link }) =>
            moves.includes(key)
              ? { ...link, status: "unsubscribed", unsubscribedAt: NOW }
              : link
          )
          .sort(byTopic)
      );
    }
  );

  it("changes only the contacts and topics it names", async () => {
    const untouched = [
      ownLink("subscribed", secondTopicId),
      { ...ownLink("subscribed"), contactId: secondContactId },
    ];
    await seed(ownLink("subscribed"), ...untouched);

    await updateContactTopics(own.scope, target, { status: "unsubscribed" });

    const links = await readLinks();
    expect(links).toHaveLength(3);
    expect(links).toEqual(
      expect.arrayContaining([ownLink("unsubscribed"), ...untouched])
    );
  });
});

describe("countSubscribedContacts", () => {
  it("counts a contact once, and only when it is subscribed", async () => {
    await seed(
      ownLink("subscribed"),
      ownLink("subscribed", secondTopicId),
      { ...ownLink("pending"), contactId: secondContactId },
      {
        ...ownLink("unsubscribed", secondTopicId),
        contactId: secondContactId,
      }
    );

    expect(
      await countSubscribedContacts(
        own.scope,
        [own.contactId, secondContactId],
        [own.topicId, secondTopicId]
      )
    ).toBe(1);
  });
});

describe("deleteContactTopics", () => {
  it("deletes every link of the contact, and no other contact's", async () => {
    const kept = { ...ownLink("subscribed"), contactId: secondContactId };
    await seed(
      ownLink("unsubscribed"),
      ownLink("pending", secondTopicId),
      kept
    );

    const deleted = await deleteContactTopics(own.scope, own.contactId);

    expect(deleted).toHaveLength(2);
    expect(await readLinks()).toEqual([kept]);
  });
});

describe("empty lists", () => {
  it("write nothing", async () => {
    await seed(ownLink("subscribed"));
    const values = { status: "unsubscribed" };
    const none: string[] = [];

    expect(await insertContactTopics(own.scope, [], "throw")).toEqual([]);
    expect(
      await updateContactTopics(
        own.scope,
        { contactIds: none, topicIds: "all" },
        values
      )
    ).toEqual([]);
    expect(
      await updateContactTopics(
        own.scope,
        { contactIds: [own.contactId], topicIds: none },
        values
      )
    ).toEqual([]);
    expect(await countSubscribedContacts(own.scope, none, none)).toBe(0);
    expect(await readLinks()).toEqual([ownLink("subscribed")]);
  });
});

describe("inside a transaction", () => {
  const stop = new Error("roll back");

  it("leaves nothing behind when it is rolled back", async () => {
    const before = {
      ...ownLink("subscribed"),
      contactId: secondContactId,
    };
    await seed(before);

    const error = await rejection(
      db.transaction(async (tx) => {
        const { scope } = own;
        const written = [
          await insertContactTopics(scope, [insertRow()], "throw", tx),
          await updateContactTopics(
            scope,
            { contactIds: [secondContactId], topicIds: "all" },
            { status: "unsubscribed" },
            tx
          ),
          await deleteContactTopics(scope, secondContactId, tx),
        ];
        expect(written.map((links) => links.length)).toEqual([1, 1, 1]);
        throw stop;
      })
    );

    expect(error).toBe(stop);
    expect(await readLinks()).toEqual([before]);
  });

  it("links a contact that the same transaction inserted", async () => {
    const id = crypto.randomUUID();

    const written = await db.transaction(async (tx) => {
      await tx.insert(contact).values({
        ...own.scope,
        id,
        email: `${id}@example.com`,
        emailHash: id,
      });
      return insertContactTopics(
        own.scope,
        [insertRow({ contactId: id })],
        "throw",
        tx
      );
    });

    expect(written).toEqual([{ contactId: id, topicId: own.topicId }]);
    const links = await db
      .select()
      .from(contactTopic)
      .where(eq(contactTopic.contactId, id));
    expect(links).toHaveLength(1);
  });
});
