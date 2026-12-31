import {
  auditLog,
  awsAccount,
  contact,
  contactTopic,
  db,
  member,
  organization,
  topic,
  user,
} from "@wraps/db";
import { determineSubscriptionStatus } from "@wraps/email";
import { and, eq } from "drizzle-orm";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

import {
  createPublicPageFixture,
  type OrganizationWithTenants,
} from "@/app/(public)/__tests__/public-page-fixture";
import { logger } from "@/lib/logger";
import { generateUnsubscribeToken } from "@/lib/unsubscribe-token";
import {
  resendConfirmation,
  unsubscribeGlobally,
  updatePreferences,
} from "../actions";

// Mock next/headers — updatePreferences' SMS consent branch calls
// getAuditContext(), which awaits headers(). Outside a Next request scope
// that throws and the action's own try/catch swallows it into an opaque
// "Failed to update preferences" error.
vi.mock("next/headers", () => ({
  headers: () => new Headers(),
}));

// Mock next/cache
vi.mock("next/cache", () => ({
  revalidatePath: vi.fn(),
}));

// Mock fetch globally to prevent real HTTP calls to the preference-events API
const originalFetchGlobal = globalThis.fetch;
beforeAll(() => {
  vi.stubGlobal(
    "fetch",
    (url: string | URL | Request, options?: RequestInit) => {
      const urlStr =
        typeof url === "string"
          ? url
          : url instanceof URL
            ? url.toString()
            : url.url;
      if (urlStr.includes("/v1/preference-events")) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              success: true,
              pendingTopics: [],
              subscribed: 0,
              unsubscribed: 0,
            }),
            {
              status: 200,
              headers: { "Content-Type": "application/json" },
            }
          )
        );
      }
      return originalFetchGlobal(url as RequestInfo, options);
    }
  );
});

afterAll(() => {
  vi.unstubAllGlobals();
});

// Mock the subscriptions module to avoid actual AWS calls
vi.mock("@wraps/email", () => ({
  determineSubscriptionStatus: vi.fn(async (params) => {
    // If topic requires double opt-in and no previous confirmation
    if (params.topicDoubleOptIn && !params.existingSubscription?.confirmedAt) {
      return {
        status: "pending",
        confirmationEmailSent: true,
      };
    }
    return { status: "subscribed" };
  }),
}));

// Test data
const testUser = {
  id: "test-pref-user-1",
  email: "pref-test@example.com",
  name: "Preferences Test User",
  emailVerified: true,
  createdAt: new Date(),
  updatedAt: new Date(),
  image: null,
  twoFactorEnabled: false,
  stripeCustomerId: null,
};

const testOrganization = {
  id: "test-pref-org-1",
  name: "Preferences Test Org",
  slug: "pref-test-org",
  createdAt: new Date(),
  logo: null,
  metadata: null,
};

const testRegularTopic = {
  id: "test-pref-topic-regular",
  organizationId: testOrganization.id,
  name: "Regular Topic",
  slug: "regular-topic",
  description: "No double opt-in",
  public: true,
  doubleOptIn: false,
  createdAt: new Date(),
  updatedAt: new Date(),
  createdBy: testUser.id,
};

const testDoubleOptInTopic = {
  id: "test-pref-topic-doi",
  organizationId: testOrganization.id,
  name: "Double Opt-In Topic",
  slug: "double-opt-in-topic",
  description: "Requires confirmation",
  public: true,
  doubleOptIn: true,
  createdAt: new Date(),
  updatedAt: new Date(),
  createdBy: testUser.id,
};

const testContact = {
  id: "test-pref-contact-1",
  organizationId: testOrganization.id,
  email: "subscriber@example.com",
  emailHash: "pref-contact-hash",
  status: "active",
  properties: {},
  emailsSent: 0,
  emailsOpened: 0,
  emailsClicked: 0,
  smsSent: 0,
  smsClicked: 0,
  createdAt: new Date(),
  updatedAt: new Date(),
};

const testAwsAccount = {
  id: "test-pref-aws-1",
  organizationId: testOrganization.id,
  name: "Test Account",
  accountId: "123456789012",
  region: "us-east-1",
  roleArn: "arn:aws:iam::123456789012:role/wraps-console-access-role",
  externalId: "test-pref-external-id-1",
  smsEnabled: true,
};

// Set up test database
beforeAll(async () => {
  // Insert test user
  await db
    .insert(user)
    .values(testUser)
    .onConflictDoUpdate({
      target: user.id,
      set: { updatedAt: new Date() },
    });

  // Insert test organization
  await db
    .insert(organization)
    .values(testOrganization)
    .onConflictDoUpdate({
      target: organization.id,
      set: { name: testOrganization.name },
    });

  // Insert test member
  await db
    .insert(member)
    .values({
      id: "test-pref-member-1",
      organizationId: testOrganization.id,
      userId: testUser.id,
      role: "owner",
      createdAt: new Date(),
    })
    .onConflictDoUpdate({
      target: member.id,
      set: { role: "owner" },
    });

  // Insert test topics
  await db
    .insert(topic)
    .values(testRegularTopic)
    .onConflictDoUpdate({
      target: topic.id,
      set: { updatedAt: new Date() },
    });

  await db
    .insert(topic)
    .values(testDoubleOptInTopic)
    .onConflictDoUpdate({
      target: topic.id,
      set: { updatedAt: new Date() },
    });

  // Insert test contact
  await db
    .insert(contact)
    .values(testContact)
    .onConflictDoUpdate({
      target: contact.id,
      set: { updatedAt: new Date() },
    });

  // Insert test AWS account (SMS-enabled) for the SMS consent tests
  await db
    .insert(awsAccount)
    .values(testAwsAccount)
    .onConflictDoUpdate({
      target: awsAccount.id,
      set: { smsEnabled: true },
    });
});

// Clean up contact topics before each test
beforeEach(async () => {
  await db
    .delete(contactTopic)
    .where(eq(contactTopic.contactId, testContact.id));
});

// Clean up after all tests
afterAll(async () => {
  await db
    .delete(contactTopic)
    .where(eq(contactTopic.contactId, testContact.id));
  await db.delete(awsAccount).where(eq(awsAccount.id, testAwsAccount.id));
  await db
    .delete(auditLog)
    .where(eq(auditLog.organizationId, testOrganization.id));
  await db.delete(contact).where(eq(contact.id, testContact.id));
  await db.delete(topic).where(eq(topic.id, testRegularTopic.id));
  await db.delete(topic).where(eq(topic.id, testDoubleOptInTopic.id));
  await db.delete(member).where(eq(member.organizationId, testOrganization.id));
  await db.delete(organization).where(eq(organization.id, testOrganization.id));
  await db.delete(user).where(eq(user.id, testUser.id));
});

// The API writes the topic rows, applies double opt-in and emits the topic
// workflow events (apps/api: preference-events-update-db.test.ts). These
// tests pin what the web sends, what it does with the answer, and that a
// failed API call leaves everything else untouched.
describe("updatePreferences — topic saves go through the API", () => {
  const API_URL = "http://api.test";
  const originalFetch = globalThis.fetch;
  type Call = { url: string; options: RequestInit };
  const calls: Call[] = [];

  function urlOf(url: string | URL | Request): string {
    if (typeof url === "string") {
      return url;
    }
    return url instanceof URL ? url.toString() : url.url;
  }

  /** `update` answers the topic-update call; every other API path answers 418. */
  function stubApi(update: (options: RequestInit) => Promise<Response>): void {
    vi.stubGlobal(
      "fetch",
      (url: string | URL | Request, options: RequestInit = {}) => {
        const urlStr = urlOf(url);
        const { origin, pathname } = new URL(urlStr);
        if (origin === API_URL) {
          calls.push({ url: urlStr, options });
          return pathname === "/v1/preference-events/update"
            ? update(options)
            : Promise.resolve(new Response("unexpected", { status: 418 }));
        }
        return originalFetch(url as RequestInfo, options);
      }
    );
  }

  const ok = (pendingTopics: string[] = []) =>
    Promise.resolve(
      Response.json({
        success: true,
        pendingTopics,
        subscribed: 0,
        unsubscribed: 0,
      })
    );

  async function tokenFor() {
    return generateUnsubscribeToken(testContact.id, testOrganization.id);
  }

  async function topicRows() {
    return db
      .select({ topicId: contactTopic.topicId, status: contactTopic.status })
      .from(contactTopic)
      .where(eq(contactTopic.contactId, testContact.id));
  }

  async function preferredChannelOf() {
    const [row] = await db
      .select({ preferredChannel: contact.preferredChannel })
      .from(contact)
      .where(eq(contact.id, testContact.id));
    return row?.preferredChannel ?? null;
  }

  beforeEach(async () => {
    calls.length = 0;
    vi.stubEnv("NEXT_PUBLIC_API_URL", API_URL);
    vi.spyOn(logger, "warn");
    vi.spyOn(logger, "error");
    await db
      .update(contact)
      .set({ preferredChannel: null })
      .where(eq(contact.id, testContact.id));
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  afterAll(() => {
    vi.unstubAllGlobals();
  });

  it("sends only the token and the requested subscriptions to the topic update endpoint", async () => {
    stubApi(() => ok());
    const token = await tokenFor();
    const subscriptions = {
      [testRegularTopic.id]: true,
      [testDoubleOptInTopic.id]: false,
    };

    const result = await updatePreferences(
      token,
      testContact.id,
      testOrganization.id,
      subscriptions
    );

    expect(result).toEqual({ success: true, pendingTopics: undefined });
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(`${API_URL}/v1/preference-events/update`);
    expect(calls[0].options.method).toBe("POST");
    expect(JSON.parse(calls[0].options.body as string)).toEqual({
      token,
      subscriptions,
    });
  });

  it("writes no topic rows itself", async () => {
    stubApi(() => ok());
    await db.insert(contactTopic).values({
      contactId: testContact.id,
      topicId: testRegularTopic.id,
      status: "subscribed",
    });
    const token = await tokenFor();

    const result = await updatePreferences(
      token,
      testContact.id,
      testOrganization.id,
      { [testRegularTopic.id]: false, [testDoubleOptInTopic.id]: true }
    );

    expect(result.success).toBe(true);
    expect(await topicRows()).toEqual([
      { topicId: testRegularTopic.id, status: "subscribed" },
    ]);
  });

  it("reports the topics the API left pending", async () => {
    stubApi(() => ok([testDoubleOptInTopic.id]));
    const token = await tokenFor();

    const result = await updatePreferences(
      token,
      testContact.id,
      testOrganization.id,
      { [testDoubleOptInTopic.id]: true }
    );

    expect(result).toEqual({
      success: true,
      pendingTopics: [testDoubleOptInTopic.id],
    });
  });

  it("writes the preferred channel after the API confirmed the topics", async () => {
    stubApi(() => ok());
    const token = await tokenFor();

    const result = await updatePreferences(
      token,
      testContact.id,
      testOrganization.id,
      { [testRegularTopic.id]: true },
      "sms"
    );

    expect(result.success).toBe(true);
    expect(await preferredChannelOf()).toBe("sms");
  });

  it("a request with no topics does not call the API", async () => {
    stubApi(() => ok());
    const token = await tokenFor();

    const result = await updatePreferences(
      token,
      testContact.id,
      testOrganization.id,
      {},
      "email"
    );

    expect(result.success).toBe(true);
    expect(calls).toHaveLength(0);
    expect(await preferredChannelOf()).toBe("email");
  });

  const timeoutError = () =>
    new DOMException(
      "The operation was aborted due to timeout",
      "TimeoutError"
    );

  const failures: { name: string; failure: string; setup: () => void }[] = [
    {
      name: "a 500",
      failure: "status",
      setup: () =>
        stubApi(() => Promise.resolve(new Response("boom", { status: 500 }))),
    },
    {
      name: "a 404",
      failure: "status",
      setup: () =>
        stubApi(() =>
          Promise.resolve(
            Response.json({ error: "Contact not found" }, { status: 404 })
          )
        ),
    },
    {
      name: "a timeout",
      failure: "timeout",
      setup: () => {
        vi.spyOn(AbortSignal, "timeout").mockReturnValueOnce(
          AbortSignal.abort(timeoutError())
        );
        stubApi((options) =>
          options.signal?.aborted ? Promise.reject(options.signal.reason) : ok()
        );
      },
    },
    {
      name: "a network error",
      failure: "network",
      setup: () => stubApi(() => Promise.reject(new TypeError("fetch failed"))),
    },
    {
      name: "a 2xx without success: true",
      failure: "body",
      setup: () => stubApi(() => Promise.resolve(Response.json({ ok: true }))),
    },
  ];

  it.each(failures)(
    "$name: shows the error state, writes no channel and no topics, and logs the failure",
    async ({ failure, setup }) => {
      setup();
      const token = await tokenFor();

      const result = await updatePreferences(
        token,
        testContact.id,
        testOrganization.id,
        { [testRegularTopic.id]: true },
        "sms"
      );

      expect(result).toEqual({
        success: false,
        error: "Failed to update preferences",
      });
      expect(await preferredChannelOf()).toBeNull();
      expect(await topicRows()).toEqual([]);
      const failed = [
        ...vi.mocked(logger.warn).mock.calls,
        ...vi.mocked(logger.error).mock.calls,
      ]
        .map(([obj]) => obj as { op?: unknown; failure?: unknown } | undefined)
        .filter((obj) => obj?.op === "update-topics-api")
        .map((obj) => obj?.failure);
      expect(failed).toEqual([failure]);
    }
  );

  it("NEXT_PUBLIC_API_URL unset: shows the error state, calls no API and writes nothing (no default URL)", async () => {
    vi.stubEnv("NEXT_PUBLIC_API_URL", "");
    stubApi(() => ok());
    const token = await tokenFor();

    const result = await updatePreferences(
      token,
      testContact.id,
      testOrganization.id,
      { [testRegularTopic.id]: true },
      "sms"
    );

    expect(result).toEqual({
      success: false,
      error: "Failed to update preferences",
    });
    expect(calls).toHaveLength(0);
    expect(await preferredChannelOf()).toBeNull();
    expect(await topicRows()).toEqual([]);
  });

  it("a failed API call also leaves SMS consent unwritten", async () => {
    stubApi(() => Promise.resolve(new Response("boom", { status: 500 })));
    await db
      .update(contact)
      .set({ phone: "+15551234567", smsStatus: "pending_consent" })
      .where(eq(contact.id, testContact.id));
    const token = await tokenFor();

    const result = await updatePreferences(
      token,
      testContact.id,
      testOrganization.id,
      { [testRegularTopic.id]: true },
      undefined,
      true
    );

    expect(result.success).toBe(false);
    const [row] = await db
      .select({ smsStatus: contact.smsStatus })
      .from(contact)
      .where(eq(contact.id, testContact.id));
    expect(row.smsStatus).toBe("pending_consent");
    await resetSms({ phone: null, smsStatus: null });
  });

  it("a refused token never reaches the API", async () => {
    stubApi(() => ok());

    const result = await updatePreferences(
      "invalid-token",
      testContact.id,
      testOrganization.id,
      { [testRegularTopic.id]: true }
    );

    expect(result.success).toBe(false);
    expect(calls).toHaveLength(0);
  });

  it("should fail with invalid token", async () => {
    const result = await updatePreferences(
      "invalid-token",
      testContact.id,
      testOrganization.id,
      { [testRegularTopic.id]: true }
    );

    expect(result.success).toBe(false);
    expect(result.error).toContain("Invalid token");
  });

  it("should fail with mismatched contact ID", async () => {
    const token = await generateUnsubscribeToken(
      testContact.id,
      testOrganization.id
    );

    const result = await updatePreferences(
      token,
      "wrong-contact-id",
      testOrganization.id,
      { [testRegularTopic.id]: true }
    );

    expect(result.success).toBe(false);
    expect(result.error).toContain("Invalid token");
  });
});

describe("resendConfirmation", () => {
  it("should resend confirmation for pending subscription", async () => {
    // Create pending subscription
    await db.insert(contactTopic).values({
      contactId: testContact.id,
      topicId: testDoubleOptInTopic.id,
      status: "pending",
      subscribedAt: null,
      confirmedAt: null,
    });

    const token = await generateUnsubscribeToken(
      testContact.id,
      testOrganization.id
    );

    const result = await resendConfirmation(
      token,
      testContact.id,
      testOrganization.id,
      testDoubleOptInTopic.id
    );

    expect(result.success).toBe(true);
  });

  it("should fail for non-pending subscription", async () => {
    // Create active subscription
    await db.insert(contactTopic).values({
      contactId: testContact.id,
      topicId: testDoubleOptInTopic.id,
      status: "subscribed",
      subscribedAt: new Date(),
      confirmedAt: new Date(),
    });

    const token = await generateUnsubscribeToken(
      testContact.id,
      testOrganization.id
    );

    const result = await resendConfirmation(
      token,
      testContact.id,
      testOrganization.id,
      testDoubleOptInTopic.id
    );

    expect(result.success).toBe(false);
    expect(result.error).toContain("No pending subscription");
  });

  it("should fail for topic without double opt-in", async () => {
    // Create pending subscription on regular topic (shouldn't happen normally)
    await db.insert(contactTopic).values({
      contactId: testContact.id,
      topicId: testRegularTopic.id,
      status: "pending",
      subscribedAt: null,
      confirmedAt: null,
    });

    const token = await generateUnsubscribeToken(
      testContact.id,
      testOrganization.id
    );

    const result = await resendConfirmation(
      token,
      testContact.id,
      testOrganization.id,
      testRegularTopic.id
    );

    expect(result.success).toBe(false);
    expect(result.error).toContain("does not require confirmation");
  });

  it("should fail with invalid token", async () => {
    const result = await resendConfirmation(
      "invalid-token",
      testContact.id,
      testOrganization.id,
      testDoubleOptInTopic.id
    );

    expect(result.success).toBe(false);
    expect(result.error).toContain("Invalid token");
  });

  it("should fail for non-existent topic", async () => {
    const token = await generateUnsubscribeToken(
      testContact.id,
      testOrganization.id
    );

    const result = await resendConfirmation(
      token,
      testContact.id,
      testOrganization.id,
      "non-existent-topic"
    );

    expect(result.success).toBe(false);
    expect(result.error).toContain("Topic not found");
  });
});

// Organization isolation test data
const otherOrganization = {
  id: "test-pref-org-other",
  name: "Other Test Org",
  slug: "other-pref-test-org",
  createdAt: new Date(),
  logo: null,
  metadata: null,
};

const otherOrgTopic = {
  id: "test-pref-topic-other-org",
  organizationId: otherOrganization.id,
  name: "Other Org Topic",
  slug: "other-org-topic",
  description: "Topic in a different organization",
  public: true,
  doubleOptIn: false,
  createdAt: new Date(),
  updatedAt: new Date(),
  createdBy: testUser.id,
};

const otherOrgContact = {
  id: "test-pref-contact-other-org",
  organizationId: otherOrganization.id,
  email: "other-subscriber@example.com",
  emailHash: "other-pref-contact-hash",
  status: "active",
  properties: {},
  emailsSent: 0,
  emailsOpened: 0,
  emailsClicked: 0,
  smsSent: 0,
  smsClicked: 0,
  createdAt: new Date(),
  updatedAt: new Date(),
};

describe("Organization isolation", () => {
  beforeAll(async () => {
    // Insert other organization
    await db
      .insert(organization)
      .values(otherOrganization)
      .onConflictDoUpdate({
        target: organization.id,
        set: { name: otherOrganization.name },
      });

    // Insert topic in other org
    await db
      .insert(topic)
      .values(otherOrgTopic)
      .onConflictDoUpdate({
        target: topic.id,
        set: { updatedAt: new Date() },
      });

    // Insert contact in other org
    await db
      .insert(contact)
      .values(otherOrgContact)
      .onConflictDoUpdate({
        target: contact.id,
        set: { updatedAt: new Date() },
      });
  });

  afterAll(async () => {
    await db
      .delete(contactTopic)
      .where(eq(contactTopic.contactId, otherOrgContact.id));
    await db.delete(contact).where(eq(contact.id, otherOrgContact.id));
    await db.delete(topic).where(eq(topic.id, otherOrgTopic.id));
    await db
      .delete(organization)
      .where(eq(organization.id, otherOrganization.id));
  });

  it("should not allow token from one org to modify contact in another org", async () => {
    // Generate token for testContact in testOrganization
    const token = await generateUnsubscribeToken(
      testContact.id,
      testOrganization.id
    );

    // Try to update preferences for a different organization
    const result = await updatePreferences(
      token,
      testContact.id,
      otherOrganization.id, // Different org!
      { [otherOrgTopic.id]: true }
    );

    expect(result.success).toBe(false);
    expect(result.error).toContain("Invalid token");
  });

  it("should not allow contact from one org to use another org's token", async () => {
    // Generate token for otherOrgContact in otherOrganization
    const otherToken = await generateUnsubscribeToken(
      otherOrgContact.id,
      otherOrganization.id
    );

    // Try to use it with testOrganization
    const result = await updatePreferences(
      otherToken,
      otherOrgContact.id,
      testOrganization.id, // Wrong org for this token
      { [testRegularTopic.id]: true }
    );

    expect(result.success).toBe(false);
    expect(result.error).toContain("Invalid token");
  });

  it("should not allow resending confirmation for topic in another org", async () => {
    const token = await generateUnsubscribeToken(
      testContact.id,
      testOrganization.id
    );

    // Try to resend confirmation for a topic in another organization
    const result = await resendConfirmation(
      token,
      testContact.id,
      testOrganization.id,
      otherOrgTopic.id // Topic from other org
    );

    expect(result.success).toBe(false);
    expect(result.error).toContain("Topic not found");
  });
});

// The topic workflow events come from the API, for the rows it changed. No
// action posts to the bare /v1/preference-events path (the old emit route),
// whichever way it runs.
describe("no action calls the old preference-events route", () => {
  const API_URL = "http://api.test";
  const originalFetch = globalThis.fetch;
  const paths: string[] = [];

  function stubApi(unsubscribeAll: () => Promise<Response>): void {
    vi.stubGlobal(
      "fetch",
      (url: string | URL | Request, options?: RequestInit) => {
        const urlStr =
          typeof url === "string"
            ? url
            : url instanceof URL
              ? url.toString()
              : url.url;
        const { origin, pathname } = new URL(urlStr);
        if (origin !== API_URL) {
          return originalFetch(url as RequestInfo, options);
        }
        paths.push(pathname);
        if (pathname === "/v1/preference-events/unsubscribe-all") {
          return unsubscribeAll();
        }
        return Promise.resolve(
          Response.json({
            success: true,
            pendingTopics: [],
            subscribed: 0,
            unsubscribed: 0,
          })
        );
      }
    );
  }

  beforeEach(async () => {
    paths.length = 0;
    vi.stubEnv("NEXT_PUBLIC_API_URL", API_URL);
    await db
      .delete(contactTopic)
      .where(eq(contactTopic.contactId, testContact.id));
    await db.insert(contactTopic).values({
      contactId: testContact.id,
      topicId: testRegularTopic.id,
      status: "subscribed",
    });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it("a topic save posts to the update path only", async () => {
    stubApi(() => Promise.resolve(Response.json({ success: true })));
    const token = await generateUnsubscribeToken(
      testContact.id,
      testOrganization.id
    );

    await updatePreferences(token, testContact.id, testOrganization.id, {
      [testRegularTopic.id]: false,
    });

    expect(paths).toEqual(["/v1/preference-events/update"]);
  });

  it("an unsubscribe-all the API completed posts to the unsubscribe-all path only", async () => {
    stubApi(() => Promise.resolve(Response.json({ success: true })));
    const token = await generateUnsubscribeToken(
      testContact.id,
      testOrganization.id
    );

    await unsubscribeGlobally(token, testContact.id, testOrganization.id);

    expect(paths).toEqual(["/v1/preference-events/unsubscribe-all"]);
  });

  it("the fallback writes the unsubscribe itself and emits nothing", async () => {
    stubApi(() => Promise.resolve(new Response("boom", { status: 500 })));
    const token = await generateUnsubscribeToken(
      testContact.id,
      testOrganization.id
    );

    const result = await unsubscribeGlobally(
      token,
      testContact.id,
      testOrganization.id
    );

    expect(result).toEqual({ success: true });
    expect(paths).toEqual(["/v1/preference-events/unsubscribe-all"]);
    const rows = await db
      .select({ status: contactTopic.status })
      .from(contactTopic)
      .where(eq(contactTopic.contactId, testContact.id));
    expect(rows).toEqual([{ status: "unsubscribed" }]);
    await db
      .update(contact)
      .set({ emailStatus: "active", emailUnsubscribedAt: null })
      .where(eq(contact.id, testContact.id));
  });
});

// Plan 023b: "unsubscribe from all" asks the API to do the write (so it can
// emit contact_updated) and writes locally only when the API does not
// confirm. Each test installs its own fetch stub over the file-level one.
describe("unsubscribeGlobally — API first, local fallback", () => {
  const API_URL = "http://api.test";
  // Another org's topic, for a contact_topic row that points across orgs.
  const foreignOrg = {
    id: "test-pref-org-foreign",
    name: "Preferences Foreign Org",
    slug: "pref-foreign-org",
    createdAt: new Date(),
    logo: null,
    metadata: null,
  };
  const foreignTopic = {
    id: "test-pref-topic-foreign",
    organizationId: foreignOrg.id,
    name: "Foreign Topic",
    slug: "foreign-topic",
    description: "Belongs to another organization",
    public: true,
    doubleOptIn: false,
    createdAt: new Date(),
    updatedAt: new Date(),
    createdBy: testUser.id,
  };
  const originalFetch = globalThis.fetch;
  type Call = { url: string; options: RequestInit };
  const unsubscribeAllCalls: Call[] = [];
  const eventCalls: Call[] = [];
  const otherApiCalls: Call[] = [];

  function urlOf(url: string | URL | Request): string {
    if (typeof url === "string") {
      return url;
    }
    return url instanceof URL ? url.toString() : url.url;
  }

  /** `unsubscribeAll` answers the /unsubscribe-all call; the root path answers 200. */
  function stubApi(
    unsubscribeAll: (options: RequestInit) => Promise<Response>
  ): void {
    vi.stubGlobal(
      "fetch",
      (url: string | URL | Request, options: RequestInit = {}) => {
        const urlStr = urlOf(url);
        // Exact origin and path, not substrings: "http://api.test.example"
        // is another host.
        const { origin, pathname } = new URL(urlStr);
        if (
          origin === API_URL &&
          pathname === "/v1/preference-events/unsubscribe-all"
        ) {
          unsubscribeAllCalls.push({ url: urlStr, options });
          return unsubscribeAll(options);
        }
        // The old emit route: no action calls it any more, so any call here
        // fails the `eventCalls` assertions below.
        if (origin === API_URL && pathname === "/v1/preference-events") {
          eventCalls.push({ url: urlStr, options });
          return Promise.resolve(
            Response.json({ success: true, subscribed: 0, unsubscribed: 0 })
          );
        }
        if (origin === API_URL) {
          otherApiCalls.push({ url: urlStr, options });
          return Promise.resolve(new Response("unexpected", { status: 418 }));
        }
        return originalFetch(url as RequestInfo, options);
      }
    );
  }

  async function seed({
    emailStatus,
    emailUnsubscribedAt,
    regular,
    doubleOptIn,
  }: {
    emailStatus: "active" | "unsubscribed";
    emailUnsubscribedAt: Date | null;
    regular: "subscribed" | "pending" | "unsubscribed";
    doubleOptIn: "subscribed" | "pending" | "unsubscribed";
  }) {
    await db
      .update(contact)
      .set({ emailStatus, emailUnsubscribedAt })
      .where(eq(contact.id, testContact.id));
    await db
      .delete(contactTopic)
      .where(eq(contactTopic.contactId, testContact.id));
    await db.insert(contactTopic).values([
      {
        contactId: testContact.id,
        topicId: testRegularTopic.id,
        status: regular,
        subscribedAt: new Date(),
      },
      {
        contactId: testContact.id,
        topicId: testDoubleOptInTopic.id,
        status: doubleOptIn,
        subscribedAt: new Date(),
      },
    ]);
  }

  async function readContact() {
    const [row] = await db
      .select({
        emailStatus: contact.emailStatus,
        emailUnsubscribedAt: contact.emailUnsubscribedAt,
      })
      .from(contact)
      .where(eq(contact.id, testContact.id));
    return row;
  }

  async function topicStatuses() {
    const rows = await db
      .select({ topicId: contactTopic.topicId, status: contactTopic.status })
      .from(contactTopic)
      .where(eq(contactTopic.contactId, testContact.id));
    return Object.fromEntries(rows.map((r) => [r.topicId, r.status]));
  }

  /** The `failure` of each warn/error log for `op`, in order. */
  function loggedFailures(op = "unsubscribe-all-api"): unknown[] {
    return [
      ...vi.mocked(logger.warn).mock.calls,
      ...vi.mocked(logger.error).mock.calls,
    ]
      .map(([obj]) => obj as { op?: unknown; failure?: unknown } | undefined)
      .filter((obj) => obj?.op === op && obj.failure !== undefined)
      .map((obj) => obj?.failure);
  }

  beforeAll(async () => {
    await db
      .insert(organization)
      .values(foreignOrg)
      .onConflictDoUpdate({
        target: organization.id,
        set: { name: foreignOrg.name },
      });
    await db
      .insert(topic)
      .values(foreignTopic)
      .onConflictDoUpdate({
        target: topic.id,
        set: { updatedAt: new Date() },
      });
  });

  beforeEach(async () => {
    unsubscribeAllCalls.length = 0;
    eventCalls.length = 0;
    otherApiCalls.length = 0;
    vi.stubEnv("NEXT_PUBLIC_API_URL", API_URL);
    vi.spyOn(logger, "warn");
    vi.spyOn(logger, "error");
    // The regular topic is subscribed; the double opt-in one is pending.
    await seed({
      emailStatus: "active",
      emailUnsubscribedAt: null,
      regular: "subscribed",
      doubleOptIn: "pending",
    });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    vi.unstubAllGlobals();
    await db
      .update(contact)
      .set({ emailStatus: "active", emailUnsubscribedAt: null })
      .where(eq(contact.id, testContact.id));
    await db
      .delete(contactTopic)
      .where(eq(contactTopic.topicId, foreignTopic.id));
    await db.delete(topic).where(eq(topic.id, foreignTopic.id));
    await db.delete(organization).where(eq(organization.id, foreignOrg.id));
  });

  it("API success: one unsubscribe-all call with the token, and no local write", async () => {
    stubApi(() => Promise.resolve(Response.json({ success: true })));
    const token = await generateUnsubscribeToken(
      testContact.id,
      testOrganization.id
    );

    const result = await unsubscribeGlobally(
      token,
      testContact.id,
      testOrganization.id
    );

    expect(result).toEqual({ success: true });
    expect(unsubscribeAllCalls).toHaveLength(1);
    expect(unsubscribeAllCalls[0].url).toBe(
      `${API_URL}/v1/preference-events/unsubscribe-all`
    );
    expect(unsubscribeAllCalls[0].options.method).toBe("POST");
    expect(JSON.parse(unsubscribeAllCalls[0].options.body as string)).toEqual({
      token,
    });
    expect(eventCalls).toHaveLength(0);
    expect(otherApiCalls).toHaveLength(0);
    expect((await readContact()).emailStatus).toBe("active");
    expect(await topicStatuses()).toEqual({
      [testRegularTopic.id]: "subscribed",
      [testDoubleOptInTopic.id]: "pending",
    });
    expect(loggedFailures()).toEqual([]);
  });

  const timeoutError = () =>
    new DOMException(
      "The operation was aborted due to timeout",
      "TimeoutError"
    );

  const failures: {
    name: string;
    failure: string;
    attempts: number;
    setup: () => void;
  }[] = [
    {
      name: "a 500",
      failure: "status",
      attempts: 1,
      setup: () =>
        stubApi(() => Promise.resolve(new Response("boom", { status: 500 }))),
    },
    {
      name: "a 404 (the web shipped before the API)",
      failure: "status",
      attempts: 1,
      setup: () =>
        stubApi(() =>
          Promise.resolve(
            Response.json({ error: "NOT_FOUND" }, { status: 404 })
          )
        ),
    },
    {
      name: "a timeout",
      failure: "timeout",
      attempts: 1,
      setup: () => {
        // The action's own AbortSignal.timeout(10s), already fired: no waiting.
        vi.spyOn(AbortSignal, "timeout").mockReturnValueOnce(
          AbortSignal.abort(timeoutError())
        );
        stubApi((options) =>
          options.signal?.aborted
            ? Promise.reject(options.signal.reason)
            : Promise.resolve(Response.json({ success: true }))
        );
      },
    },
    {
      name: "a network error",
      failure: "network",
      attempts: 1,
      setup: () => stubApi(() => Promise.reject(new TypeError("fetch failed"))),
    },
    {
      name: "a 2xx without success: true",
      failure: "body",
      attempts: 1,
      setup: () => stubApi(() => Promise.resolve(Response.json({ ok: true }))),
    },
  ];

  it.each(failures)(
    "$name: writes locally, emits nothing, and logs the failure",
    async ({ failure, attempts, setup }) => {
      setup();
      const token = await generateUnsubscribeToken(
        testContact.id,
        testOrganization.id
      );

      const result = await unsubscribeGlobally(
        token,
        testContact.id,
        testOrganization.id
      );

      expect(result).toEqual({ success: true });
      expect(unsubscribeAllCalls).toHaveLength(attempts);
      const contactRow = await readContact();
      expect(contactRow.emailStatus).toBe("unsubscribed");
      expect(contactRow.emailUnsubscribedAt).toBeInstanceOf(Date);
      expect(await topicStatuses()).toEqual({
        [testRegularTopic.id]: "unsubscribed",
        [testDoubleOptInTopic.id]: "unsubscribed",
      });
      // The fallback emits nothing: the one API call it made is the one that
      // failed, and no other call is made.
      expect(eventCalls).toHaveLength(0);
      expect(otherApiCalls).toHaveLength(0);
      expect(loggedFailures()).toEqual([failure]);
    }
  );

  it("NEXT_PUBLIC_API_URL unset: writes locally and calls no API at all (no default URL)", async () => {
    vi.stubEnv("NEXT_PUBLIC_API_URL", "");
    stubApi(() => Promise.resolve(Response.json({ success: true })));
    const token = await generateUnsubscribeToken(
      testContact.id,
      testOrganization.id
    );

    const result = await unsubscribeGlobally(
      token,
      testContact.id,
      testOrganization.id
    );

    expect(result).toEqual({ success: true });
    const contactRow = await readContact();
    expect(contactRow.emailStatus).toBe("unsubscribed");
    expect(contactRow.emailUnsubscribedAt).toBeInstanceOf(Date);
    expect(await topicStatuses()).toEqual({
      [testRegularTopic.id]: "unsubscribed",
      [testDoubleOptInTopic.id]: "unsubscribed",
    });
    // No call goes anywhere: a self-hosted deployment never sends the token
    // to the Wraps platform.
    expect(unsubscribeAllCalls).toHaveLength(0);
    expect(eventCalls).toHaveLength(0);
    expect(otherApiCalls).toHaveLength(0);
    expect(loggedFailures()).toEqual(["unconfigured"]);
  });

  it("the timeout is 10 seconds", async () => {
    const timeoutSpy = vi
      .spyOn(AbortSignal, "timeout")
      .mockReturnValueOnce(AbortSignal.abort(timeoutError()));
    stubApi((options) =>
      options.signal?.aborted
        ? Promise.reject(options.signal.reason)
        : Promise.resolve(Response.json({ success: true }))
    );
    const token = await generateUnsubscribeToken(
      testContact.id,
      testOrganization.id
    );

    await unsubscribeGlobally(token, testContact.id, testOrganization.id);

    expect(timeoutSpy).toHaveBeenCalledWith(10_000);
    expect(unsubscribeAllCalls[0].options.signal?.aborted).toBe(true);
  });

  it("a fallback after the API already unsubscribed everything emits nothing and keeps emailUnsubscribedAt", async () => {
    const firstUnsubscribedAt = new Date("2026-10-01T12:00:00.000Z");
    await seed({
      emailStatus: "unsubscribed",
      emailUnsubscribedAt: firstUnsubscribedAt,
      regular: "unsubscribed",
      doubleOptIn: "unsubscribed",
    });
    stubApi(() => Promise.resolve(new Response("boom", { status: 500 })));
    const token = await generateUnsubscribeToken(
      testContact.id,
      testOrganization.id
    );

    const result = await unsubscribeGlobally(
      token,
      testContact.id,
      testOrganization.id
    );

    expect(result).toEqual({ success: true });
    expect(eventCalls).toHaveLength(0);
    const contactRow = await readContact();
    expect(contactRow.emailStatus).toBe("unsubscribed");
    expect(contactRow.emailUnsubscribedAt?.toISOString()).toBe(
      firstUnsubscribedAt.toISOString()
    );
  });

  it("a fallback gives an already unsubscribed topic a new unsubscribedAt", async () => {
    stubApi(() => Promise.resolve(new Response("boom", { status: 500 })));
    const past = new Date("2026-01-02T03:04:05.678Z");
    await db
      .update(contactTopic)
      .set({ status: "unsubscribed", unsubscribedAt: past })
      .where(eq(contactTopic.contactId, testContact.id));
    const before = Date.now();

    const result = await unsubscribeGlobally(
      await generateUnsubscribeToken(testContact.id, testOrganization.id),
      testContact.id,
      testOrganization.id
    );

    expect(result).toEqual({ success: true });
    const links = await db
      .select()
      .from(contactTopic)
      .where(eq(contactTopic.contactId, testContact.id));
    expect(links).toHaveLength(2);
    for (const link of links) {
      expect(link.status).toBe("unsubscribed");
      expect(link.unsubscribedAt?.getTime()).toBeGreaterThanOrEqual(before);
    }
  });

  it("a fallback leaves a subscription to another org's topic alone", async () => {
    // Bad data on purpose: contact_topic has no org column, so nothing stops
    // a row for this org's contact pointing at another org's topic.
    await db.insert(contactTopic).values({
      contactId: testContact.id,
      topicId: foreignTopic.id,
      status: "subscribed",
      subscribedAt: new Date(),
    });
    stubApi(() => Promise.resolve(new Response("boom", { status: 500 })));
    const token = await generateUnsubscribeToken(
      testContact.id,
      testOrganization.id
    );

    const result = await unsubscribeGlobally(
      token,
      testContact.id,
      testOrganization.id
    );

    expect(result).toEqual({ success: true });
    expect(await topicStatuses()).toEqual({
      [testRegularTopic.id]: "unsubscribed",
      [testDoubleOptInTopic.id]: "unsubscribed",
      [foreignTopic.id]: "subscribed",
    });
    expect(eventCalls).toHaveLength(0);
  });

  it("a fallback for a token pairing this contact with another org touches none of its rows", async () => {
    stubApi(() => Promise.resolve(new Response("boom", { status: 500 })));
    // contact_topic has no org column: without the org-scoped contact lookup
    // the fallback's topic writes would reach this contact's subscriptions.
    const otherOrgId = "test-pref-org-not-the-owner";
    const token = await generateUnsubscribeToken(testContact.id, otherOrgId);

    const result = await unsubscribeGlobally(token, testContact.id, otherOrgId);

    expect(result).toEqual({ success: true });
    expect(eventCalls).toHaveLength(0);
    expect((await readContact()).emailStatus).toBe("active");
    expect(await topicStatuses()).toEqual({
      [testRegularTopic.id]: "subscribed",
      [testDoubleOptInTopic.id]: "pending",
    });
  });
});

async function resetSms(state: {
  phone: string | null;
  smsStatus: "pending_consent" | "opted_in" | "opted_out" | null;
}) {
  await db
    .update(contact)
    .set({
      phone: state.phone,
      smsStatus: state.smsStatus,
      smsConsentedAt: null,
      smsOptedOutAt: null,
    })
    .where(eq(contact.id, testContact.id));
  await db
    .delete(auditLog)
    .where(eq(auditLog.organizationId, testOrganization.id));
}

describe("updatePreferences — SMS consent", () => {
  afterAll(async () => {
    // Make sure smsEnabled is restored regardless of which test ran last.
    await db
      .update(awsAccount)
      .set({ smsEnabled: true })
      .where(eq(awsAccount.id, testAwsAccount.id));
  });

  it("grants consent", async () => {
    await resetSms({ phone: "+15551234567", smsStatus: "pending_consent" });
    const token = await generateUnsubscribeToken(
      testContact.id,
      testOrganization.id
    );

    const result = await updatePreferences(
      token,
      testContact.id,
      testOrganization.id,
      {},
      undefined,
      true
    );

    expect(result.success).toBe(true);

    const [row] = await db
      .select({
        smsStatus: contact.smsStatus,
        smsConsentedAt: contact.smsConsentedAt,
      })
      .from(contact)
      .where(eq(contact.id, testContact.id))
      .limit(1);

    expect(row.smsStatus).toBe("opted_in");
    expect(row.smsConsentedAt).not.toBeNull();
  });

  it("writes an audit record", async () => {
    await resetSms({ phone: "+15551234567", smsStatus: "pending_consent" });
    const token = await generateUnsubscribeToken(
      testContact.id,
      testOrganization.id
    );

    await updatePreferences(
      token,
      testContact.id,
      testOrganization.id,
      {},
      undefined,
      true
    );

    const rows = await db
      .select()
      .from(auditLog)
      .where(
        and(
          eq(auditLog.organizationId, testOrganization.id),
          eq(auditLog.action, "contact.sms_consent_granted")
        )
      );

    expect(rows).toHaveLength(1);
    const [row] = rows;
    expect(row.userId).toBeNull();
    expect(row.actorEmail).toBe(testContact.email);
    expect(row.resourceId).toBe(testContact.id);
    expect((row.metadata as Record<string, unknown> | null)?.source).toBe(
      "preference_center"
    );
    expect(
      (row.metadata as Record<string, unknown> | null)?.consentText
    ).toBeTruthy();
  });

  it("is idempotent — saving twice writes no extra audit rows", async () => {
    await resetSms({ phone: "+15551234567", smsStatus: "opted_in" });
    const token = await generateUnsubscribeToken(
      testContact.id,
      testOrganization.id
    );

    const result = await updatePreferences(
      token,
      testContact.id,
      testOrganization.id,
      {},
      undefined,
      true
    );

    expect(result.success).toBe(true);

    const rows = await db
      .select()
      .from(auditLog)
      .where(eq(auditLog.organizationId, testOrganization.id));

    expect(rows).toHaveLength(0);
  });

  it("withdraws consent", async () => {
    await resetSms({ phone: "+15551234567", smsStatus: "opted_in" });
    const token = await generateUnsubscribeToken(
      testContact.id,
      testOrganization.id
    );

    const result = await updatePreferences(
      token,
      testContact.id,
      testOrganization.id,
      {},
      undefined,
      false
    );

    expect(result.success).toBe(true);

    const [row] = await db
      .select({
        smsStatus: contact.smsStatus,
        smsOptedOutAt: contact.smsOptedOutAt,
      })
      .from(contact)
      .where(eq(contact.id, testContact.id))
      .limit(1);

    expect(row.smsStatus).toBe("opted_out");
    expect(row.smsOptedOutAt).not.toBeNull();

    const auditRows = await db
      .select()
      .from(auditLog)
      .where(
        and(
          eq(auditLog.organizationId, testOrganization.id),
          eq(auditLog.action, "contact.sms_consent_withdrawn")
        )
      );
    expect(auditRows).toHaveLength(1);
  });

  it("withdrawal is not gated on the org's SMS setup", async () => {
    await resetSms({ phone: "+15551234567", smsStatus: "opted_in" });
    await db
      .update(awsAccount)
      .set({ smsEnabled: false })
      .where(eq(awsAccount.id, testAwsAccount.id));

    try {
      const token = await generateUnsubscribeToken(
        testContact.id,
        testOrganization.id
      );

      const result = await updatePreferences(
        token,
        testContact.id,
        testOrganization.id,
        {},
        undefined,
        false
      );

      expect(result.success).toBe(true);

      const [row] = await db
        .select({ smsStatus: contact.smsStatus })
        .from(contact)
        .where(eq(contact.id, testContact.id))
        .limit(1);

      expect(row.smsStatus).toBe("opted_out");
    } finally {
      await db
        .update(awsAccount)
        .set({ smsEnabled: true })
        .where(eq(awsAccount.id, testAwsAccount.id));
    }
  });

  it("granting is gated on the org's SMS setup", async () => {
    await resetSms({ phone: "+15551234567", smsStatus: "pending_consent" });
    await db
      .update(awsAccount)
      .set({ smsEnabled: false })
      .where(eq(awsAccount.id, testAwsAccount.id));

    try {
      const token = await generateUnsubscribeToken(
        testContact.id,
        testOrganization.id
      );

      const result = await updatePreferences(
        token,
        testContact.id,
        testOrganization.id,
        {},
        undefined,
        true
      );

      expect(result.success).toBe(true);

      const [row] = await db
        .select({ smsStatus: contact.smsStatus })
        .from(contact)
        .where(eq(contact.id, testContact.id))
        .limit(1);

      expect(row.smsStatus).toBe("pending_consent");

      const auditRows = await db
        .select()
        .from(auditLog)
        .where(eq(auditLog.organizationId, testOrganization.id));
      expect(auditRows).toHaveLength(0);
    } finally {
      await db
        .update(awsAccount)
        .set({ smsEnabled: true })
        .where(eq(awsAccount.id, testAwsAccount.id));
    }
  });

  it("re-consent after withdrawal stamps a fresh timestamp", async () => {
    await resetSms({ phone: "+15551234567", smsStatus: "opted_out" });
    const pastDate = new Date("2020-01-01T00:00:00.000Z");
    await db
      .update(contact)
      .set({ smsConsentedAt: pastDate })
      .where(eq(contact.id, testContact.id));

    const token = await generateUnsubscribeToken(
      testContact.id,
      testOrganization.id
    );

    const result = await updatePreferences(
      token,
      testContact.id,
      testOrganization.id,
      {},
      undefined,
      true
    );

    expect(result.success).toBe(true);

    const [row] = await db
      .select({
        smsStatus: contact.smsStatus,
        smsConsentedAt: contact.smsConsentedAt,
      })
      .from(contact)
      .where(eq(contact.id, testContact.id))
      .limit(1);

    expect(row.smsStatus).toBe("opted_in");
    expect(row.smsConsentedAt).not.toBeNull();
    expect((row.smsConsentedAt as Date).getTime()).toBeGreaterThan(
      pastDate.getTime()
    );
  });

  it("no phone, no consent", async () => {
    await resetSms({ phone: null, smsStatus: null });
    const token = await generateUnsubscribeToken(
      testContact.id,
      testOrganization.id
    );

    const result = await updatePreferences(
      token,
      testContact.id,
      testOrganization.id,
      {},
      undefined,
      true
    );

    expect(result.success).toBe(true);

    const [row] = await db
      .select({ smsStatus: contact.smsStatus })
      .from(contact)
      .where(eq(contact.id, testContact.id))
      .limit(1);

    expect(row.smsStatus).toBeNull();

    const auditRows = await db
      .select()
      .from(auditLog)
      .where(eq(auditLog.organizationId, testOrganization.id));
    expect(auditRows).toHaveLength(0);
  });

  it("omitting smsOptIn leaves SMS state untouched", async () => {
    await resetSms({ phone: "+15551234567", smsStatus: "opted_in" });
    const token = await generateUnsubscribeToken(
      testContact.id,
      testOrganization.id
    );

    const result = await updatePreferences(
      token,
      testContact.id,
      testOrganization.id,
      {}
    );

    expect(result.success).toBe(true);

    const [row] = await db
      .select({ smsStatus: contact.smsStatus })
      .from(contact)
      .where(eq(contact.id, testContact.id))
      .limit(1);

    expect(row.smsStatus).toBe("opted_in");

    const auditRows = await db
      .select()
      .from(auditLog)
      .where(eq(auditLog.organizationId, testOrganization.id));
    expect(auditRows).toHaveLength(0);
  });

  it("a bad token still refuses the SMS write", async () => {
    await resetSms({ phone: "+15551234567", smsStatus: "pending_consent" });
    // Token generated for a different contact id
    const badToken = await generateUnsubscribeToken(
      "some-other-contact-id",
      testOrganization.id
    );

    const result = await updatePreferences(
      badToken,
      testContact.id,
      testOrganization.id,
      {},
      undefined,
      true
    );

    expect(result).toEqual({ success: false, error: "Invalid token" });

    const [row] = await db
      .select({ smsStatus: contact.smsStatus })
      .from(contact)
      .where(eq(contact.id, testContact.id))
      .limit(1);

    expect(row.smsStatus).toBe("pending_consent");
  });
});

describe("the actions in an organization with tenants", () => {
  const API_URL = "http://api.test";
  const originalFetch = globalThis.fetch;
  const fixture = createPublicPageFixture();
  let shared: OrganizationWithTenants;
  let organizationId: string;

  beforeAll(async () => {
    shared = await fixture.organizationWithTenants();
    organizationId = shared.own.scope.organizationId;
    await fixture.smsAccount(organizationId);
  });

  afterAll(() => fixture.cleanup());

  beforeEach(() => {
    vi.stubEnv("NEXT_PUBLIC_API_URL", API_URL);
    vi.stubGlobal(
      "fetch",
      (url: string | URL | Request, options?: RequestInit) =>
        new URL(url instanceof Request ? url.url : url).origin === API_URL
          ? Promise.resolve(new Response("boom", { status: 500 }))
          : originalFetch(url, options)
    );
    vi.mocked(determineSubscriptionStatus).mockClear();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  async function readContact(contactId: string) {
    const [row] = await db
      .select()
      .from(contact)
      .where(eq(contact.id, contactId));
    return row;
  }

  it("unsubscribeGlobally unsubscribes the tenant's contact when the API fails", async () => {
    const { a } = shared;
    const contactId = await fixture.contact(a.scope, "leaver", {
      email: "leaver@example.com",
      emailStatus: "active",
    });
    await fixture.link(contactId, a.topic.id, { status: "subscribed" });

    const result = await unsubscribeGlobally(
      await generateUnsubscribeToken(contactId, organizationId),
      contactId,
      organizationId
    );

    expect(result).toEqual({ success: true });
    expect(await readContact(contactId)).toMatchObject({
      emailStatus: "unsubscribed",
      emailUnsubscribedAt: expect.any(Date),
    });
    const links = await db
      .select({ status: contactTopic.status })
      .from(contactTopic)
      .where(eq(contactTopic.contactId, contactId));
    expect(links).toEqual([{ status: "unsubscribed" }]);
  });

  it("updatePreferences changes only the contact in the link", async () => {
    const person = {
      email: "same-person@example.com",
      phone: "+15550001234",
      smsStatus: "pending_consent" as const,
    };
    const contactId = await fixture.contact(shared.a.scope, "sms-a", person);
    const others = [
      await fixture.contact(shared.own.scope, "sms-own", person),
      await fixture.contact(shared.b.scope, "sms-b", person),
    ];
    const othersBefore = await Promise.all(others.map(readContact));
    const token = await generateUnsubscribeToken(contactId, organizationId);

    expect(
      await updatePreferences(token, contactId, organizationId, {}, "sms", true)
    ).toEqual({ success: true });
    expect(await readContact(contactId)).toMatchObject({
      preferredChannel: "sms",
      smsStatus: "opted_in",
      smsConsentedAt: expect.any(Date),
      smsOptedOutAt: null,
    });

    expect(
      await updatePreferences(token, contactId, organizationId, {}, null, false)
    ).toEqual({ success: true });
    expect(await readContact(contactId)).toMatchObject({
      preferredChannel: null,
      smsStatus: "opted_out",
      smsOptedOutAt: expect.any(Date),
    });

    expect(await Promise.all(others.map(readContact))).toEqual(othersBefore);
  });

  it("resendConfirmation sends for the tenant's pending topic", async () => {
    const { a } = shared;
    const contactId = await fixture.contact(a.scope, "resend", {
      email: "resend@example.com",
    });
    await fixture.link(contactId, a.topic.id, { status: "pending" });

    const result = await resendConfirmation(
      await generateUnsubscribeToken(contactId, organizationId),
      contactId,
      organizationId,
      a.topic.id
    );

    expect(result).toEqual({ success: true });
    expect(determineSubscriptionStatus).toHaveBeenCalledTimes(1);
    expect(determineSubscriptionStatus).toHaveBeenCalledWith(
      expect.objectContaining({
        contactId,
        contactEmail: "resend@example.com",
        topicId: a.topic.id,
        topicName: a.topic.name,
      })
    );
  });

  it("resendConfirmation refuses the organization's own topic for a tenant's contact", async () => {
    const contactId = await fixture.contact(shared.a.scope, "resend-own", {
      email: "resend-own@example.com",
    });

    const result = await resendConfirmation(
      await generateUnsubscribeToken(contactId, organizationId),
      contactId,
      organizationId,
      shared.own.topic.id
    );

    expect(result).toEqual({ success: false, error: "Topic not found" });
    expect(determineSubscriptionStatus).not.toHaveBeenCalled();
  });

  it("resendConfirmation finds no contact under another organization", async () => {
    const other = await fixture.organization("other");
    const contactId = await fixture.contact(shared.own.scope, "paired", {
      email: "paired@example.com",
    });

    const result = await resendConfirmation(
      await generateUnsubscribeToken(contactId, other.id),
      contactId,
      other.id,
      shared.own.topic.id
    );

    expect(result).toEqual({
      success: false,
      error: "Contact email not found",
    });
    expect(determineSubscriptionStatus).not.toHaveBeenCalled();
  });
});
