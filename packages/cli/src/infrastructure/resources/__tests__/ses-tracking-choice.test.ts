import { ALL_EVENT_TYPES } from "@wraps/core";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SESEventType } from "../../../types/index.js";

/**
 * The event destination Wraps deploys is what makes SES add the open pixel
 * and rewrite links. These tests read the list that reaches the SES event
 * destination when open or click tracking is turned off.
 * No Pulumi mock harness exists, so `@pulumi/aws` is replaced by recording
 * constructors and the test reads back the arguments.
 */

const state = vi.hoisted(() => ({
  created: [] as Array<{ type: string; name: string; args: any }>,
}));

vi.mock("@aws-sdk/client-sesv2", () => {
  class NotFound extends Error {
    constructor() {
      super("not found");
      this.name = "NotFoundException";
    }
  }
  return {
    SESv2Client: class {
      send() {
        return Promise.reject(new NotFound());
      }
    },
    GetConfigurationSetCommand: class {},
    GetEmailIdentityCommand: class {},
  };
});

vi.mock("@pulumi/aws", () => {
  function recorder(type: string) {
    return class {
      configurationSetName: string;
      dkimSigningAttributes = { apply: (fn: any) => fn({ tokens: [] }) };
      constructor(name: string, args: any) {
        state.created.push({ type, name, args });
        this.configurationSetName = args?.configurationSetName ?? name;
      }
    };
  }
  return {
    cloudwatch: {
      getEventBusOutput: () => ({ arn: "arn:aws:events:::event-bus/default" }),
    },
    sesv2: {
      ConfigurationSet: recorder("sesv2.ConfigurationSet"),
      ConfigurationSetEventDestination: recorder(
        "sesv2.ConfigurationSetEventDestination"
      ),
      EmailIdentity: recorder("sesv2.EmailIdentity"),
      EmailIdentityMailFromAttributes: recorder(
        "sesv2.EmailIdentityMailFromAttributes"
      ),
      DedicatedIpPool: recorder("sesv2.DedicatedIpPool"),
    },
  };
});

import { createSESResources } from "../ses.js";

const without = (...drop: string[]) =>
  ALL_EVENT_TYPES.filter((type) => !drop.includes(type));

async function deployedTypes(config: {
  tracking?: {
    enabled: boolean;
    opens?: boolean;
    clicks?: boolean;
  };
  events?: SESEventType[];
}): Promise<string[]> {
  state.created.length = 0;
  await createSESResources({
    region: "us-east-1",
    trackingConfig: config.tracking,
    eventTypes: config.events,
    eventTrackingEnabled: true,
  });
  const dest = state.created.find(
    (r) => r.type === "sesv2.ConfigurationSetEventDestination"
  );
  expect(dest).toBeDefined();
  return dest!.args.eventDestination.matchingEventTypes;
}

describe("createSESResources: the tracking choice reaches the SES event destination", () => {
  beforeEach(() => {
    state.created.length = 0;
  });

  it("drops OPEN and CLICK when both are off, keeping the other eight", async () => {
    const types = await deployedTypes({
      tracking: { enabled: true, opens: false, clicks: false },
      events: [...ALL_EVENT_TYPES],
    });
    expect(types).toEqual(without("OPEN", "CLICK"));
    expect(types).toHaveLength(8);
  });

  it("drops OPEN and CLICK on a second deploy from the saved metadata", async () => {
    const saved = JSON.parse(
      JSON.stringify({
        tracking: { enabled: true, opens: false, clicks: false },
        eventTracking: { enabled: true, events: [...ALL_EVENT_TYPES] },
      })
    );
    const types = await deployedTypes({
      tracking: saved.tracking,
      events: saved.eventTracking.events,
    });
    expect(types).toEqual(without("OPEN", "CLICK"));
  });

  it("drops only OPEN when only opens is off", async () => {
    const types = await deployedTypes({
      tracking: { enabled: true, opens: false, clicks: true },
      events: [...ALL_EVENT_TYPES],
    });
    expect(types).toEqual(without("OPEN"));
  });

  it("drops only CLICK when only clicks is off", async () => {
    const types = await deployedTypes({
      tracking: { enabled: true, opens: true, clicks: false },
      events: [...ALL_EVENT_TYPES],
    });
    expect(types).toEqual(without("CLICK"));
  });

  it("drops both when tracking is disabled", async () => {
    const types = await deployedTypes({
      tracking: { enabled: false },
      events: [...ALL_EVENT_TYPES],
    });
    expect(types).toEqual(without("OPEN", "CLICK"));
  });

  it("drops OPEN and CLICK from the default list when no event types are set", async () => {
    const types = await deployedTypes({
      tracking: { enabled: true, opens: false, clicks: false },
    });
    expect(types).toEqual(without("OPEN", "CLICK"));
  });

  it("keeps the full list, in order, with opens and clicks on", async () => {
    const types = await deployedTypes({
      tracking: { enabled: true, opens: true, clicks: true },
      events: [...ALL_EVENT_TYPES],
    });
    expect(types).toEqual(ALL_EVENT_TYPES);
  });

  it("keeps the full list when there is no tracking choice", async () => {
    expect(await deployedTypes({ events: [...ALL_EVENT_TYPES] })).toEqual(
      ALL_EVENT_TYPES
    );
    expect(await deployedTypes({ tracking: { enabled: true } })).toEqual(
      ALL_EVENT_TYPES
    );
  });

  it("applies the saved choice to the event list platform connect writes for someone who had event tracking off", async () => {
    // platform connect sets eventTracking.events to these six types and keeps
    // the rest of the saved config, tracking included.
    const types = await deployedTypes({
      tracking: { enabled: true, opens: false, clicks: false },
      events: ["SEND", "DELIVERY", "OPEN", "CLICK", "BOUNCE", "COMPLAINT"],
    });
    expect(types).toEqual(["SEND", "DELIVERY", "BOUNCE", "COMPLAINT"]);
  });

  it("keeps BOUNCE and COMPLAINT when everything else is off", async () => {
    const types = await deployedTypes({
      tracking: { enabled: false, opens: false, clicks: false },
      events: ["BOUNCE", "COMPLAINT", "OPEN", "CLICK"],
    });
    expect(types).toEqual(["BOUNCE", "COMPLAINT"]);
  });
});
