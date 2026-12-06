/**
 * Preference Events Route Tests
 *
 * Topic workflow events fire only for subscription changes the API itself
 * made (POST /v1/preference-events/update, covered by
 * preference-events-update-db.test.ts). The bare POST /v1/preference-events
 * route is retired: whatever it is sent, it answers 200 and emits nothing.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

// Mock jose for token verification
const mockJwtVerify = vi.fn();
vi.mock("jose", async (importOriginal) => ({
  jwtVerify: (...args: unknown[]) => mockJwtVerify(...args),
  errors: (await importOriginal<typeof import("jose")>()).errors,
}));

// Mock workflow events
const mockEmitTopicSubscribed = vi
  .fn()
  .mockResolvedValue({ workflowsTriggered: 0 });
const mockEmitTopicUnsubscribed = vi
  .fn()
  .mockResolvedValue({ workflowsTriggered: 0, executionsCancelled: 0 });

vi.mock("../services/workflow-events", () => ({
  emitTopicSubscribed: (...args: unknown[]) => mockEmitTopicSubscribed(...args),
  emitTopicUnsubscribed: (...args: unknown[]) =>
    mockEmitTopicUnsubscribed(...args),
}));

// Mock database: any query from the retired route would throw and answer 500.
vi.mock("@wraps/db", () => ({
  db: {},
  eq: vi.fn(),
  and: vi.fn(),
}));

async function post(body: unknown) {
  const { preferenceEventsRoutes } = await import(
    "../routes/preference-events"
  );
  const { Elysia } = await import("elysia");
  const app = new Elysia().use(preferenceEventsRoutes);
  return app.handle(
    new Request("http://localhost/v1/preference-events", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    })
  );
}

describe("Preference Events Route", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe("POST /v1/preference-events (retired)", () => {
    it("answers 200 and emits nothing when the token does not verify", async () => {
      mockJwtVerify.mockRejectedValue(new Error("Invalid token"));

      const response = await post({
        token: "invalid-token",
        contactId: "contact-123",
        organizationId: "org-123",
        changes: [
          {
            topicId: "topic-news",
            topicName: "Newsletter",
            action: "subscribed",
          },
        ],
      });

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({
        success: true,
        subscribed: 0,
        unsubscribed: 0,
      });
      expect(mockEmitTopicSubscribed).not.toHaveBeenCalled();
      expect(mockEmitTopicUnsubscribed).not.toHaveBeenCalled();
    });

    it("emits no topic_unsubscribed for caller-supplied unsubscribe changes", async () => {
      mockJwtVerify.mockResolvedValue({
        payload: { cid: "contact-123", oid: "org-123", type: "unsub" },
      });

      const response = await post({
        token: "valid-token",
        contactId: "contact-123",
        organizationId: "org-123",
        changes: [
          {
            topicId: "topic-promo",
            topicName: "Promotions",
            action: "unsubscribed",
          },
        ],
      });

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({
        success: true,
        subscribed: 0,
        unsubscribed: 0,
      });
      expect(mockEmitTopicUnsubscribed).not.toHaveBeenCalled();
      expect(mockEmitTopicSubscribed).not.toHaveBeenCalled();
    });

    it("emits no topic_subscribed for caller-supplied subscribe changes", async () => {
      mockJwtVerify.mockResolvedValue({
        payload: { cid: "contact-123", oid: "org-123", type: "unsub" },
      });

      const response = await post({
        token: "valid-token",
        contactId: "contact-123",
        organizationId: "org-123",
        changes: [
          {
            topicId: "topic-news",
            topicName: "Newsletter",
            action: "subscribed",
          },
        ],
      });

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({
        success: true,
        subscribed: 0,
        unsubscribed: 0,
      });
      expect(mockEmitTopicSubscribed).not.toHaveBeenCalled();
      expect(mockEmitTopicUnsubscribed).not.toHaveBeenCalled();
    });

    it("emits nothing for a mix of changes", async () => {
      mockJwtVerify.mockResolvedValue({
        payload: { cid: "contact-123", oid: "org-123", type: "unsub" },
      });

      const response = await post({
        token: "valid-token",
        contactId: "contact-123",
        organizationId: "org-123",
        changes: [
          {
            topicId: "topic-news",
            topicName: "Newsletter",
            action: "subscribed",
          },
          {
            topicId: "topic-promo",
            topicName: "Promotions",
            action: "unsubscribed",
          },
          {
            topicId: "topic-updates",
            topicName: "Updates",
            action: "subscribed",
          },
        ],
      });

      expect(response.status).toBe(200);
      expect(mockEmitTopicSubscribed).not.toHaveBeenCalled();
      expect(mockEmitTopicUnsubscribed).not.toHaveBeenCalled();
    });

    it("answers 200 for a body of any shape", async () => {
      const empty = await post({});
      const junk = await post({ changes: "not-a-list", token: 5 });

      expect(empty.status).toBe(200);
      expect(junk.status).toBe(200);
      expect(mockEmitTopicSubscribed).not.toHaveBeenCalled();
      expect(mockEmitTopicUnsubscribed).not.toHaveBeenCalled();
    });
  });
});
