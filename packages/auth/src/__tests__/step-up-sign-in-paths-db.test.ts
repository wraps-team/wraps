/**
 * `SIGN_IN_PATHS` is a list of better-auth route templates. If a better-auth
 * bump renames one, sign-ins on that route silently start stale, and the
 * table tests in step-up-session-db.test.ts would not notice because they only
 * compare the list with itself. Pin each entry to the live auth instance.
 */

import { describe, expect, it, vi } from "vitest";
import { SIGN_IN_PATHS } from "../step-up/session";

vi.mock("@wraps/email", () => ({ getWrapsClient: vi.fn() }));
vi.mock("posthog-node", () => ({ PostHog: vi.fn() }));

describe("SIGN_IN_PATHS against the real auth instance", () => {
  it("names only paths better-auth registers an endpoint for", async () => {
    const { auth } = await import("../index");
    const registered = new Set(
      Object.values(auth.api as Record<string, { path?: string }>).map(
        (endpoint) => endpoint.path
      )
    );

    // Guard against a vacuous pass: the set must hold real endpoints.
    expect(registered.has("/sign-in/email")).toBe(true);
    expect(SIGN_IN_PATHS.filter((p) => !registered.has(p))).toEqual([]);
  });
});
