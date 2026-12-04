/**
 * Over https, better-auth prefixes its cookies with `__Secure-`, as in
 * production. The 2FA sign-in-mode check must read the prefixed names, or a
 * 2FA sign-in in production would silently start stale. Pins an https base
 * URL so this holds whatever the local env sets.
 */

import { db, user } from "@wraps/db";
import { like } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  cookieNames,
  enrolTotp,
  newestSession,
  signInWithTotp,
  signUp,
} from "./step-up-flows";

vi.mock("@wraps/email", () => ({ getWrapsClient: vi.fn() }));
vi.mock("posthog-node", () => ({ PostHog: vi.fn() }));

const PREFIX = "step-up-secure-test";
const email = `${PREFIX}-${Date.now()}@example.com`;
const password = "a-long-unbreached-test-passphrase-9e4a";

describe("step-up stamping with __Secure- cookies", () => {
  let auth: typeof import("../index").auth;

  beforeAll(async () => {
    vi.stubEnv("BETTER_AUTH_URL", "https://app.wraps.test");
    ({ auth } = await import("../index"));
    await db.delete(user).where(like(user.email, `${PREFIX}-%`));
  }, 60_000);

  afterAll(async () => {
    vi.unstubAllEnvs();
    await db.delete(user).where(like(user.email, `${PREFIX}-%`));
  });

  it("stamps a 2FA sign-in whose cookies carry the __Secure- prefix", async () => {
    const names = await cookieNames(auth);
    expect(names).toEqual({
      twoFactor: "__Secure-better-auth.two_factor",
      sessionToken: "__Secure-better-auth.session_token",
    });
    const { userId, jar } = await signUp(auth, email, password);
    const totpURI = await enrolTotp(auth, jar, password);

    const { afterPassword } = await signInWithTotp(
      auth,
      email,
      password,
      totpURI
    );

    expect(afterPassword.names()).toContain(names.twoFactor);
    const row = await newestSession(userId);
    expect(row.verifiedAt).not.toBeNull();
  });
});
