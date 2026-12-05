import { vi } from "vitest";
import type { StepUpMethods } from "@/lib/step-up-client";

// Kept apart from step-up.tsx: a `vi.mock("@/lib/auth-client")` factory imports
// this file, and step-up.tsx imports the provider, which imports the mocked
// module. Importing it from the factory would wait on itself forever.

/** What `GET /step-up/methods` returns for a password-only account. */
export const PASSWORD_ONLY: StepUpMethods = {
  password: true,
  passkey: false,
  social: [],
  ssoProviderId: null,
  twoFactor: false,
  verifiedAt: null,
};

/**
 * The slice of `authClient` the dialog uses. Spread it into a surface's own
 * `authClient` mock:
 *
 *   vi.mock("@/lib/auth-client", async () => {
 *     const { stepUpAuthClient } = await import("@/__tests__/helpers/step-up-auth-client");
 *     return { authClient: { ...stepUpAuthClient(), deleteUser: vi.fn() } };
 *   });
 */
export function stepUpAuthClient(methods: StepUpMethods = PASSWORD_ONLY) {
  return {
    stepUp: {
      methods: vi.fn().mockResolvedValue({ data: methods, error: null }),
      password: vi.fn().mockResolvedValue({
        data: { verified: true },
        error: null,
      }),
      passkey: vi.fn(),
      redirectStart: vi.fn(),
    },
    $fetch: vi.fn(),
    signIn: { social: vi.fn(), sso: vi.fn() },
    signOut: vi.fn(),
  };
}
