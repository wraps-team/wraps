# Wraps Auth (packages/auth)

Better-Auth configuration with Stripe billing, passkeys, 2FA, organizations, and device auth for CLI.

## Critical Rules

### 1. Stripe Plugin Is Conditionally Loaded

The Stripe plugin is only included when `STRIPE_SECRET_KEY` is set. This prevents build failures in environments without Stripe (CI, static generation).

```typescript
// How it works (in index.ts)
const stripeClient = process.env.STRIPE_SECRET_KEY
  ? new Stripe(process.env.STRIPE_SECRET_KEY, { ... })
  : null;

plugins: [
  // ... other plugins always loaded
  ...(stripeClient ? [stripe({ ... })] : []),  // Conditional spread
]
```

Never reference the Stripe plugin unconditionally.

### 2. Use databaseHooks, NOT Response Hooks

Better-Auth's response-level `after` hooks are **skipped for OAuth redirect responses** (Google, GitHub callbacks). Use `databaseHooks` for anything that must run on every signup path.

```typescript
// BAD - skipped for OAuth signups
hooks: {
  after: [{ matcher: (ctx) => ctx.path === "/sign-up", handler: trackSignup }]
}

// GOOD - runs for ALL signup methods
databaseHooks: {
  user: {
    create: {
      after: async (user, context) => { trackSignup(user); }
    }
  }
}
```

### 3. Never Throw from Tracking Code

Tracking/analytics failures must not break the auth flow.

```typescript
// GOOD
try {
  await trackUserSignup(user, attribution);
} catch (error) {
  console.error("Tracking failed:", error);
  // Don't re-throw
}

// ALSO GOOD
await Promise.allSettled([
  trackUserSignup(user),
  capturePostHog(user.id, "user_signed_up", props),
]);
```

### 4. PostHog Host URL Handling

`NEXT_PUBLIC_POSTHOG_HOST` may be `/ingest` (client-side proxy). Server-side code must resolve to the full URL.

```typescript
function getPostHogHost(): string {
  const host = process.env.NEXT_PUBLIC_POSTHOG_HOST;
  if (!host || host.startsWith("/")) return "https://us.i.posthog.com";
  return host;
}
```

### 5. Bumping better-auth (or any @better-auth/* plugin)

The 1.7.1 bump (2026-09-14) added a required `account.issuer` field our Drizzle
schema lacked. Every signup and OAuth sign-in threw inside the adapter for nine
days: typecheck, tests and CI were green, and better-auth swallowed the error.

- `auth-schema-parity.test.ts` fails if the installed version expects any model
  or field the Drizzle schema lacks. Add the columns in `packages/db` and run
  `db:generate` — CI fails a schema change with no migration, because
  self-hosters only get columns through migrations.
- `account-schema-db`, `scim-provisioning-db` and `org-invitation-db` drive
  signup, SCIM and invites through the real adapter. Keep them green.
- Bump every `@better-auth/*` package and the `better-auth` catalog entry to the
  same version, then check `pnpm-workspace.yaml` `overrides:` for pins below
  what the new core requires (zod, `@better-fetch/fetch`, `better-call`).
- Run `pnpm --filter @wraps/web build` before pushing. A dependency ceiling
  shows up only there, never in typecheck or vitest.
- `logger.log` routes better-auth's internally caught errors to Sentry
  (`logAuthEvent`). Do not remove it. It skips a missing state, which only
  `reportAuthResponse` in `apps/web/src/app/api/auth/[...all]/route.ts` reports.

## Architecture

### Plugins
- `nextCookies()` - Next.js cookie handling
- `haveIBeenPwned()` - Password breach detection
- `lastLoginMethod()` - Track last auth method
- `passkey()` - WebAuthn/passkey support
- `twoFactor()` - TOTP 2FA
- `stepUp()` - Step-up re-verify (`src/step-up/plugin.ts`, below)
- `organization()` - Multi-org support
- `bearer()` - Bearer token auth (API clients)
- `deviceAuthorization()` - Device flow for CLI (restricted to `wraps-cli` client)
- `stripe()` - Billing (conditional, see above)

### Database Hooks
| Hook | Purpose |
|------|---------|
| `user.create.after` | Track signup (PostHog + Platform API), parse attribution cookie |
| `session.create.before` | Auto-set `activeOrganizationId` to user's first org |
| `session.create.after` | Stamp `session.verified_at` when the creating path is a sign-in (step-up, below); send login alert SMS for new devices (if enabled) |

### Step-up (`@wraps/auth/step-up/session`)

`session.verified_at` records when a session last proved who the user is; null
means stale. `requireRecentAuth(sessionId)` reads it from the DB and fails
closed (`REAUTH_REQUIRED`) unless it is under 10 minutes old;
`markSessionVerified` moves it forward. The module imports only `@wraps/db`,
so `apps/api` can use it.

- The column is not declared to better-auth (no `additionalFields`).
  `session.create.after` stamps it only for the route templates in
  `SIGN_IN_PATHS`; the 2FA verify paths count only with the two-factor cookie
  and no session cookie. Rotations (`/change-password`, 2FA enable) stay stale.
- A failed stamp is reported and leaves the session stale; it never fails
  sign-in.
- Ship order: the Drizzle adapter selects and returns every declared column, so
  every `createSession` and uncached session read fails with `column
  "verified_at" does not exist` until migration 0103 is applied. Apply 0103 in
  production before the PR adding the column merges or deploys, not only before
  any gate that calls `requireRecentAuth` merges. The column is additive and
  nullable, so applying it first is harmless to current code.

**The better-auth gate** is one top-level `hooks.before` (`stepUpGate` in
`index.ts`) that runs for every endpoint and matches `ctx.path`, the route
template, against `STEP_UP_GATED_PATHS`: `/device/approve`,
`/passkey/generate-register-options`, `/passkey/verify-registration`,
`/two-factor/enable`, `/two-factor/disable`, `/two-factor/get-totp-uri`,
`/two-factor/generate-backup-codes`, `/change-email`, `/link-social`,
`/unlink-account`, `/delete-user`, `/sso/register`, `/list-sessions`. `/list-sessions`
is gated because it returns every active session's token: a stale session could
borrow a fresh sibling's token and pass the step-up checks that read `verified_at`
by session id (`POST /v1/api-keys`, the dashboard actions). On those paths:

- An `Authorization` header gets 403 `BEARER_NOT_ACCEPTED`. The hook runs
  before `bearer()` turns the header into a session cookie, so it cannot see a
  bearer session. The dashboard sends cookies; the CLI calls none of these.
- No session: 401 `UNAUTHORIZED` from the hook. `getSessionFromCtx` turns a failed
  read into null, so returning would let the endpoint re-read and run unchecked.
- A session that is not fresh gets 403 `REAUTH_REQUIRED`.
- Hooks run on `auth.api.*` server calls too, so actions that call these
  endpoints are covered.

`session.freshAge: 0` turns off better-auth's createdAt-based freshness check,
which would refuse passkey register after a step-up on any session over a day
old. The gate covers what it guarded (passkey register, `/unlink-account`,
`/delete-user` without a password, `/list-sessions`).

`disabledPaths` 404s `/organization/invite-member`, `/sso/update-provider`,
`/sso/delete-provider` and `/verify-password` over HTTP; the hook repeats that
for HTTP requests only. Invites go through `apps/web/src/actions/members.ts`
and SSO through `auth.api.registerSSOProvider` and `auth.api.deleteSSOProvider`
(from `apps/web/src/actions/sso.ts`, which revokes the org's SCIM token with
its last provider), which `disabledPaths` does not affect.
`/verify-password` is `scope: "server"`, but better-call routes it over HTTP
anyway (its router skips only `SERVER_ONLY`), which would make it an
unthrottled password oracle for any session cookie. Nothing in the app calls it.

The same hook checks password-reset redirects (`assertResetRedirectAllowed`), on
HTTP requests only: `redirectTo` and every `callbackURL` must be a safe relative
path or the `BETTER_AUTH_URL` / `CORS_ORIGIN` origin, so reset links are not
vetted by `trustedOrigins` alone (which carries the IdP wildcards for SSO discovery).

### SCIM and SSO identity rules

Each org's SCIM directory is one connection, keyed by the org id. The rules,
all in `index.ts` with real-DB tests in `src/__tests__/scim-*-db.test.ts`:

1. **Profile authority.** An org's SCIM links an existing user with `manage`
   (it owns name and email) only when the email is on one of the org's
   verified SSO domains; a link through membership alone is `preserve`.
   (`resolveScimUser`)
2. **Deprovisioning removes membership.** A deactivate or DELETE in an org's
   directory deletes the user's member row in that org only, inside the SCIM
   transaction. The org's last owner is kept and reported as
   `scim-last-owner`. (`reconcileScimMembership`, wired as the SCIM projection)
3. **No writes to departed users.** PATCH, PUT and DELETE on
   `/scim/v2/Users/:userId` answer a SCIM 404 for a linked user who is no
   longer a member of the org, isn't on its verified domain, and belongs to
   another org. (`refuseScimWriteToDepartedUser`, first line of `stepUpGate`)
4. **The connection goes with the org.** Closing or deleting an org retires
   its SCIM connection after the Stripe cancels (`retireScimConnection`).
   Removing the org's last SSO provider revokes its SCIM token, before the
   provider is deleted (`deleteSsoProvider` in `apps/web`).
5. **Linking needs a verified email or domain.** Google and GitHub link onto
   an existing account only when its email is verified (better-auth's
   default). SSO links onto an existing account only for an email on the
   provider's verified domain, with `preserve` (`resolveSsoUser`). Anything
   else redirects with `account_not_linked`.

### Step-up re-verify (`stepUp()` plugin, `src/step-up/plugin.ts`)

Moves `verified_at` forward for the calling session only. better-auth's
`/verify-password` writes nothing and `/passkey/verify-authentication` creates a
session, so neither works for this.

| Endpoint (`/api/auth`) | Does |
|---|---|
| `GET /step-up/methods` | `{ password, passkey, social, ssoProviderId, twoFactor, verifiedAt }` for this user |
| `POST /step-up/password` | `{ password, code?, backupCode? }`. With 2FA on, exactly one of `code`/`backupCode` (else 400 `STEP_UP_SECOND_FACTOR_REQUIRED`, not counted) |
| `POST /step-up/passkey` | `{ response }` answering a challenge from `generate-authenticate-options` with this session. The passkey and the challenge must belong to the user; user verification is required; no session is created |
| `POST /step-up/redirect/start` | `{ provider: "google" \| "github" \| "sso", returnTo }`. Stores the round trip in a `step-up-redirect:<token>` verification row and a signed `step_up` cookie; returns `callbackURL` for `signIn.social`/`signIn.sso` |
| `GET /step-up/complete` | After the round trip: a different account deletes both sessions and redirects to `/auth?mode=signin&error=step_up_different_account`; the same account gets its active org back (membership checked) and the old session is deleted. No new session means nothing changes |

- Error codes (`STEP_UP_ERROR_CODES`): `STEP_UP_FAILED` (400) for every failed
  check, whatever the cause; `STEP_UP_LOCKED` (429); `STEP_UP_NOT_AVAILABLE` and
  `STEP_UP_INVALID_RETURN` (400, redirect start); `STEP_UP_SECOND_FACTOR_REQUIRED`
  (400) when 2FA is on and not exactly one of `code`/`backupCode` was sent, which
  is not counted as an attempt. A backup code is spent only when the password
  also passed, with better-auth's compare-and-swap.
- **Attempt lock** (`attempts.ts`): password and passkey attempts insert a
  `step-up-attempt:<userId>` verification row *before* checking, then count the
  live ones. More than 5 in 15 minutes returns 429 `STEP_UP_LOCKED`; a success
  clears them. Keep the insert-then-count order and keep it out of a
  transaction: that is what holds the limit under concurrency. The plugin
  `rateLimit` rule is best-effort only (in-memory, production only).
- **Audit** (`audit.ts`): `auth.step_up.verified|failed|locked` rows go to the
  session's active org only while the user is still a member; never throws.
  `locked` is written once per 15-minute window: a single
  `INSERT ... WHERE NOT EXISTS` on (org, user, action, created_at), riding
  `audit_log_org_created_idx`. Two truly overlapping requests can both write;
  a user who switches active org mid-window gets a row in each.
- TOTP and backup-code checks are copied from better-auth
  (`second-factor.ts`, which cites the source lines); re-check them on a
  better-auth bump. `passkeyConfig` in `index.ts` feeds both `passkey()` and
  `stepUp()`, so both verify against the same rpID and origin.

### Key Exports
```typescript
import { auth, subscriptionPlans, stripeClient } from "@wraps/auth";
```

This package is server-only — it has no client entrypoint. Client components use
the better-auth React client in `apps/web/src/lib/auth-client.ts`.

## Subscription Plans

Three tiers: `starter`, `growth`, `scale`. Limits use `-1` for unlimited.

```typescript
{
  name: "starter",
  limits: {
    emails: -1,          // Unlimited (they pay AWS)
    awsAccounts: 1,
    aiMessages: 50,
    bulkBatchSize: 100,
    members: -1,         // Unlimited
  }
}
```

## Stripe Webhooks (stripe-webhooks.ts)

| Event | Handler | Action |
|-------|---------|--------|
| `invoice.payment_failed` | `handlePaymentFailed` | Email org admins |
| `checkout.session.completed` | `handleCheckoutCompleted` | Set annual flag, emit `subscription.activated` |
| `customer.subscription.created` | `handleSubscriptionCreated` | Set annual billing flag |
| `customer.subscription.deleted` | `handleSubscriptionDeleted` | Emit `subscription.canceled` |
| `customer.subscription.updated` | `handleSubscriptionUpdated` | Detect upgrade/downgrade, emit event |

All handlers use `getSubscriptionOrgAdmins(query)` to find the subscription, org, and admin members.

A webhook resolves the org by the subscription id the event names, and falls back to the customer only when all of that customer's live rows belong to one org.

Both this fallback and billing authorization read "live" from
`live-subscriptions.ts` (`active`, `trialing`, `past_due`).

### Organization billing (`billing-authorization.ts`)

The plugin runs in organization mode: a new subscription is billed to a
Stripe customer of the org's own (`organization.stripe_customer_id`, not the
unrelated `stripe_organization_id`). `authorizeBillingReference` is its
`authorizeReference`:

- Only owners and admins manage billing.
- Billing portal, cancel, upgrade and restore are refused (403
  `PAYER_MUST_MANAGE_BILLING`) when a customer the request can open also pays
  for another org's live subscription, unless the caller's own
  `user.stripe_customer_id` is that customer.
- An org's paid subscriptions are its live rows that name a Stripe
  subscription or customer (`paidLiveSubscriptions`). An upgrade on an org
  either runs in organization mode (`customerType`, body or query string)
  for an org with none, or names one of them by `subscriptionId`. Organization
  mode for an org that already pays gets 400 `ORGANIZATION_ALREADY_SUBSCRIBED`;
  anything else gets 400 `UPGRADE_TARGET_OUT_OF_DATE` (reload and try again).
  The web picks the target with `getUpgradeTarget`, so the plan changes on the
  subscription's existing customer.
- A checkout can complete on an org's reused free-plan row, which names the
  subscription and no customer. `onSubscriptionComplete` records the customer
  Stripe billed. For the org being acted on, the check reads a missing
  customer from Stripe and saves it before deciding. It does not fill other
  orgs' rows, so the payer check relies on the backfill: no live paid row may
  lack its customer when this ships. `scripts/backfill-subscription-customers.ts` fills the rest
  (dry run by default, `--apply` writes).
- Organization mode adds org hooks: a rename updates the org customer's name
  in Stripe, and delete refuses while the org customer has a subscription that
  isn't canceled (it runs after `cancelOrganizationSubscriptions`). Both are
  no-ops for an org with no org customer.
- Ship order: like `session.verified_at`, every org read selects the declared
  column, so apply the migration adding it in production before the PR that
  declares it merges or deploys. Then run
  `scripts/backfill-subscription-customers.ts` (dry run, then `--apply`) right
  before merge and again right after deploy; the count of live paid rows with
  no customer must be 0 both times, and any row the script skips blocks the
  merge.

### Gotcha: Subscription Race Condition
`customer.subscription.created` fires before better-auth creates the DB record. The handler gracefully handles missing subscriptions — `checkout.session.completed` acts as a fallback.

## Attribution Tracking

Cookie `wraps_attribution` is parsed on signup:
```typescript
{ utm_source, utm_medium, utm_campaign, utm_content, utm_term, ref, referrer, landing_page, timestamp }
```

Signup method is detected from the auth callback path (`/callback/google`, `/callback/github`, etc.).

## Commands

```bash
pnpm --filter @wraps/auth test        # Run tests
pnpm --filter @wraps/auth test:watch   # Watch mode
pnpm --filter @wraps/auth dev          # Stripe webhook listener (forwards to localhost:3000)
```

## How It's Consumed

**apps/web** (API routes):
```typescript
import { auth } from "@wraps/auth";
import { toNextJsHandler } from "better-auth/next-js";
export const { GET, POST } = toNextJsHandler(auth);  // Exposes /api/auth/*
```

**apps/web** (server components/actions):
```typescript
import { auth } from "@wraps/auth";
const session = await auth.api.getSession({ headers: await headers() });
```

**apps/web** (client components) — do NOT import `@wraps/auth` here, it is
server-only. Use the shared better-auth React client:
```typescript
import { authClient } from "@/lib/auth-client";
```
