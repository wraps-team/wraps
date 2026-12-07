/**
 * Password reset through the real auth handler and test database:
 * - the reset link only redirects to a Wraps origin (`BETTER_AUTH_URL` or
 *   `CORS_ORIGIN`) or a safe relative path, both when the reset is requested
 *   and when the emailed link is followed;
 * - a completed reset signs out every session of the user.
 *
 * Under vitest better-auth skips its own origin check, so the hook in
 * `index.ts` is the only redirect check these requests meet.
 */

import { db, session } from "@wraps/db";
import { verification } from "@wraps/db/schema/auth";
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
import { fixtures } from "./step-up-fixtures";
import { signUp } from "./step-up-flows";

const { sendTemplate } = vi.hoisted(() => ({
  sendTemplate: vi.fn(async (_input: Record<string, unknown>) => ({})),
}));

vi.mock("@wraps/email", () => ({
  getWrapsClient: vi.fn(async () => ({ sendTemplate })),
}));
vi.mock("posthog-node", () => ({ PostHog: vi.fn() }));

const f = fixtures("password-reset-test");
const password = "a-long-unbreached-test-passphrase-5e19";
const newPassword = "another-long-unbreached-passphrase-9b72";
const APP = "https://app.wraps.test";
const IDP_TENANT = "https://acme.eu.auth0.com/p";

let auth: typeof import("../index").auth;
const userIds: string[] = [];

beforeAll(async () => {
  vi.stubEnv("BETTER_AUTH_URL", APP);
  ({ auth } = await import("../index"));
  await f.cleanup();
}, 60_000);

afterAll(async () => {
  vi.unstubAllEnvs();
  if (userIds.length > 0) {
    await db.delete(verification).where(inArray(verification.value, userIds));
  }
  await f.cleanup();
});

beforeEach(() => {
  sendTemplate.mockClear();
});

async function newUser(): Promise<{ userId: string; email: string }> {
  const email = f.email();
  const { userId } = await signUp(auth, email, password);
  userIds.push(userId);
  return { userId, email };
}

function requestReset(body: Record<string, unknown>): Promise<Response> {
  return auth.handler(
    new Request(`${APP}/api/auth/request-password-reset`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    })
  );
}

function followLink(token: string, callbackURL: string): Promise<Response> {
  return auth.handler(
    new Request(
      `${APP}/api/auth/reset-password/${token}?callbackURL=${encodeURIComponent(callbackURL)}`,
      { redirect: "manual" }
    )
  );
}

/** The URLs of the password-reset emails sent since the last clear. */
function resetEmailUrls(): string[] {
  return sendTemplate.mock.calls
    .map(([input]) => input)
    .filter((input) => input.template === "password-reset")
    .map(
      (input) =>
        (input.templateData as { resetPasswordUrl: string }).resetPasswordUrl
    );
}

/** A live reset token for the user, as `/request-password-reset` stores it. */
async function seedResetToken(userId: string): Promise<string> {
  const token = f.id("token");
  await db.insert(verification).values({
    id: f.id("verification"),
    identifier: `reset-password:${token}`,
    value: userId,
    expiresAt: new Date(Date.now() + 60 * 60 * 1000),
    createdAt: new Date(),
    updatedAt: new Date(),
  });
  return token;
}

async function sessionCount(userId: string): Promise<number> {
  const rows = await db
    .select({ id: session.id })
    .from(session)
    .where(eq(session.userId, userId));
  return rows.length;
}

describe("password reset requests only redirect to Wraps origins", () => {
  // gap
  it("refuses a redirectTo on another origin and sends no email", async () => {
    const { email } = await newUser();

    const res = await requestReset({ email, redirectTo: IDP_TENANT });

    expect(res.status).toBe(403);
    expect((await res.json()).code).toBe("INVALID_REDIRECT_URL");
    expect(resetEmailUrls()).toEqual([]);
  });

  // hardening: outside tests better-auth's own check also refuses control
  // characters; the hook refuses them without relying on it.
  it("refuses a relative-looking redirectTo that resolves off-origin", async () => {
    const { email } = await newUser();

    const res = await requestReset({ email, redirectTo: "/\t/evil.example" });

    expect(res.status).toBe(403);
    expect(resetEmailUrls()).toEqual([]);
  });

  // control
  it("accepts a relative redirectTo and emails the link", async () => {
    const { email } = await newUser();

    const res = await requestReset({ email, redirectTo: "/reset-password" });

    expect(res.status).toBe(200);
    const [url] = resetEmailUrls();
    expect(new URL(url ?? "").searchParams.get("callbackURL")).toBe(
      "/reset-password"
    );
  });

  // control
  it("accepts a redirectTo on the dashboard origin", async () => {
    const { email } = await newUser();
    const dashboard = `${process.env.CORS_ORIGIN}/reset-password`;

    const res = await requestReset({ email, redirectTo: dashboard });

    expect(res.status).toBe(200);
    expect(resetEmailUrls()).toHaveLength(1);
  });

  // control: SSO discovery still trusts the IdP hosts.
  it("leaves the IdP hosts trusted for SSO", async () => {
    const ctx = await auth.$context;
    expect(ctx.isTrustedOrigin(IDP_TENANT)).toBe(true);
  });
});

describe("emailed reset links only redirect to Wraps origins", () => {
  // gap
  it("refuses a callbackURL on another origin without handing out the token", async () => {
    const { userId } = await newUser();
    const token = await seedResetToken(userId);

    const res = await followLink(token, IDP_TENANT);

    expect(res.status).toBe(403);
    expect((await res.json()).code).toBe("INVALID_CALLBACK_URL");
    expect(res.headers.get("location") ?? "").not.toContain(token);
  });

  // hardening: the endpoint's query parser also rejects a repeated
  // parameter (400); the hook checks every value without relying on it.
  it("refuses when any callbackURL is on another origin", async () => {
    const { userId } = await newUser();
    const token = await seedResetToken(userId);

    const res = await auth.handler(
      new Request(
        `${APP}/api/auth/reset-password/${token}?callbackURL=${encodeURIComponent("/reset-password")}&callbackURL=${encodeURIComponent(IDP_TENANT)}`,
        { redirect: "manual" }
      )
    );

    expect(res.status).toBe(403);
    expect(res.headers.get("location") ?? "").not.toContain(token);
  });

  // control
  it.each([
    ["a relative path", "/reset-password", `${APP}/reset-password`],
    [
      "the dashboard origin",
      `${process.env.CORS_ORIGIN}/reset-password`,
      `${process.env.CORS_ORIGIN}/reset-password`,
    ],
    ["the auth origin", `${APP}/reset-password`, `${APP}/reset-password`],
  ])("redirects with the token to %s", async (_name, callbackURL, target) => {
    const { userId } = await newUser();
    const token = await seedResetToken(userId);

    const res = await followLink(token, callbackURL);

    expect(res.status).toBe(302);
    const location = new URL(res.headers.get("location") ?? "");
    expect(`${location.origin}${location.pathname}`).toBe(target);
    expect(location.searchParams.get("token")).toBe(token);
  });

  // control: a reset requested without redirectTo emails `callbackURL=`.
  it("lets an empty callbackURL through", async () => {
    const { userId } = await newUser();
    const token = await seedResetToken(userId);

    const res = await followLink(token, "");

    expect(res.status).toBe(302);
  });
});

describe("a password reset signs out every session", () => {
  // gap
  it("deletes all of the user's sessions", async () => {
    const { userId, email } = await newUser();
    await auth.api.signInEmail({ body: { email, password } });
    expect(await sessionCount(userId)).toBe(2);

    await requestReset({ email, redirectTo: "/reset-password" });
    const [url] = resetEmailUrls();
    const token = new URL(url ?? "").pathname.split("/").pop() ?? "";
    const res = await auth.handler(
      new Request(`${APP}/api/auth/reset-password`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ newPassword, token }),
      })
    );

    expect(res.status).toBe(200);
    expect(await sessionCount(userId)).toBe(0);
  });
});
