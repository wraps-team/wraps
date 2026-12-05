/**
 * `stepUp()`: endpoints under `/api/auth/step-up/*` that re-verify the
 * signed-in user and move `session.verified_at` forward for that session only
 * (`markSessionVerified`). better-auth's own `/verify-password` writes nothing,
 * and `/passkey/verify-authentication` creates a session for whoever owns the
 * passkey, so neither can do this.
 *
 * - `GET /step-up/methods`: which re-verify methods this user has.
 * - `POST /step-up/password`: password, plus a TOTP or backup code when 2FA is on.
 * - `POST /step-up/passkey`: an assertion for a challenge from
 *   `/passkey/generate-authenticate-options`, user verification required.
 * - `POST /step-up/redirect/start` + `GET /step-up/complete`: a social or SSO
 *   sign-in round trip for users with neither. The round trip's sign-in
 *   creates a new, already-stamped session; `complete` moves the user's
 *   active org onto it and deletes the old one.
 *
 * Password and passkey attempts go through the attempt lock (`attempts.ts`).
 */
import type { AuthContext, GenericEndpointContext } from "@better-auth/core";
import { defineErrorCodes } from "@better-auth/core/utils/error-codes";
import { db, eq, session as sessionTable } from "@wraps/db";
import type { BetterAuthPlugin } from "better-auth";
import {
  APIError,
  createAuthEndpoint,
  getIP,
  getSessionFromCtx,
  isAPIError,
  sensitiveSessionMiddleware,
} from "better-auth/api";
import {
  deleteSessionCookie,
  expireCookie,
  setSessionCookie,
} from "better-auth/cookies";
import { generateRandomString } from "better-auth/crypto";
import * as z from "zod";
import {
  beginStepUpAttempt,
  clearStepUpAttempts,
  STEP_UP_ATTEMPT_WINDOW_MS,
} from "./attempts";
import {
  isMember,
  type StepUpAuditAction,
  type StepUpMethod,
  writeStepUpAudit,
} from "./audit";
import { type StepUpPasskeyConfig, verifyPasskeyForUser } from "./passkey";
import { safeReturnTo } from "./return-to";
import {
  backupCodesAfter,
  consumeBackupCode,
  findTwoFactor,
  verifyTotp,
} from "./second-factor";
import { markSessionVerified } from "./session";

export const STEP_UP_ERROR_CODES = defineErrorCodes({
  STEP_UP_FAILED:
    "We couldn't confirm it's you. Check what you entered and try again.",
  STEP_UP_LOCKED: "Too many attempts. Sign out and sign back in to continue.",
  STEP_UP_NOT_AVAILABLE: "That method isn't available for your account.",
  STEP_UP_INVALID_RETURN: "That return address isn't allowed.",
  STEP_UP_SECOND_FACTOR_REQUIRED:
    "Enter a code from your authenticator app or one backup code.",
});

/** The web app's sign-in page (better-auth's `onAPIError.errorURL` is `/auth` too). */
const SIGN_IN_URL = "/auth?mode=signin";
const STEP_UP_COOKIE = "step_up";
const REDIRECT_TTL_MS = 10 * 60 * 1000;
const REDIRECT_PREFIX = "step-up-redirect:";
const COMPLETE_PATH = "/api/auth/step-up/complete";

const RATE_LIMITED_PATHS: ReadonlySet<string> = new Set([
  "/step-up/password",
  "/step-up/passkey",
  "/step-up/redirect/start",
]);

type SignedIn = {
  session: { id: string; token: string; activeOrganizationId?: string | null };
  user: { id: string; email: string; twoFactorEnabled?: boolean | null };
};

type StoredRedirect = {
  userId: string;
  sessionId: string;
  activeOrganizationId: string | null;
  returnTo: string;
  createdAt: string;
};

export type StepUpOptions = {
  /** The same `{ rpID, origin }` our `passkey({...})` gets. */
  passkey: StepUpPasskeyConfig;
};

function requestMeta(ctx: GenericEndpointContext) {
  const headers = ctx.request?.headers ?? ctx.headers;
  return {
    ipAddress: headers ? getIP(headers, ctx.context.options) : null,
    userAgent: headers?.get("user-agent") ?? null,
  };
}

function audit(
  ctx: GenericEndpointContext,
  signedIn: SignedIn,
  action: StepUpAuditAction,
  method: StepUpMethod,
  options: { onceWithinMs?: number } = {}
): Promise<void> {
  return writeStepUpAudit({
    ...options,
    action,
    method,
    userId: signedIn.user.id,
    actorEmail: signedIn.user.email,
    organizationId: signedIn.session.activeOrganizationId,
    sessionId: signedIn.session.id,
    ...requestMeta(ctx),
  });
}

/**
 * Lock, check, then record. Every failure, whatever its cause, is the same
 * `STEP_UP_FAILED`; a success clears the attempts and stamps this session.
 */
async function runAttempt(
  ctx: GenericEndpointContext,
  signedIn: SignedIn,
  method: StepUpMethod,
  check: () => Promise<boolean>
) {
  const { locked } = await beginStepUpAttempt(signedIn.user.id);
  if (locked) {
    // One locked row per lock window, not one per refused request.
    await audit(ctx, signedIn, "auth.step_up.locked", method, {
      onceWithinMs: STEP_UP_ATTEMPT_WINDOW_MS,
    });
    throw APIError.from(
      "TOO_MANY_REQUESTS",
      STEP_UP_ERROR_CODES.STEP_UP_LOCKED
    );
  }
  if (!(await check())) {
    await audit(ctx, signedIn, "auth.step_up.failed", method);
    throw APIError.from("BAD_REQUEST", STEP_UP_ERROR_CODES.STEP_UP_FAILED);
  }
  await clearStepUpAttempts(signedIn.user.id);
  await markSessionVerified(signedIn.session.id);
  await audit(ctx, signedIn, "auth.step_up.verified", method);
  return ctx.json({ verified: true });
}

async function availableMethods(context: AuthContext, userId: string) {
  const [credential, accounts, passkeys] = await Promise.all([
    context.internalAdapter.findCredentialAccount(userId),
    context.internalAdapter.findAccounts(userId),
    context.adapter.count({
      model: "passkey",
      where: [{ field: "userId", value: userId }],
    }),
  ]);
  const configured = new Set(context.socialProviders.map((p) => p.id));
  const providerIds = [...new Set(accounts.map((a) => a.providerId))];
  const social = providerIds.filter((id) => configured.has(id));
  const other = providerIds.filter(
    (id) => id !== "credential" && !configured.has(id)
  );
  const sso =
    other.length > 0
      ? await context.adapter.findOne<{ providerId: string }>({
          model: "ssoProvider",
          where: [{ field: "providerId", value: other, operator: "in" }],
        })
      : null;
  return {
    password: Boolean(credential?.password),
    passkey: passkeys > 0,
    social,
    ssoProviderId: sso?.providerId ?? null,
  };
}

function parseStoredRedirect(value: string): StoredRedirect | null {
  try {
    const parsed = JSON.parse(value) as Partial<StoredRedirect>;
    if (
      typeof parsed.userId === "string" &&
      typeof parsed.sessionId === "string" &&
      typeof parsed.returnTo === "string" &&
      typeof parsed.createdAt === "string"
    ) {
      return {
        userId: parsed.userId,
        sessionId: parsed.sessionId,
        activeOrganizationId: parsed.activeOrganizationId ?? null,
        returnTo: parsed.returnTo,
        createdAt: parsed.createdAt,
      };
    }
  } catch {
    // fall through
  }
  return null;
}

/** `verified_at` is not declared to better-auth, so it is read from the row. */
async function readVerifiedAt(sessionId: string): Promise<Date | null> {
  const [row] = await db
    .select({ verifiedAt: sessionTable.verifiedAt })
    .from(sessionTable)
    .where(eq(sessionTable.id, sessionId))
    .limit(1);
  return row?.verifiedAt ?? null;
}

async function deleteSessionById(context: AuthContext, sessionId: string) {
  const row = await context.adapter.findOne<{ token: string }>({
    model: "session",
    where: [{ field: "id", value: sessionId }],
  });
  if (row) {
    await context.internalAdapter.deleteSession(row.token);
  }
}

export const stepUp = (options: StepUpOptions) =>
  ({
    id: "step-up",
    $ERROR_CODES: STEP_UP_ERROR_CODES,
    rateLimit: [
      {
        pathMatcher: (path: string) => RATE_LIMITED_PATHS.has(path),
        window: 60,
        max: 5,
      },
    ],
    endpoints: {
      stepUpMethods: createAuthEndpoint(
        "/step-up/methods",
        { method: "GET", use: [sensitiveSessionMiddleware] },
        async (ctx) => {
          const signedIn = ctx.context.session as unknown as SignedIn;
          const [methods, verifiedAt] = await Promise.all([
            availableMethods(ctx.context, signedIn.user.id),
            readVerifiedAt(signedIn.session.id),
          ]);
          return ctx.json({
            ...methods,
            twoFactor: signedIn.user.twoFactorEnabled === true,
            verifiedAt: verifiedAt?.toISOString() ?? null,
          });
        }
      ),

      stepUpPassword: createAuthEndpoint(
        "/step-up/password",
        {
          method: "POST",
          use: [sensitiveSessionMiddleware],
          body: z.object({
            password: z.string(),
            code: z.string().optional(),
            backupCode: z.string().optional(),
          }),
        },
        async (ctx) => {
          const signedIn = ctx.context.session as unknown as SignedIn;
          const { code, backupCode } = ctx.body;
          const twoFactorOn = signedIn.user.twoFactorEnabled === true;
          // Asking for the wrong shape isn't a guess, so it isn't counted.
          if (
            twoFactorOn &&
            (code === undefined) === (backupCode === undefined)
          ) {
            throw APIError.from(
              "BAD_REQUEST",
              STEP_UP_ERROR_CODES.STEP_UP_SECOND_FACTOR_REQUIRED
            );
          }
          return runAttempt(ctx, signedIn, "password", async () => {
            let passwordOk = false;
            try {
              // Throws INVALID_PASSWORD (also with no credential account,
              // after hashing a dummy) or PASSWORD_TOO_LONG.
              passwordOk = await ctx.context.password.checkPassword(
                signedIn.user.id,
                ctx
              );
            } catch (error) {
              if (!isAPIError(error)) {
                throw error;
              }
            }
            if (!twoFactorOn) {
              return passwordOk;
            }
            // The second factor is checked even after a wrong password.
            const row = await findTwoFactor(ctx.context, signedIn.user.id);
            if (!row) {
              return false;
            }
            if (code !== undefined) {
              const codeOk = await verifyTotp(ctx.context, row, code);
              return passwordOk && codeOk;
            }
            const remaining = await backupCodesAfter(
              ctx.context,
              row,
              backupCode ?? ""
            );
            // Spend the code only when everything else passed, so a mistyped
            // password doesn't burn it.
            if (!(passwordOk && remaining)) {
              return false;
            }
            return consumeBackupCode(ctx.context, row, remaining);
          });
        }
      ),

      stepUpPasskey: createAuthEndpoint(
        "/step-up/passkey",
        {
          method: "POST",
          use: [sensitiveSessionMiddleware],
          body: z.object({ response: z.record(z.string(), z.unknown()) }),
        },
        async (ctx) => {
          const signedIn = ctx.context.session as unknown as SignedIn;
          return runAttempt(ctx, signedIn, "passkey", () =>
            verifyPasskeyForUser(
              ctx,
              signedIn.user.id,
              ctx.body.response,
              options.passkey
            )
          );
        }
      ),

      stepUpRedirectStart: createAuthEndpoint(
        "/step-up/redirect/start",
        {
          method: "POST",
          use: [sensitiveSessionMiddleware],
          body: z.object({
            provider: z.enum(["google", "github", "sso"]),
            returnTo: z.string(),
          }),
        },
        async (ctx) => {
          const signedIn = ctx.context.session as unknown as SignedIn;
          const returnTo = safeReturnTo(ctx.body.returnTo, ctx.context.baseURL);
          if (!returnTo) {
            throw APIError.from(
              "BAD_REQUEST",
              STEP_UP_ERROR_CODES.STEP_UP_INVALID_RETURN
            );
          }
          const methods = await availableMethods(ctx.context, signedIn.user.id);
          const { provider } = ctx.body;
          const available =
            provider === "sso"
              ? methods.ssoProviderId !== null
              : methods.social.includes(provider);
          if (!available) {
            throw APIError.from(
              "BAD_REQUEST",
              STEP_UP_ERROR_CODES.STEP_UP_NOT_AVAILABLE
            );
          }
          const token = generateRandomString(32);
          const stored: StoredRedirect = {
            userId: signedIn.user.id,
            sessionId: signedIn.session.id,
            activeOrganizationId: signedIn.session.activeOrganizationId ?? null,
            returnTo,
            createdAt: new Date().toISOString(),
          };
          await ctx.context.internalAdapter.createVerificationValue({
            identifier: `${REDIRECT_PREFIX}${token}`,
            value: JSON.stringify(stored),
            expiresAt: new Date(Date.now() + REDIRECT_TTL_MS),
          });
          const cookie = ctx.context.createAuthCookie(STEP_UP_COOKIE);
          await ctx.setSignedCookie(cookie.name, token, ctx.context.secret, {
            ...cookie.attributes,
            maxAge: REDIRECT_TTL_MS / 1000,
          });
          return ctx.json({ callbackURL: COMPLETE_PATH });
        }
      ),

      stepUpComplete: createAuthEndpoint(
        "/step-up/complete",
        { method: "GET" },
        async (ctx) => {
          const cookie = ctx.context.createAuthCookie(STEP_UP_COOKIE);
          const token = await ctx.getSignedCookie(
            cookie.name,
            ctx.context.secret
          );
          const row = token
            ? await ctx.context.internalAdapter.consumeVerificationValue(
                `${REDIRECT_PREFIX}${token}`
              )
            : null;
          expireCookie(ctx, cookie);
          const stored = row ? parseStoredRedirect(row.value) : null;
          const current = await getSessionFromCtx(ctx, {
            disableCookieCache: true,
          });
          if (!(stored && current)) {
            throw ctx.redirect(SIGN_IN_URL);
          }

          // No round trip happened (or it reused this session): nothing to do.
          const isNewSession =
            current.session.id !== stored.sessionId &&
            new Date(current.session.createdAt).getTime() >=
              Date.parse(stored.createdAt);
          if (!isNewSession) {
            throw ctx.redirect(stored.returnTo);
          }

          if (current.user.id !== stored.userId) {
            await ctx.context.internalAdapter.deleteSession(
              current.session.token
            );
            await deleteSessionById(ctx.context, stored.sessionId);
            deleteSessionCookie(ctx);
            const startedBy = await ctx.context.internalAdapter.findUserById(
              stored.userId
            );
            await writeStepUpAudit({
              action: "auth.step_up.failed",
              method: "redirect",
              reason: "different_account",
              userId: stored.userId,
              actorEmail: startedBy?.email ?? null,
              organizationId: stored.activeOrganizationId,
              sessionId: stored.sessionId,
              ...requestMeta(ctx),
            });
            throw ctx.redirect(
              `${SIGN_IN_URL}&error=step_up_different_account`
            );
          }

          // session.create.before reset the new session to the oldest
          // membership; put back the org the user was working in.
          let activeOrganizationId = (current.session as SignedIn["session"])
            .activeOrganizationId;
          if (
            stored.activeOrganizationId &&
            (await isMember(stored.userId, stored.activeOrganizationId))
          ) {
            const updated = await ctx.context.internalAdapter.updateSession(
              current.session.token,
              { activeOrganizationId: stored.activeOrganizationId }
            );
            if (updated) {
              await setSessionCookie(ctx, {
                session: updated,
                user: current.user,
              });
              activeOrganizationId = stored.activeOrganizationId;
            }
          }
          await deleteSessionById(ctx.context, stored.sessionId);
          // Only a sign-in stamps the new session (104's hook). A rotation
          // that happened to land here leaves it stale: not a verification.
          const verifiedAt = await readVerifiedAt(current.session.id);
          const stamped =
            verifiedAt !== null &&
            verifiedAt.getTime() >= Date.parse(stored.createdAt);
          await writeStepUpAudit({
            action: stamped ? "auth.step_up.verified" : "auth.step_up.failed",
            ...(stamped ? {} : { reason: "not_verified" }),
            method: "redirect",
            userId: current.user.id,
            actorEmail: current.user.email,
            organizationId: activeOrganizationId,
            sessionId: current.session.id,
            ...requestMeta(ctx),
          });
          throw ctx.redirect(stored.returnTo);
        }
      ),
    },
  }) satisfies BetterAuthPlugin;
