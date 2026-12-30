/**
 * Unsubscribe Topic IDOR Prevention Tests
 *
 * BUG-023: Topic lookups in unsubscribe routes must be scoped by
 * organizationId to prevent cross-tenant topic name disclosure.
 */

import { Elysia } from "elysia";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { mockFindContact, mockFindTopic, mockUpdateWhere } = vi.hoisted(() => ({
  mockFindContact: vi.fn(),
  mockFindTopic: vi.fn(),
  mockUpdateWhere: vi.fn(),
}));

vi.mock("jose", () => ({
  jwtVerify: vi.fn(async () => ({
    payload: {
      cid: "contact-123",
      oid: "org-A",
      tid: "topic-456",
      type: "unsub",
    },
  })),
  errors: {
    JWTExpired: class JWTExpired extends Error {},
    JWTInvalid: class JWTInvalid extends Error {},
  },
}));

vi.mock("@wraps/db", () => ({
  db: {
    update: vi.fn(() => ({
      set: vi.fn(() => ({
        where: (...args: unknown[]) => {
          mockUpdateWhere(...args);
          return { returning: async () => [{ topicId: "topic-456" }] };
        },
      })),
    })),
  },
  contactTopic: {
    contactId: "contactTopic.contactId",
    topicId: "contactTopic.topicId",
    status: "contactTopic.status",
  },
  eq: vi.fn((a: string, b: string) => ({ eq: [a, b] })),
  findContactWithTenant: mockFindContact,
  findTopic: mockFindTopic,
}));

vi.mock("drizzle-orm", () => ({
  and: vi.fn((...args: unknown[]) => ({ and: args })),
  ne: vi.fn((a: string, b: string) => ({ ne: [a, b] })),
}));

vi.mock("../services/workflow-events", () => ({
  emitTopicUnsubscribed: vi.fn(async () => {}),
}));

describe("Unsubscribe Topic IDOR Prevention", () => {
  beforeEach(() => {
    mockUpdateWhere.mockReset();
    mockFindContact.mockReset().mockResolvedValue({
      id: "contact-123",
      email: "test@example.com",
      emailStatus: "active",
      tenantId: null,
    });
    mockFindTopic.mockReset().mockResolvedValue({ name: "Newsletter" });
  });

  it("POST topic-specific unsubscribe scopes topic lookup by organizationId", async () => {
    const { unsubscribeRoutes } = await import("../routes/unsubscribe");
    const app = new Elysia().use(unsubscribeRoutes);

    const response = await app.handle(
      new Request("http://localhost/unsubscribe/valid-token", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
      })
    );

    expect(response.status).toBe(200);

    expect(mockFindTopic).toHaveBeenCalledWith("topic-456", {
      organizationId: "org-A",
      tenantId: null,
    });
  });

  it("GET confirmation page scopes topic lookup by organizationId", async () => {
    const { unsubscribeRoutes } = await import("../routes/unsubscribe");
    const app = new Elysia().use(unsubscribeRoutes);

    const response = await app.handle(
      new Request("http://localhost/unsubscribe/valid-token", {
        method: "GET",
      })
    );

    expect(response.status).toBe(200);

    expect(mockFindTopic).toHaveBeenCalledWith("topic-456", {
      organizationId: "org-A",
      tenantId: null,
    });
  });
});
