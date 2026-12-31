/**
 * Unsubscribe Topic IDOR Prevention Tests
 *
 * BUG-023: Topic lookups in unsubscribe routes must be scoped by
 * organizationId to prevent cross-tenant topic name disclosure.
 */

import { Elysia } from "elysia";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { mockFindContact, mockFindTopic } = vi.hoisted(() => ({
  mockFindContact: vi.fn(),
  mockFindTopic: vi.fn(),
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
  findContactWithTenant: mockFindContact,
  findTopic: mockFindTopic,
  updateContactTopics: vi.fn(async () => [
    { contactId: "contact-123", topicId: "topic-456" },
  ]),
}));

vi.mock("../services/workflow-events", () => ({
  emitTopicUnsubscribed: vi.fn(async () => {}),
}));

describe("Unsubscribe Topic IDOR Prevention", () => {
  beforeEach(() => {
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
