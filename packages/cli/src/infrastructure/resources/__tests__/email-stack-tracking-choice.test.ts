import { ALL_EVENT_TYPES } from "@wraps/core";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Runs the whole deploy path: saved metadata, `buildEmailStackConfig`, then
 * `deployEmailStack`, and reads the event destination that reaches SES. Every
 * command that redeploys from saved metadata (platform connect and
 * disconnect, inbound, reply, agent, upgrade) goes through this helper, so the
 * saved tracking choice has to survive the hand-over in `email-stack.ts`.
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
      arn = "arn:aws:fake";
      dkimSigningAttributes = { apply: (fn: any) => fn({ tokens: [] }) };
      constructor(name: string, args: any) {
        state.created.push({ type, name, args });
        this.configurationSetName = args?.configurationSetName ?? name;
      }
    };
  }
  return {
    getCallerIdentity: vi.fn().mockResolvedValue({ accountId: "123456789012" }),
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

vi.mock("@pulumi/pulumi", () => ({
  all: (v: unknown) => v,
  output: (v: unknown) => v,
}));

vi.mock("../iam.js", () => ({
  createIAMRole: vi.fn().mockResolvedValue({ arn: "arn:role", name: "role" }),
}));
vi.mock("../sqs.js", () => ({
  createSQSResources: vi
    .fn()
    .mockResolvedValue({ queue: { arn: "q", url: "u" }, dlq: { arn: "d" } }),
}));
vi.mock("../eventbridge.js", () => ({
  createEventBridgeResources: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("../dynamodb.js", () => ({ createDynamoDBTables: vi.fn() }));
vi.mock("../lambda.js", () => ({ deployLambdaFunctions: vi.fn() }));

import { buildEmailStackConfig } from "../../../utils/shared/metadata.js";
import { deployEmailStack } from "../../email-stack.js";

function metadataWith(tracking: Record<string, unknown> | undefined) {
  return {
    version: "1.0.0",
    accountId: "123456789012",
    region: "us-east-1",
    provider: "aws",
    timestamp: "2026-11-10T00:00:00.000Z",
    services: {
      email: {
        preset: "production",
        config: {
          domain: "example.com",
          sendingEnabled: true,
          ...(tracking ? { tracking } : {}),
          eventTracking: {
            enabled: true,
            eventBridge: true,
            events: [...ALL_EVENT_TYPES],
            dynamoDBHistory: false,
          },
        },
        deployedAt: "2026-11-10T00:00:00.000Z",
      },
    },
  } as Parameters<typeof buildEmailStackConfig>[0];
}

async function deployedTypes(
  tracking: Record<string, unknown> | undefined
): Promise<string[]> {
  state.created.length = 0;
  await deployEmailStack(
    buildEmailStackConfig(metadataWith(tracking), "us-east-1")
  );
  const dest = state.created.find(
    (r) => r.type === "sesv2.ConfigurationSetEventDestination"
  );
  expect(dest).toBeDefined();
  return dest!.args.eventDestination.matchingEventTypes;
}

const without = (...drop: string[]) =>
  ALL_EVENT_TYPES.filter((type) => !drop.includes(type));

describe("a deploy built from saved metadata keeps the saved tracking choice", () => {
  beforeEach(() => {
    state.created.length = 0;
  });

  it("opens and clicks off: the event destination has no OPEN or CLICK", async () => {
    expect(
      await deployedTypes({ enabled: true, opens: false, clicks: false })
    ).toEqual(without("OPEN", "CLICK"));
  });

  it("tracking disabled: the event destination has no OPEN or CLICK", async () => {
    expect(await deployedTypes({ enabled: false })).toEqual(
      without("OPEN", "CLICK")
    );
  });

  it("no saved choice: every type, in order", async () => {
    expect(await deployedTypes(undefined)).toEqual(ALL_EVENT_TYPES);
  });
});
