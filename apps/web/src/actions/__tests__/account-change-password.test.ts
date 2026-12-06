/**
 * A password change from the dashboard signs out the user's other sessions:
 * `changePasswordAction` asks better-auth to revoke them. better-auth deletes
 * the sessions and issues the caller a new one when `revokeOtherSessions` is
 * set, so this checks the action passes it.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import { changePasswordAction } from "../account";

const { changePassword } = vi.hoisted(() => ({
  changePassword: vi.fn(async (_input: unknown) => ({
    token: "new-session-token",
    user: { id: "change-password-user" },
  })),
}));

vi.mock("@wraps/auth", () => ({
  auth: {
    api: {
      getSession: vi.fn(async () => ({
        user: { id: "change-password-user", email: "u@example.com" },
        session: { id: "change-password-session" },
      })),
      changePassword,
    },
  },
}));
vi.mock("next/headers", () => ({ headers: () => new Headers() }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

function form(values: Record<string, string>): FormData {
  const data = new FormData();
  for (const [key, value] of Object.entries(values)) {
    data.set(key, value);
  }
  return data;
}

describe("changePasswordAction", () => {
  beforeEach(() => {
    changePassword.mockClear();
  });

  it("signs out the user's other sessions", async () => {
    const result = await changePasswordAction(
      undefined,
      form({
        currentPassword: "the-current-passphrase",
        newPassword: "a-brand-new-passphrase",
        confirmPassword: "a-brand-new-passphrase",
      })
    );

    expect(result).toMatchObject({ success: true });
    expect(changePassword).toHaveBeenCalledTimes(1);
    expect(changePassword.mock.calls[0]?.[0]).toMatchObject({
      body: {
        currentPassword: "the-current-passphrase",
        newPassword: "a-brand-new-passphrase",
        revokeOtherSessions: true,
      },
    });
  });
});
