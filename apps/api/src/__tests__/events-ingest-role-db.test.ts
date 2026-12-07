/**
 * Event ingest role gate (real DB)
 *
 * POST /v1/events and /v1/events/batch need the `events` `write` permission:
 * owner, admin and member sessions pass; marketing, read-only and billing
 * sessions are refused with 403 before any contact, event row or workflow
 * enqueue is written. API keys need the `events:write` scope.
 *
 * File suffix `-db.test.ts` = real Neon test branch.
 */

import {
  contact,
  contactEvent,
  db,
  eq,
  member,
  organization,
  user,
  workflow,
} from "@wraps/db";
import { Elysia } from "elysia";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

const mocks = vi.hoisted(() => ({
  enqueueWorkflowStep: vi.fn(),
  enqueueWorkflowStepBatch: vi.fn(),
}));

vi.mock("../services/workflow-queue", () => ({
  enqueueWorkflowStep: mocks.enqueueWorkflowStep,
  enqueueWorkflowStepBatch: mocks.enqueueWorkflowStepBatch,
  deleteScheduledStep: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("../middleware/event-limit", () => ({
  enforceEventLimit: vi.fn().mockResolvedValue(undefined),
  getEventTTLExpiration: () => {
    const ttl = new Date();
    ttl.setFullYear(ttl.getFullYear() + 2);
    return ttl;
  },
  incrementEventUsage: vi.fn().mockResolvedValue(1),
}));

import type { AuthContext } from "../middleware/auth";
import { eventsRoutes } from "../routes/events";

const PREFIX = `events-role-${crypto.randomUUID().slice(0, 8)}`;
const ORG_ID = `${PREFIX}-org`;
const ROLES = [
  "owner",
  "admin",
  "member",
  "marketing",
  "read-only",
  "billing",
] as const;
type Role = (typeof ROLES)[number];
const ALLOWED: Role[] = ["owner", "admin", "member"];
const DENIED: Role[] = ["marketing", "read-only", "billing"];

const userId = (role: Role) => `${PREFIX}-user-${role}`;

function sessionApp(role: Role) {
  const auth: AuthContext = {
    apiKeyId: null,
    organizationId: ORG_ID,
    userId: userId(role),
    planId: "starter",
  };
  return new Elysia().derive(() => ({ auth })).use(eventsRoutes);
}

function keyApp(scopes: string[]) {
  const auth: AuthContext = {
    apiKeyId: `${PREFIX}-key`,
    apiKeyScopes: scopes,
    organizationId: ORG_ID,
    userId: null,
    planId: "starter",
  };
  return new Elysia().derive(() => ({ auth })).use(eventsRoutes);
}

function post(app: ReturnType<typeof sessionApp>, path: string, body: object) {
  return app.handle(
    new Request(`http://localhost/v1/events${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    })
  );
}

const DENIED_BODY = {
  error: "You don't have permission to perform this action",
};

const single = {
  name: "signup.started",
  contactEmail: "new-person@example.com",
  createIfMissing: true,
};
const batch = {
  events: [{ name: "signup.started", contactEmail: "known@example.com" }],
};

async function rowCounts() {
  const contacts = await db
    .select({ id: contact.id })
    .from(contact)
    .where(eq(contact.organizationId, ORG_ID));
  const events = await db
    .select({ id: contactEvent.id })
    .from(contactEvent)
    .where(eq(contactEvent.organizationId, ORG_ID));
  return { contacts: contacts.length, events: events.length };
}

async function clearRows() {
  await db.delete(workflow).where(eq(workflow.organizationId, ORG_ID));
  await db.delete(contactEvent).where(eq(contactEvent.organizationId, ORG_ID));
  await db.delete(contact).where(eq(contact.organizationId, ORG_ID));
}

describe("event ingest role gate", () => {
  beforeAll(async () => {
    await db
      .insert(organization)
      .values({
        id: ORG_ID,
        name: "Events role test",
        slug: ORG_ID,
        createdAt: new Date(),
        logo: null,
        metadata: null,
      })
      .onConflictDoNothing();
    for (const role of ROLES) {
      await db
        .insert(user)
        .values({
          id: userId(role),
          email: `${userId(role)}@example.com`,
          name: role,
          emailVerified: true,
          createdAt: new Date(),
          updatedAt: new Date(),
          image: null,
          twoFactorEnabled: false,
          stripeCustomerId: null,
        })
        .onConflictDoNothing();
      await db
        .insert(member)
        .values({
          id: `${PREFIX}-member-${role}`,
          organizationId: ORG_ID,
          userId: userId(role),
          role,
          createdAt: new Date(),
        })
        .onConflictDoNothing();
    }
  });

  beforeEach(async () => {
    vi.clearAllMocks();
    await clearRows();
    await db.insert(contact).values({
      id: `${PREFIX}-known`,
      organizationId: ORG_ID,
      email: "known@example.com",
      emailHash: `${PREFIX}-hash-known`,
      emailStatus: "active",
      status: "active",
    });
    await db.insert(workflow).values({
      id: `${PREFIX}-workflow`,
      organizationId: ORG_ID,
      name: "Signup flow",
      status: "enabled",
      triggerType: "event",
      triggerConfig: { eventName: "signup.started" },
      steps: [],
      transitions: [],
      allowReentry: true,
      createdBy: userId("owner"),
    } as typeof workflow.$inferInsert);
  });

  afterAll(async () => {
    await clearRows();
    await db.delete(member).where(eq(member.organizationId, ORG_ID));
    await db.delete(organization).where(eq(organization.id, ORG_ID));
    for (const role of ROLES) {
      await db.delete(user).where(eq(user.id, userId(role)));
    }
  });

  for (const role of DENIED) {
    it(`refuses a ${role} session on POST /v1/events without writing anything`, async () => {
      const before = await rowCounts();
      const res = await post(sessionApp(role), "/", single);
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual(DENIED_BODY);
      expect(await rowCounts()).toEqual(before);
      expect(mocks.enqueueWorkflowStep).not.toHaveBeenCalled();
      expect(mocks.enqueueWorkflowStepBatch).not.toHaveBeenCalled();
    });

    it(`refuses a ${role} session on POST /v1/events/batch without writing anything`, async () => {
      const before = await rowCounts();
      const res = await post(sessionApp(role), "/batch", batch);
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual(DENIED_BODY);
      expect(await rowCounts()).toEqual(before);
      expect(mocks.enqueueWorkflowStep).not.toHaveBeenCalled();
      expect(mocks.enqueueWorkflowStepBatch).not.toHaveBeenCalled();
    });
  }

  for (const role of ALLOWED) {
    it(`accepts a ${role} session on POST /v1/events and /batch`, async () => {
      const one = await post(sessionApp(role), "/", single);
      expect(one.status).toBe(200);
      const many = await post(sessionApp(role), "/batch", batch);
      expect(many.status).toBe(200);
      expect(
        mocks.enqueueWorkflowStep.mock.calls.length +
          mocks.enqueueWorkflowStepBatch.mock.calls.length
      ).toBeGreaterThan(0);
      expect((await rowCounts()).events).toBeGreaterThan(0);
    });
  }

  it("refuses an API key without events:write and accepts one with it", async () => {
    for (const path of ["/", "/batch"]) {
      const body = path === "/" ? single : batch;
      const denied = await post(keyApp(["events:read"]), path, body);
      expect(denied.status).toBe(403);
      expect(await denied.json()).toEqual(DENIED_BODY);
      expect((await post(keyApp(["events:write"]), path, body)).status).toBe(
        200
      );
    }
  });
});
