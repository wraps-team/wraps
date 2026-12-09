/**
 * Preference Events Route Tests
 *
 * Topic workflow events fire only for subscription changes the API itself
 * made (POST /v1/preference-events/update, covered by
 * preference-events-update-db.test.ts). The bare POST /v1/preference-events
 * has no handler: a request to it is not found and emits nothing.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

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

vi.mock("@wraps/db", () => ({
  db: {},
  eq: vi.fn(),
  and: vi.fn(),
}));

describe("Preference Events Route", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("the bare route has no handler: caller-supplied changes are not found and emit nothing", async () => {
    const { preferenceEventsRoutes } = await import(
      "../routes/preference-events"
    );
    const { Elysia } = await import("elysia");
    const app = new Elysia().use(preferenceEventsRoutes);

    const response = await app.handle(
      new Request("http://localhost/v1/preference-events", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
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
          ],
        }),
      })
    );

    expect(response.status).toBe(404);
    expect(mockEmitTopicSubscribed).not.toHaveBeenCalled();
    expect(mockEmitTopicUnsubscribed).not.toHaveBeenCalled();
  });
});
