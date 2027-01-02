import * as pulumi from "@pulumi/pulumi";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { applyDefaults } from "../defaults.js";
import { createSESResources } from "./ses.js";

/**
 * Turning open or click tracking off must leave OPEN / CLICK out of the SES
 * event destination. Runs the real resource code against Pulumi's mock
 * runtime and reads the inputs of the event destination.
 */
beforeAll(() => {
  pulumi.runtime.setMocks(
    {
      newResource: (args) => ({
        id: `${args.name}-id`,
        state: args.inputs,
      }),
      call: (args) => args.inputs,
    },
    "test",
    "test",
    false
  );
});

function deployedTypes(args: Record<string, unknown>): Promise<string[]> {
  const config = applyDefaults(args as never);
  const result = createSESResources("test", config, {});
  return new Promise((resolve) => {
    result.eventDestination!.eventDestination.apply((d) => {
      resolve(d.matchingEventTypes as string[]);
      return d;
    });
  });
}

const ALL = [
  "SEND",
  "DELIVERY",
  "OPEN",
  "CLICK",
  "BOUNCE",
  "COMPLAINT",
  "REJECT",
  "RENDERING_FAILURE",
  "DELIVERY_DELAY",
  "SUBSCRIPTION",
];

describe("createSESResources: tracking choice reaches the event destination", () => {
  it("drops OPEN when tracking.opens is false", async () => {
    expect(
      await deployedTypes({
        tracking: { opens: false },
        events: { types: ALL },
      })
    ).toEqual(ALL.filter((t) => t !== "OPEN"));
  });

  it("drops CLICK when tracking.clicks is false", async () => {
    expect(
      await deployedTypes({
        tracking: { clicks: false },
        events: { types: ALL },
      })
    ).toEqual(ALL.filter((t) => t !== "CLICK"));
  });

  it("drops both when tracking.enabled is false", async () => {
    expect(
      await deployedTypes({
        tracking: { enabled: false },
        events: { types: ALL },
      })
    ).toEqual(ALL.filter((t) => t !== "OPEN" && t !== "CLICK"));
  });

  it("keeps every type with opens and clicks on, in order", async () => {
    expect(await deployedTypes({ events: { types: ALL } })).toEqual(ALL);
  });

  it("fails naming both settings when nothing is left", () => {
    expect(() =>
      deployedTypes({ tracking: { opens: false }, events: { types: ["OPEN"] } })
    ).toThrow(/tracking\.opens/);
  });
});

describe("tracking given as an Output", () => {
  it("does not throw, warns once that opens and clicks count as on, and keeps OPEN and CLICK", async () => {
    const warn = vi.spyOn(pulumi.log, "warn").mockImplementation(() => {});
    try {
      const types = await deployedTypes({
        tracking: pulumi.output({ opens: false, clicks: false }),
        events: { types: ALL },
      });
      expect(types).toEqual(ALL);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(String(warn.mock.calls[0][0])).toMatch(
        /tracking.*Output.*(opens|clicks).*on/is
      );
    } finally {
      warn.mockRestore();
    }
  });

  it("does not warn for a plain value", async () => {
    const warn = vi.spyOn(pulumi.log, "warn").mockImplementation(() => {});
    try {
      await deployedTypes({
        tracking: { opens: false },
        events: { types: ALL },
      });
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });
});
