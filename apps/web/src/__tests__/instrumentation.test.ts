import { beforeEach, describe, expect, it, vi } from "vitest";

const captureRequestError = vi.hoisted(() => vi.fn());
vi.mock("@sentry/nextjs", () => ({ captureRequestError }));

import { parseAndValidateFlightRouterState } from "next/dist/server/app-render/parse-and-validate-flight-router-state";
import { onRequestError } from "../instrumentation";

type Args = Parameters<typeof onRequestError>;

const request: Args[1] = { path: "/", method: "GET", headers: {} };
const context: Args[2] = {
  routerKind: "App Router",
  routePath: "/",
  routeType: "render",
};

/** The error the installed Next throws for this next-router-state-tree header. */
function routerHeaderError(header: string | string[]): unknown {
  try {
    parseAndValidateFlightRouterState(header);
  } catch (error) {
    return error;
  }
  throw new Error("Next accepted the header");
}

describe("onRequestError", () => {
  beforeEach(() => {
    captureRequestError.mockClear();
  });

  it("does not report a malformed router state header", async () => {
    await onRequestError(routerHeaderError("not-json"), request, context);

    expect(captureRequestError).not.toHaveBeenCalled();
  });

  it.each([
    ["an ordinary error", new Error("column does not exist")],
    ["another router header error", routerHeaderError(["a", "b"])],
    [
      "an error that only quotes the message",
      new Error(
        "Render failed: The router state header was sent but could not be parsed."
      ),
    ],
    ["a thrown non-error", "boom"],
  ])("reports %s", async (_name, error) => {
    await onRequestError(error, request, context);

    expect(captureRequestError).toHaveBeenCalledWith(error, request, context);
  });
});
