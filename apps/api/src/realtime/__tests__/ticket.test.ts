import * as jose from "jose";
import { describe, expect, it } from "vitest";
import {
  mintTicket,
  newJti,
  TICKET_AUDIENCE,
  ticketSecret,
  verifyTicket,
} from "../ticket";

const SECRET = ticketSecret("a".repeat(40)) as Uint8Array;
const OTHER = ticketSecret("b".repeat(40)) as Uint8Array;
const NOW = 1_800_000_000;
const CLAIMS = { org: "org_1", user: "user_1", tpl: "tpl_1" };

/** Sign an arbitrary payload with the real key, to test claim checks. */
function signRaw(
  payload: Record<string, unknown>,
  { alg = "HS256", key = SECRET }: { alg?: string; key?: Uint8Array } = {}
) {
  return new jose.SignJWT(payload)
    .setProtectedHeader({ alg })
    .setAudience(TICKET_AUDIENCE)
    .setIssuedAt(NOW)
    .setExpirationTime(NOW + 60)
    .sign(key);
}

describe("realtime tickets", () => {
  it("round-trips the claims, with a 22-character jti and exp 60 s out", async () => {
    const { ticket, exp, jti } = await mintTicket(CLAIMS, SECRET, NOW);
    expect(exp).toBe(NOW + 60);
    expect(jti).toMatch(/^[A-Za-z0-9_-]{22}$/);
    const r = await verifyTicket(ticket, SECRET, NOW + 30);
    expect(r).toEqual({ ok: true, claims: { ...CLAIMS, jti }, exp: NOW + 60 });
  });

  it("rejects an expired ticket, allowing 5 s of clock skew", async () => {
    const { ticket } = await mintTicket(CLAIMS, SECRET, NOW);
    expect((await verifyTicket(ticket, SECRET, NOW + 64)).ok).toBe(true);
    expect(await verifyTicket(ticket, SECRET, NOW + 66)).toEqual({
      ok: false,
      reason: "expired",
    });
  });

  it("rejects the wrong audience", async () => {
    const token = await new jose.SignJWT({ ...CLAIMS })
      .setProtectedHeader({ alg: "HS256" })
      .setAudience("wraps-something-else")
      .setJti(newJti())
      .setExpirationTime(NOW + 60)
      .sign(SECRET);
    expect(await verifyTicket(token, SECRET, NOW)).toEqual({
      ok: false,
      reason: "invalid",
    });
  });

  it("rejects a ticket signed with another key", async () => {
    const { ticket } = await mintTicket(CLAIMS, OTHER, NOW);
    expect(await verifyTicket(ticket, SECRET, NOW)).toEqual({
      ok: false,
      reason: "invalid",
    });
  });

  it("rejects alg none and HS512", async () => {
    const none = new jose.UnsecuredJWT({ ...CLAIMS, jti: newJti() })
      .setAudience(TICKET_AUDIENCE)
      .setExpirationTime(NOW + 60)
      .encode();
    expect((await verifyTicket(none, SECRET, NOW)).ok).toBe(false);
    const hs512 = await signRaw(
      { ...CLAIMS, jti: newJti() },
      { alg: "HS512", key: ticketSecret("c".repeat(64)) as Uint8Array }
    );
    expect((await verifyTicket(hs512, SECRET, NOW)).ok).toBe(false);
    // HS512 signed with the verifier's own key bytes is refused too: only the
    // algorithm pin stands between this token and a valid signature.
    const hs512Same = await signRaw(
      { ...CLAIMS, jti: newJti() },
      { alg: "HS512", key: SECRET }
    );
    expect(await verifyTicket(hs512Same, SECRET, NOW)).toEqual({
      ok: false,
      reason: "invalid",
    });
  });

  it("rejects tampered claims", async () => {
    const { ticket } = await mintTicket(CLAIMS, SECRET, NOW);
    const [header, , signature] = ticket.split(".");
    const forged = Buffer.from(
      JSON.stringify({
        ...CLAIMS,
        org: "org_2",
        aud: TICKET_AUDIENCE,
        exp: NOW + 60,
        jti: newJti(),
      })
    ).toString("base64url");
    expect(
      (await verifyTicket(`${header}.${forged}.${signature}`, SECRET, NOW)).ok
    ).toBe(false);
  });

  it.each([
    ["org", { user: "u", tpl: "t" }],
    ["user", { org: "o", tpl: "t" }],
    ["tpl", { org: "o", user: "u" }],
    ["non-string org", { org: 1, user: "u", tpl: "t" }],
    ["non-string user", { org: "o", user: ["u"], tpl: "t" }],
    ["non-string tpl", { org: "o", user: "u", tpl: { id: "t" } }],
  ])("rejects a missing or non-string %s", async (_name, claims) => {
    const token = await signRaw({ ...claims, jti: newJti() });
    expect(await verifyTicket(token, SECRET, NOW)).toEqual({
      ok: false,
      reason: "claims",
    });
  });

  it.each([
    ["missing", undefined],
    ["non-string", 12_345],
    ["short", "abc"],
    ["23 characters", `${newJti()}A`],
    ["not base64url", "!".repeat(22)],
  ])("rejects a jti that is %s", async (_name, jti) => {
    const token = await signRaw({ ...CLAIMS, jti });
    expect((await verifyTicket(token, SECRET, NOW)).ok).toBe(false);
  });

  it("treats a secret under 32 characters, or none, as unset", () => {
    expect(ticketSecret(undefined)).toBeNull();
    expect(ticketSecret("")).toBeNull();
    expect(ticketSecret("x".repeat(31))).toBeNull();
    expect(ticketSecret("x".repeat(32))).not.toBeNull();
  });
});
