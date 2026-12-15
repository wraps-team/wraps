/**
 * Realtime connect tickets: short-lived HS256 JWTs the API mints after its
 * gates (rollout, permission, org-owned template) and the WebSocket `$connect`
 * handler verifies. The ticket carries everything `$connect` needs, so the
 * socket handlers never touch the database.
 *
 * The secret is REALTIME_TICKET_SECRET. Unset, or under 32 characters, means
 * realtime is off: there is no dev fallback key.
 */
import { randomBytes } from "node:crypto";
import { errors, type JWTPayload, jwtVerify, SignJWT } from "jose";

export const TICKET_AUDIENCE = "wraps-realtime";
const TICKET_TTL_SECONDS = 60;
const MIN_SECRET_LENGTH = 32;
const CLOCK_SKEW_SECONDS = 5;

/** 128 random bits, base64url without padding. */
const JTI_PATTERN = /^[A-Za-z0-9_-]{22}$/;

export type TicketClaims = {
  /** Organization id. */
  org: string;
  /** The session's user id, or `key:<apiKeyId>` for an API key. */
  user: string;
  /** Template id. */
  tpl: string;
  /** Single-use id. */
  jti: string;
};

/** The ticket secret, or null when realtime is off (unset or too short). */
export function ticketSecret(value: string | undefined): Uint8Array | null {
  if (!value || value.length < MIN_SECRET_LENGTH) {
    return null;
  }
  return new TextEncoder().encode(value);
}

export function newJti(): string {
  return randomBytes(16).toString("base64url");
}

/** `now` is epoch seconds. Returns the token and its `exp` (epoch seconds). */
export async function mintTicket(
  claims: Omit<TicketClaims, "jti"> & { jti?: string },
  secret: Uint8Array,
  now: number
): Promise<{ ticket: string; exp: number; jti: string }> {
  const jti = claims.jti ?? newJti();
  const exp = now + TICKET_TTL_SECONDS;
  const ticket = await new SignJWT({
    org: claims.org,
    user: claims.user,
    tpl: claims.tpl,
  })
    .setProtectedHeader({ alg: "HS256" })
    .setAudience(TICKET_AUDIENCE)
    .setJti(jti)
    .setIssuedAt(now)
    .setExpirationTime(exp)
    .sign(secret);
  return { ticket, exp, jti };
}

export type VerifyResult =
  | { ok: true; claims: TicketClaims; exp: number }
  | { ok: false; reason: "expired" | "invalid" | "claims" };

/**
 * Verify a ticket. The algorithm is pinned to HS256, so `alg: none` and any
 * other algorithm are refused. Never throws for a bad token: a tampered or
 * foreign token is caller input, not a server fault.
 */
export async function verifyTicket(
  token: string,
  secret: Uint8Array,
  now: number
): Promise<VerifyResult> {
  let payload: JWTPayload;
  try {
    ({ payload } = await jwtVerify(token, secret, {
      algorithms: ["HS256"],
      audience: TICKET_AUDIENCE,
      clockTolerance: CLOCK_SKEW_SECONDS,
      currentDate: new Date(now * 1000),
      requiredClaims: ["exp", "jti"],
    }));
  } catch (error) {
    if (error instanceof errors.JWTExpired) {
      return { ok: false, reason: "expired" };
    }
    return { ok: false, reason: "invalid" };
  }
  const { org, user, tpl, jti, exp } = payload;
  if (
    typeof org !== "string" ||
    org.length === 0 ||
    typeof user !== "string" ||
    user.length === 0 ||
    typeof tpl !== "string" ||
    tpl.length === 0 ||
    typeof jti !== "string" ||
    !JTI_PATTERN.test(jti) ||
    typeof exp !== "number"
  ) {
    return { ok: false, reason: "claims" };
  }
  return { ok: true, claims: { org, user, tpl, jti }, exp };
}
