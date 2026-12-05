import type { BetterAuthClientPlugin } from "better-auth/client";

/**
 * Client for the `stepUp()` plugin's endpoints (`packages/auth/src/step-up/
 * plugin.ts`). Hand-typed on purpose: `@wraps/auth` is server-only, and
 * `$InferServerPlugin` would drag it into the client bundle.
 */

export type StepUpMethods = {
  password: boolean;
  passkey: boolean;
  /** Linked social providers that are configured, e.g. `["google"]`. */
  social: string[];
  ssoProviderId: string | null;
  twoFactor: boolean;
  verifiedAt: string | null;
};

export type StepUpPasswordBody = {
  password: string;
  code?: string;
  backupCode?: string;
};

export type StepUpRedirectProvider = "google" | "github" | "sso";

export const stepUpClient = () =>
  ({
    id: "step-up",
    getActions: ($fetch) => ({
      stepUp: {
        methods: () =>
          $fetch<StepUpMethods>("/step-up/methods", {
            method: "GET",
            throw: false,
          }),
        password: (body: StepUpPasswordBody) =>
          $fetch<{ verified: boolean }>("/step-up/password", {
            method: "POST",
            body,
            throw: false,
          }),
        passkey: (response: Record<string, unknown>) =>
          $fetch<{ verified: boolean }>("/step-up/passkey", {
            method: "POST",
            body: { response },
            throw: false,
          }),
        redirectStart: (body: {
          provider: StepUpRedirectProvider;
          returnTo: string;
        }) =>
          $fetch<{ callbackURL: string }>("/step-up/redirect/start", {
            method: "POST",
            body,
            throw: false,
          }),
      },
    }),
  }) satisfies BetterAuthClientPlugin;
