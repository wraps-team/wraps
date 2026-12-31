/**
 * What the command palette finds (real DB): contacts, broadcasts, workflows,
 * segments and topics whose text contains the term, at most five of each.
 */

import {
  batchSend,
  contact,
  db,
  member,
  organization,
  segment,
  subscription,
  topic,
  user,
  workflow,
} from "@wraps/db";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { type SearchEntityType, universalSearch } from "../search";

const PREFIX = `search-db-${crypto.randomUUID().slice(0, 8)}`;
const ORG = `${PREFIX}-org`;
const USER = { id: `${PREFIX}-user`, email: `${PREFIX}@example.com` };

vi.mock("next/headers", () => ({ headers: () => new Headers() }));
vi.mock("@wraps/auth", () => ({
  auth: { api: { getSession: vi.fn(async () => ({ user: USER })) } },
}));

const EVERYONE = {
  logic: "AND" as const,
  groups: [
    { filters: [{ field: "email", operator: "exists" as const, value: null }] },
  ],
};

/** One row of each kind whose name is `name`. */
async function insertNamed(key: string, name: string) {
  const id = `${PREFIX}-${key}`;
  const row = { id, organizationId: ORG, name };
  await db.insert(contact).values({
    id,
    organizationId: ORG,
    email: `${id}@example.com`,
    emailHash: id,
    firstName: name,
  });
  await db.insert(batchSend).values({ ...row, channel: "sms" });
  await db.insert(workflow).values({
    ...row,
    description: "Sent to new people",
    triggerType: "contact_created",
    triggerConfig: {},
  });
  await db
    .insert(segment)
    .values({ ...row, condition: EVERYONE, memberCount: 3 });
  await db
    .insert(topic)
    .values({ ...row, slug: id, description: "Monthly news" });
  return id;
}

async function search(term: string) {
  const result = await universalSearch(ORG, term);
  if (!result.success) {
    throw new Error(result.error);
  }
  return result.results;
}

const KINDS = [
  "contact",
  "broadcast",
  "workflow",
  "segment",
  "topic",
] as const satisfies SearchEntityType[];

/** The ids found, per kind. */
async function idsFound(term: string) {
  const results = await search(term);
  return Object.fromEntries(
    KINDS.map((kind) => [kind, results[kind].map((item) => item.id)])
  );
}

const inEveryKind = (ids: string[]) =>
  Object.fromEntries(KINDS.map((kind) => [kind, ids]));

let percent: string;
let underscore: string;

beforeAll(async () => {
  const now = new Date();
  await db.insert(user).values({
    ...USER,
    name: "Search User",
    emailVerified: true,
    createdAt: now,
    updatedAt: now,
  });
  await db
    .insert(organization)
    .values({ id: ORG, name: ORG, slug: ORG, createdAt: now });
  await db.insert(member).values({
    id: `${PREFIX}-member`,
    organizationId: ORG,
    userId: USER.id,
    role: "owner",
    createdAt: now,
  });
  await db.insert(subscription).values({
    id: `${PREFIX}-subscription`,
    plan: "scale",
    referenceId: ORG,
    status: "active",
    createdAt: now,
    updatedAt: now,
  });

  percent = await insertNamed("percent", "Sale 50% off");
  underscore = await insertNamed("underscore", "Sale 50_off");
  await insertNamed("plain", "Sale 50 plus off");
  for (let i = 0; i < 6; i++) {
    await insertNamed(`many-${i}`, `Repeat ${i}`);
  }
});

afterAll(async () => {
  await db.delete(organization).where(eq(organization.id, ORG));
  await db.delete(subscription).where(eq(subscription.referenceId, ORG));
  await db.delete(user).where(eq(user.id, USER.id));
});

describe("universalSearch", () => {
  it("reads % and _ in the term as themselves, in each of the five kinds", async () => {
    expect(await idsFound("50% off")).toEqual(inEveryKind([percent]));
    expect(await idsFound("50_off")).toEqual(inEveryKind([underscore]));
  });

  it("ignores case and the spaces around the term", async () => {
    expect(await idsFound("  sALE 50%  ")).toEqual(inEveryKind([percent]));
  });

  it("returns at most five of each kind", async () => {
    const results = await search("repeat");

    expect(KINDS.map((kind) => results[kind].length)).toEqual([5, 5, 5, 5, 5]);
  });

  it("finds a contact by address, and the rest by description where they have one", async () => {
    const byAddress = await search(`${percent}@`);
    expect(byAddress.contact.map((item) => item.id)).toEqual([percent]);

    expect((await search("new people")).workflow).toHaveLength(5);
    expect((await search("monthly news")).topic).toHaveLength(5);
  });

  it("describes each match", async () => {
    const results = await search("50% off");

    expect(KINDS.map((kind) => results[kind][0])).toEqual([
      {
        id: percent,
        type: "contact",
        title: "Sale 50% off",
        subtitle: `${percent}@example.com`,
        status: null,
        url: `/${ORG}/contacts?contactId=${percent}`,
      },
      {
        id: percent,
        type: "broadcast",
        title: "Sale 50% off",
        subtitle: "SMS",
        status: "draft",
        url: `/${ORG}/emails/broadcasts/${percent}`,
      },
      {
        id: percent,
        type: "workflow",
        title: "Sale 50% off",
        subtitle: "Sent to new people",
        status: "draft",
        url: `/${ORG}/automations/${percent}`,
      },
      {
        id: percent,
        type: "segment",
        title: "Sale 50% off",
        subtitle: "3 members",
        status: null,
        url: `/${ORG}/segments`,
      },
      {
        id: percent,
        type: "topic",
        title: "Sale 50% off",
        subtitle: "Monthly news",
        status: null,
        url: `/${ORG}/topics`,
      },
    ]);
  });
});
