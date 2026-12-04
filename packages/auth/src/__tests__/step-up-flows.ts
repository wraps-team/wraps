/**
 * Shared steps for the step-up stamping tests: a browser-like cookie jar and
 * the TOTP enrolment and 2FA sign-in flows, driven through the real auth
 * instance passed in.
 */

import { base32 } from "@better-auth/utils/base32";
import { createOTP } from "@better-auth/utils/otp";
import { db, session } from "@wraps/db";
import { desc, eq } from "drizzle-orm";

type Auth = typeof import("../index").auth;

// `betterAuth<BetterAuthOptions>` erases plugin endpoint types from `auth.api`.
type TwoFactorApi = {
  enableTwoFactor(input: {
    body: { password: string };
    headers: Headers;
  }): Promise<{ totpURI: string }>;
  verifyTOTP(input: {
    body: { code: string };
    headers: Headers;
    returnHeaders: true;
  }): Promise<{ headers: Headers; response: { token: string } }>;
  verifyTOTP(input: {
    body: { code: string };
    headers: Headers;
  }): Promise<unknown>;
};

export function twoFactorApi(auth: Auth): TwoFactorApi {
  return auth.api as unknown as TwoFactorApi;
}

/** Keeps cookies the way a browser would: an expired Set-Cookie deletes. */
export class CookieJar {
  private readonly cookies = new Map<string, string>();

  absorb(headers: Headers): this {
    for (const line of headers.getSetCookie()) {
      const [pair = "", ...attributes] = line.split(";");
      const eq = pair.indexOf("=");
      const name = pair.slice(0, eq).trim();
      const value = pair.slice(eq + 1).trim();
      const expired = attributes.some((a) => /^\s*max-age=0\s*$/i.test(a));
      if (expired || value === "") {
        this.cookies.delete(name);
      } else {
        this.cookies.set(name, value);
      }
    }
    return this;
  }

  names(): string[] {
    return [...this.cookies.keys()];
  }

  headers(): Headers {
    return new Headers({
      cookie: [...this.cookies].map(([n, v]) => `${n}=${v}`).join("; "),
    });
  }
}

/**
 * The two-factor and session cookie names this auth instance uses: they carry
 * a `__Secure-` prefix when its base URL is https.
 */
export async function cookieNames(
  auth: Auth
): Promise<{ twoFactor: string; sessionToken: string }> {
  const ctx = await auth.$context;
  return {
    twoFactor: ctx.createAuthCookie("two_factor").name,
    sessionToken: ctx.authCookies.sessionToken.name,
  };
}

export type SessionRow = {
  id: string;
  createdAt: Date;
  verifiedAt: Date | null;
};

/** The user's newest session row. */
export async function newestSession(userId: string): Promise<SessionRow> {
  const [row] = await db
    .select({
      id: session.id,
      createdAt: session.createdAt,
      verifiedAt: session.verifiedAt,
    })
    .from(session)
    .where(eq(session.userId, userId))
    .orderBy(desc(session.createdAt))
    .limit(1);
  if (!row) {
    throw new Error(`no session for ${userId}`);
  }
  return row;
}

/** The session row with this token, e.g. the one a verify call returned. */
export async function sessionByToken(token: string): Promise<SessionRow> {
  const [row] = await db
    .select({
      id: session.id,
      createdAt: session.createdAt,
      verifiedAt: session.verifiedAt,
    })
    .from(session)
    .where(eq(session.token, token))
    .limit(1);
  if (!row) {
    throw new Error("no session with that token");
  }
  return row;
}

export async function signUp(
  auth: Auth,
  email: string,
  password: string
): Promise<{ userId: string; jar: CookieJar; token: string }> {
  const { headers, response } = await auth.api.signUpEmail({
    body: { email, password, name: "Step-up Stamp Test" },
    returnHeaders: true,
  });
  if (!response.token) {
    throw new Error("sign-up returned no session token");
  }
  return {
    userId: response.user.id,
    jar: new CookieJar().absorb(headers),
    token: response.token,
  };
}

/** The current TOTP code for the secret in an `otpauth://` URI. */
export async function currentCode(totpURI: string): Promise<string> {
  const encoded = new URL(totpURI).searchParams.get("secret") ?? "";
  const secret = new TextDecoder().decode(base32.decode(encoded));
  return createOTP(secret).totp();
}

/**
 * Enrol TOTP for a signed-in user. Finishing enrolment through
 * `/two-factor/verify-totp` rotates the session (enable mode). Returns the
 * otpauth URI so later sign-ins can compute codes.
 */
export async function enrolTotp(
  auth: Auth,
  jar: CookieJar,
  password: string
): Promise<string> {
  const { totpURI } = await twoFactorApi(auth).enableTwoFactor({
    body: { password },
    headers: jar.headers(),
  });
  const { headers } = await twoFactorApi(auth).verifyTOTP({
    body: { code: await currentCode(totpURI) },
    headers: jar.headers(),
    returnHeaders: true,
  });
  jar.absorb(headers);
  return totpURI;
}

/**
 * Password sign-in for a 2FA user, then `/two-factor/verify-totp` with the
 * two-factor cookie it set (sign-in mode). Returns the jar after each step and
 * the token of the session the verify call issued.
 */
export async function signInWithTotp(
  auth: Auth,
  email: string,
  password: string,
  totpURI: string
): Promise<{
  afterPassword: CookieJar;
  afterTotp: CookieJar;
  /** The session token the verify call returned: the row it created. */
  token: string;
}> {
  const signIn = await auth.api.signInEmail({
    body: { email, password },
    returnHeaders: true,
  });
  const afterPassword = new CookieJar().absorb(signIn.headers);
  const verify = await twoFactorApi(auth).verifyTOTP({
    body: { code: await currentCode(totpURI) },
    headers: afterPassword.headers(),
    returnHeaders: true,
  });
  const afterTotp = new CookieJar()
    .absorb(signIn.headers)
    .absorb(verify.headers);
  return { afterPassword, afterTotp, token: verify.response.token };
}
