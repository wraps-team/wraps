/**
 * `POST /step-up/passkey`, driven through the real auth instance with a
 * software authenticator: a P-256 key whose public half is stored as the
 * passkey row, signing assertions for challenges from better-auth's own
 * `/passkey/generate-authenticate-options`.
 */

import {
  createHash,
  generateKeyPairSync,
  type KeyObject,
  randomBytes,
  sign,
} from "node:crypto";
import { isoBase64URL, isoCBOR } from "@simplewebauthn/server/helpers";
import { db, session } from "@wraps/db";
import { passkey } from "@wraps/db/schema/auth";
import { count, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { requireRecentAuth } from "../step-up/session";
import { fixtures, rejection, stepUpApi } from "./step-up-fixtures";
import { type CookieJar, signUp } from "./step-up-flows";

vi.mock("@wraps/email", () => ({ getWrapsClient: vi.fn() }));
vi.mock("posthog-node", () => ({ PostHog: vi.fn() }));

const f = fixtures("step-up-passkey-test");
const password = "a-long-unbreached-test-passphrase-91fe";
// What index.ts gives passkey() and stepUp().
const rpID = process.env.PASSKEY_RP_ID || "localhost";
const origin = process.env.NEXT_PUBLIC_APP_URL || "http://localhost:3000";

const FLAG_USER_PRESENT = 0x01;
const FLAG_USER_VERIFIED = 0x04;

let auth: typeof import("../index").auth;
let api: ReturnType<typeof stepUpApi>;

beforeAll(async () => {
  ({ auth } = await import("../index"));
  api = stepUpApi(auth);
  await f.cleanup();
}, 60_000);

afterAll(() => f.cleanup());

type Authenticator = { credentialID: string; privateKey: KeyObject };

const sha256 = (data: Uint8Array | string) =>
  createHash("sha256").update(data).digest();

/** Registers a new software passkey for `userId` and returns its key. */
async function addPasskey(userId: string): Promise<Authenticator> {
  const { publicKey, privateKey } = generateKeyPairSync("ec", {
    namedCurve: "P-256",
  });
  const jwk = publicKey.export({ format: "jwk" });
  const cose = isoCBOR.encode(
    new Map<number, number | Uint8Array>([
      [1, 2], // kty: EC2
      [3, -7], // alg: ES256
      [-1, 1], // crv: P-256
      [-2, isoBase64URL.toBuffer(jwk.x ?? "")],
      [-3, isoBase64URL.toBuffer(jwk.y ?? "")],
    ])
  );
  const credentialID = isoBase64URL.fromBuffer(randomBytes(16));
  await db.insert(passkey).values({
    id: f.id("pk"),
    userId,
    publicKey: Buffer.from(cose).toString("base64"),
    credentialID,
    counter: 0,
    deviceType: "singleDevice",
    backedUp: false,
    createdAt: new Date(),
  });
  return { credentialID, privateKey };
}

/** Asks better-auth for a challenge with this session; keeps its cookie. */
async function challengeFor(jar: CookieJar): Promise<string> {
  const { headers, response } = await api.generatePasskeyAuthenticationOptions({
    headers: jar.headers(),
    returnHeaders: true,
  });
  jar.absorb(headers);
  return response.challenge;
}

function assertion(
  authenticator: Authenticator,
  challenge: string,
  { counter, flags }: { counter: number; flags: number }
) {
  const authData = Buffer.concat([
    sha256(rpID),
    Buffer.from([flags]),
    Buffer.from([
      (counter >>> 24) & 0xff,
      (counter >>> 16) & 0xff,
      (counter >>> 8) & 0xff,
      counter & 0xff,
    ]),
  ]);
  const clientDataJSON = Buffer.from(
    JSON.stringify({
      type: "webauthn.get",
      challenge,
      origin,
      crossOrigin: false,
    })
  );
  const signature = sign(
    "sha256",
    Buffer.concat([authData, sha256(clientDataJSON)]),
    authenticator.privateKey
  );
  return {
    id: authenticator.credentialID,
    rawId: authenticator.credentialID,
    type: "public-key",
    clientExtensionResults: {},
    response: {
      authenticatorData: isoBase64URL.fromBuffer(authData),
      clientDataJSON: isoBase64URL.fromBuffer(clientDataJSON),
      signature: isoBase64URL.fromBuffer(signature),
    },
  };
}

async function counterOf(credentialID: string): Promise<number | undefined> {
  const [row] = await db
    .select({ counter: passkey.counter })
    .from(passkey)
    .where(eq(passkey.credentialID, credentialID));
  return row?.counter;
}

async function sessionCount(userId: string): Promise<number> {
  const [row] = await db
    .select({ n: count() })
    .from(session)
    .where(eq(session.userId, userId));
  return row?.n ?? 0;
}

async function staleSessionOf(jar: CookieJar): Promise<string> {
  const s = await auth.api.getSession({ headers: jar.headers() });
  if (!s) {
    throw new Error("jar has no session");
  }
  await db
    .update(session)
    .set({ verifiedAt: null })
    .where(eq(session.id, s.session.id));
  return s.session.id;
}

describe("POST /step-up/passkey", () => {
  it("re-verifies with a user-verified assertion, updates the counter, creates no session", async () => {
    const { userId, jar } = await signUp(auth, f.email(), password);
    const key = await addPasskey(userId);
    const sessionId = await staleSessionOf(jar);
    const sessionsBefore = await sessionCount(userId);
    const challenge = await challengeFor(jar);

    const result = await api.stepUpPasskey({
      body: {
        response: assertion(key, challenge, {
          counter: 7,
          flags: FLAG_USER_PRESENT | FLAG_USER_VERIFIED,
        }),
      },
      headers: jar.headers(),
    });

    expect(result).toEqual({ verified: true });
    expect(await requireRecentAuth(sessionId)).toEqual({ ok: true });
    expect(await counterOf(key.credentialID)).toBe(7);
    expect(await sessionCount(userId)).toBe(sessionsBefore);
  });

  it("refuses an assertion without user verification", async () => {
    const { userId, jar } = await signUp(auth, f.email(), password);
    const key = await addPasskey(userId);
    const sessionId = await staleSessionOf(jar);
    const challenge = await challengeFor(jar);

    expect(
      await rejection(
        api.stepUpPasskey({
          body: {
            response: assertion(key, challenge, {
              counter: 3,
              flags: FLAG_USER_PRESENT,
            }),
          },
          headers: jar.headers(),
        })
      )
    ).toEqual({ code: "STEP_UP_FAILED", status: 400 });
    expect(await requireRecentAuth(sessionId)).toMatchObject({ ok: false });
    expect(await counterOf(key.credentialID)).toBe(0);
  });

  it("refuses another user's passkey, even with a valid signature", async () => {
    const { jar } = await signUp(auth, f.email(), password);
    const sessionId = await staleSessionOf(jar);
    const { userId: otherUserId } = await signUp(auth, f.email(), password);
    const othersKey = await addPasskey(otherUserId);
    const challenge = await challengeFor(jar);

    expect(
      await rejection(
        api.stepUpPasskey({
          body: {
            response: assertion(othersKey, challenge, {
              counter: 1,
              flags: FLAG_USER_PRESENT | FLAG_USER_VERIFIED,
            }),
          },
          headers: jar.headers(),
        })
      )
    ).toEqual({ code: "STEP_UP_FAILED", status: 400 });
    expect(await requireRecentAuth(sessionId)).toMatchObject({ ok: false });
    expect(await counterOf(othersKey.credentialID)).toBe(0);
  });

  it("refuses a challenge issued to another user's session", async () => {
    const { userId, jar } = await signUp(auth, f.email(), password);
    const myKey = await addPasskey(userId);
    const sessionId = await staleSessionOf(jar);
    const { jar: otherJar } = await signUp(auth, f.email(), password);
    // B asks for the challenge; A presents it, with A's own valid passkey.
    const { headers, response } =
      await api.generatePasskeyAuthenticationOptions({
        headers: otherJar.headers(),
        returnHeaders: true,
      });
    jar.absorb(headers);

    expect(
      await rejection(
        api.stepUpPasskey({
          body: {
            response: assertion(myKey, response.challenge, {
              counter: 1,
              flags: FLAG_USER_PRESENT | FLAG_USER_VERIFIED,
            }),
          },
          headers: jar.headers(),
        })
      )
    ).toEqual({ code: "STEP_UP_FAILED", status: 400 });
    expect(await requireRecentAuth(sessionId)).toMatchObject({ ok: false });
    expect(await counterOf(myKey.credentialID)).toBe(0);
  });

  it("refuses a replayed challenge", async () => {
    const { userId, jar } = await signUp(auth, f.email(), password);
    const key = await addPasskey(userId);
    const challenge = await challengeFor(jar);
    const flags = FLAG_USER_PRESENT | FLAG_USER_VERIFIED;

    await api.stepUpPasskey({
      body: { response: assertion(key, challenge, { counter: 1, flags }) },
      headers: jar.headers(),
    });

    expect(
      await rejection(
        api.stepUpPasskey({
          body: { response: assertion(key, challenge, { counter: 2, flags }) },
          headers: jar.headers(),
        })
      )
    ).toEqual({ code: "STEP_UP_FAILED", status: 400 });
  });
});
