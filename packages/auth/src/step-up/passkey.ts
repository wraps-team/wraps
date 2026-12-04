/**
 * The passkey check for a step-up re-verify. better-auth's
 * `/passkey/verify-authentication` creates a session and finds the passkey by
 * credential id alone (passkey 1.7.16 `index.mjs:545-583`), so this repeats
 * its challenge handling (:538-567) with three changes: the passkey and the
 * challenge must belong to the session's user, user verification is required,
 * and no session is created.
 */
import type { GenericEndpointContext } from "@better-auth/core";
import { base64 } from "@better-auth/utils/base64";
import {
  type AuthenticationResponseJSON,
  type AuthenticatorTransportFuture,
  verifyAuthenticationResponse,
} from "@simplewebauthn/server";

/** Must be the object our `passkey({...})` gets, so both verify the same way. */
export type StepUpPasskeyConfig = {
  rpID: string;
  origin: string | string[];
};

/** The passkey plugin's default challenge cookie (passkey `index.mjs:867`). */
const CHALLENGE_COOKIE = "better-auth-passkey";

type PasskeyRow = {
  id: string;
  userId: string;
  credentialID: string;
  publicKey: string;
  counter: number;
  transports?: string | null;
};

type Challenge = {
  type?: unknown;
  expectedChallenge?: unknown;
  userData?: { id?: unknown };
};

function parseChallenge(value: string): Challenge | null {
  try {
    const parsed: unknown = JSON.parse(value);
    return parsed && typeof parsed === "object" ? (parsed as Challenge) : null;
  } catch {
    return null;
  }
}

/**
 * True only for a valid, user-verified assertion from one of `userId`'s
 * passkeys, answering a challenge issued to `userId`'s session. Consumes the
 * challenge and advances the passkey's counter.
 */
export async function verifyPasskeyForUser(
  ctx: GenericEndpointContext,
  userId: string,
  response: Record<string, unknown>,
  config: StepUpPasskeyConfig
): Promise<boolean> {
  const cookie = ctx.context.createAuthCookie(CHALLENGE_COOKIE);
  const token = await ctx.getSignedCookie(cookie.name, ctx.context.secret);
  if (!token) {
    return false;
  }
  const stored =
    await ctx.context.internalAdapter.consumeVerificationValue(token);
  const challenge = stored ? parseChallenge(stored.value) : null;
  if (
    challenge?.type !== "authentication" ||
    typeof challenge.expectedChallenge !== "string" ||
    challenge.userData?.id !== userId ||
    typeof response.id !== "string"
  ) {
    return false;
  }
  const passkey = await ctx.context.adapter.findOne<PasskeyRow>({
    model: "passkey",
    where: [
      { field: "credentialID", value: response.id },
      { field: "userId", value: userId },
    ],
  });
  if (!passkey) {
    return false;
  }
  let verification: Awaited<ReturnType<typeof verifyAuthenticationResponse>>;
  try {
    verification = await verifyAuthenticationResponse({
      response: response as unknown as AuthenticationResponseJSON,
      expectedChallenge: challenge.expectedChallenge,
      expectedOrigin: config.origin,
      expectedRPID: config.rpID,
      credential: {
        id: passkey.credentialID,
        publicKey: base64.decode(passkey.publicKey),
        counter: passkey.counter,
        transports: passkey.transports?.split(",") as
          | AuthenticatorTransportFuture[]
          | undefined,
      },
      requireUserVerification: true,
    });
  } catch {
    // A malformed, mis-signed, replayed or unverified assertion.
    return false;
  }
  if (!verification.verified) {
    return false;
  }
  await ctx.context.adapter.update({
    model: "passkey",
    where: [{ field: "id", value: passkey.id }],
    update: { counter: verification.authenticationInfo.newCounter },
  });
  return true;
}
