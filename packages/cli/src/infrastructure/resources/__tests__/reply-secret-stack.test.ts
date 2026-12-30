import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Pulumi deletes a resource that a deploy no longer declares, and
 * `initialSecret` leaves the saved config after `wraps email reply init`. So
 * every deploy has to declare the secret of every listed domain, with or
 * without an `initialSecret`.
 */

type FakeOutput<T> = {
  __value: T;
  apply<U>(fn: (v: T) => U): FakeOutput<U>;
};

const state = vi.hoisted(() => {
  function makeOutput<T>(value: T): FakeOutput<T> {
    return {
      __value: value,
      apply<U>(fn: (v: T) => U): FakeOutput<U> {
        return makeOutput(fn(value));
      },
    };
  }
  const parameters: Array<{ name: string; args: any; opts?: any }> = [];
  return { makeOutput, parameters };
});

vi.mock("@pulumi/aws", () => {
  function resource(onCreate?: (name: string, args: any, opts?: any) => void) {
    return class {
      name: FakeOutput<string>;
      arn: FakeOutput<string>;
      id: FakeOutput<string>;
      constructor(name: string, args: any, opts?: any) {
        onCreate?.(name, args, opts);
        this.name = state.makeOutput(args?.name ?? name);
        this.id = state.makeOutput(name);
        this.arn = state.makeOutput(`arn:aws:test:::${name}`);
      }
    };
  }
  return {
    getCallerIdentity: vi.fn().mockResolvedValue({ accountId: "123456789012" }),
    iam: {
      Role: resource(),
      RolePolicy: resource(),
      RolePolicyAttachment: resource(),
    },
    lambda: { Function: resource(), Permission: resource() },
    s3: {
      BucketV2: resource(),
      BucketPublicAccessBlock: resource(),
      BucketServerSideEncryptionConfigurationV2: resource(),
      BucketLifecycleConfigurationV2: resource(),
      BucketPolicy: resource(),
      BucketNotification: resource(),
    },
    sqs: { Queue: resource() },
    ssm: {
      Parameter: resource((name, args, opts) =>
        state.parameters.push({ name, args, opts })
      ),
    },
    cloudwatch: {
      EventRule: resource(),
      EventTarget: resource(),
      EventConnection: resource(),
      EventApiDestination: resource(),
    },
  };
});

vi.mock("@pulumi/pulumi", () => ({
  all: (values: unknown[]) =>
    state.makeOutput(
      values.map((v) =>
        v && typeof v === "object" && "__value" in v
          ? (v as FakeOutput<unknown>).__value
          : v
      )
    ),
  output: (v: unknown) => state.makeOutput(v),
  secret: (v: unknown) => state.makeOutput(v),
  asset: { FileArchive: class {} },
}));

vi.mock("../lambda.js", () => ({
  getLambdaCode: vi.fn().mockResolvedValue("/tmp/wraps-test/inbound"),
  deployLambdaFunctions: vi.fn(),
}));

vi.mock("../iam.js", () => ({
  createIAMRole: vi.fn().mockResolvedValue({
    arn: state.makeOutput("arn:aws:iam::123456789012:role/wraps-email-role"),
    name: state.makeOutput("wraps-email-role"),
  }),
}));

import { buildEmailStackConfig } from "../../../utils/shared/metadata.js";
import { deployEmailStack } from "../../email-stack.js";

type ReplyDomain = { domain: string; initialSecret?: string };

/** Deploys from saved metadata and returns the declared SSM parameters. */
async function deploy(domains: ReplyDomain[]) {
  state.parameters.length = 0;
  const metadata = {
    version: "1.0.0",
    accountId: "123456789012",
    region: "us-east-1",
    provider: "aws",
    timestamp: "2026-11-10T00:00:00.000Z",
    services: {
      email: {
        preset: "production",
        deployedAt: "2026-11-10T00:00:00.000Z",
        config: {
          domain: "one.example.com",
          sendingEnabled: true,
          inbound: {
            enabled: true,
            subdomain: "inbound",
            receivingDomain: "inbound.example.com",
            bucketName: "wraps-inbound-123456789012-us-east-1",
          },
          replyThreading: { enabled: true, domains },
        },
      },
    },
  } as Parameters<typeof buildEmailStackConfig>[0];
  await deployEmailStack(buildEmailStackConfig(metadata, "us-east-1"));
  return [...state.parameters];
}

function secretOf(parameter: { args: any }) {
  return JSON.parse((parameter.args.value as FakeOutput<string>).__value) as {
    kid: number;
    current: string;
  };
}

const ONE = { domain: "one.example.com" };
const TWO = { domain: "two.example.com" };

describe("reply-threading secrets across deploys", () => {
  beforeEach(() => {
    state.parameters.length = 0;
  });

  it("declares the secret of every listed domain when none has an initialSecret", async () => {
    const parameters = await deploy([ONE, TWO]);

    expect(parameters.map((p) => [p.name, p.args.name])).toEqual([
      [
        "wraps-email-reply-secret-one-example-com",
        "/wraps/email/reply-secret/one.example.com",
      ],
      [
        "wraps-email-reply-secret-two-example-com",
        "/wraps/email/reply-secret/two.example.com",
      ],
    ]);
    for (const parameter of parameters) {
      expect(parameter.opts).toEqual({ ignoreChanges: ["value"] });
      expect(parameter.args).not.toHaveProperty("overwrite");
    }
  });

  it("stops declaring only the domain that left the list", async () => {
    const parameters = await deploy([TWO]);
    expect(parameters.map((p) => p.name)).toEqual([
      "wraps-email-reply-secret-two-example-com",
    ]);
  });

  it("keeps the other domains' secrets when a new domain brings its initialSecret", async () => {
    const initialSecret = Buffer.alloc(32, 7).toString("base64");
    const parameters = await deploy([ONE, { ...TWO, initialSecret }]);
    expect(parameters).toHaveLength(2);
    expect(secretOf(parameters[1])).toEqual({ kid: 1, current: initialSecret });
  });

  it("generates 32 new random bytes per domain and per run without an initialSecret", async () => {
    const runs = [...(await deploy([ONE, TWO])), ...(await deploy([ONE, TWO]))];
    const secrets = runs.map((p) => secretOf(p).current);

    expect(secrets).toHaveLength(4);
    for (const secret of secrets) {
      expect(Buffer.from(secret, "base64")).toHaveLength(32);
    }
    expect(new Set(secrets).size).toBe(4);
  });
});
