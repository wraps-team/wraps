/**
 * Unsubscribe XSS Security Tests
 *
 * Tests that topic names are HTML-escaped in unsubscribe pages
 * to prevent stored XSS attacks against email recipients.
 */

import { afterEach, describe, expect, it, vi } from "vitest";

// Mock jose for token verification
vi.mock("jose", () => ({
  jwtVerify: vi.fn(async () => ({
    payload: {
      cid: "contact-123",
      oid: "org-123",
      tid: "topic-xss",
      type: "unsub",
    },
  })),
  errors: {
    JWTExpired: class JWTExpired extends Error {},
    JWTInvalid: class JWTInvalid extends Error {},
  },
}));

// Mock database
const mockContact = {
  id: "contact-123",
  email: "victim@example.com",
  emailStatus: "active",
};

const XSS_TOPIC_NAME = '<script>alert("XSS")</script>';

vi.mock("@wraps/db", () => ({
  findContactWithTenant: vi.fn(async () => mockContact),
  findTopic: vi.fn(async () => ({ name: XSS_TOPIC_NAME })),
}));

vi.mock("drizzle-orm", () => ({
  and: vi.fn(),
}));

vi.mock("../services/workflow-events", () => ({
  emitTopicUnsubscribed: vi.fn(async () => {}),
}));

describe("Unsubscribe XSS Prevention", () => {
  it("escapes topic name containing script tags in the confirmation page", async () => {
    const { unsubscribeRoutes } = await import("../routes/unsubscribe");
    const { Elysia } = await import("elysia");

    const app = new Elysia().use(unsubscribeRoutes);

    const response = await app.handle(
      new Request("http://localhost/unsubscribe/valid-token", {
        method: "GET",
      })
    );

    expect(response.status).toBe(200);
    const html = await response.text();

    // The raw script tag must NOT appear in the HTML
    expect(html).not.toContain('<script>alert("XSS")</script>');

    // The escaped version should appear instead
    expect(html).toContain("&lt;script&gt;");
  });

  it("escapes topic name containing HTML attributes in the confirmation page", async () => {
    // This test uses the same mock (script tag topic name) but validates
    // that no unescaped angle brackets from the topic name exist
    const { unsubscribeRoutes } = await import("../routes/unsubscribe");
    const { Elysia } = await import("elysia");

    const app = new Elysia().use(unsubscribeRoutes);

    const response = await app.handle(
      new Request("http://localhost/unsubscribe/valid-token", {
        method: "GET",
      })
    );

    const html = await response.text();

    // Extract the topic span content — find the .topic span
    const topicMatch = html.match(/<span class="topic">([\s\S]*?)<\/span>/);
    expect(topicMatch).not.toBeNull();
    if (topicMatch) {
      const topicContent = topicMatch[1];
      // Topic content must not contain raw < or > from user input
      expect(topicContent).not.toMatch(/<script/i);
      // The escaped form should be present
      expect(topicContent).toContain("&lt;script&gt;");
    }
  });
});

describe("Unsubscribe XSS Prevention - contact email", () => {
  const originalEmail = mockContact.email;

  afterEach(() => {
    mockContact.email = originalEmail;
  });

  it("escapes a script-laden email domain in the confirmation page", async () => {
    mockContact.email = 'attacker@"><script>alert(1)</script>.example';

    const { unsubscribeRoutes } = await import("../routes/unsubscribe");
    const { Elysia } = await import("elysia");

    const app = new Elysia().use(unsubscribeRoutes);

    const response = await app.handle(
      new Request("http://localhost/unsubscribe/valid-token", {
        method: "GET",
      })
    );

    expect(response.status).toBe(200);
    const html = await response.text();

    // The raw script tag must NOT appear in the HTML
    expect(html).not.toContain("<script>alert(1)</script>");

    // The escaped version should appear instead
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
  });

  it("renders a normal masked email unchanged (no double-escaping)", async () => {
    mockContact.email = "john@example.com";

    const { unsubscribeRoutes } = await import("../routes/unsubscribe");
    const { Elysia } = await import("elysia");

    const app = new Elysia().use(unsubscribeRoutes);

    const response = await app.handle(
      new Request("http://localhost/unsubscribe/valid-token", {
        method: "GET",
      })
    );

    expect(response.status).toBe(200);
    const html = await response.text();

    // maskEmail("john@example.com") -> "j***n@example.com"; escapeHtml is a
    // no-op on this string, so it must appear verbatim with no HTML-entity
    // artifacts.
    expect(html).toContain("j***n@example.com");
  });
});
