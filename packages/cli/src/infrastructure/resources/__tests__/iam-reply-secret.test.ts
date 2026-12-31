import { beforeEach, describe, expect, it, vi } from "vitest";
import type { WrapsEmailConfig } from "../../../types/index.js";

/**
 * The runtime role's grant on the reply-threading signing secrets. The SDK
 * reads the secret with the caller's role when `send()` gets a
 * `conversationId`.
 */

const created = vi.hoisted(
  () => [] as Array<{ type: string; name: string; args: { policy?: string } }>
);

vi.mock("@pulumi/aws", () => {
  function recorder(type: string) {
    return class {
      name: string;
      constructor(name: string, args: { name?: string; policy?: string }) {
        created.push({ type, name, args });
        this.name = args.name ?? name;
      }
    };
  }
  return {
    iam: {
      Role: recorder("iam.Role"),
      RolePolicy: recorder("iam.RolePolicy"),
    },
  };
});

vi.mock("@pulumi/pulumi", () => ({
  output: (v: unknown) => v,
  Output: { isInstance: () => false },
}));

vi.mock("@aws-sdk/client-iam", () => ({
  IAMClient: class {
    send() {
      return Promise.reject(
        Object.assign(new Error("not found"), { name: "NoSuchEntityException" })
      );
    }
  },
  GetRoleCommand: class {},
}));

import { createIAMRole } from "../iam.js";

const INBOUND = {
  enabled: true,
  subdomain: "inbound",
  receivingDomain: "inbound.example.com",
} as const;

async function ssmStatements(emailConfig: Partial<WrapsEmailConfig>) {
  await createIAMRole({
    provider: "aws",
    emailConfig: { domain: "example.com", ...emailConfig } as WrapsEmailConfig,
  });
  const policies = created.filter((c) => c.type === "iam.RolePolicy");
  expect(policies.map((p) => p.name)).toEqual(["wraps-email-policy"]);
  const { Statement } = JSON.parse(policies[0].args.policy ?? "") as {
    Statement: Array<{ Effect: string; Action: string[]; Resource: unknown }>;
  };
  expect(Statement.length).toBeGreaterThan(0);
  return Statement.filter((s) =>
    [s.Action].flat().some((action) => action.startsWith("ssm:"))
  );
}

describe("wraps-email-role grant on the reply-threading secret", () => {
  beforeEach(() => {
    created.length = 0;
  });

  it("grants only ssm:GetParameter on the reply-secret path with inbound and a reply domain", async () => {
    expect(
      await ssmStatements({
        inbound: INBOUND,
        replyThreading: { enabled: true, domains: [{ domain: "example.com" }] },
      })
    ).toEqual([
      {
        Effect: "Allow",
        Action: ["ssm:GetParameter"],
        Resource: "arn:aws:ssm:*:*:parameter/wraps/email/reply-secret/*",
      },
    ]);
  });

  it.each<[string, Partial<WrapsEmailConfig>]>([
    ["reply threading was never set up", { inbound: INBOUND }],
    [
      "no reply domain is listed",
      { inbound: INBOUND, replyThreading: { enabled: true, domains: [] } },
    ],
    [
      "reply threading is disabled",
      {
        inbound: INBOUND,
        replyThreading: {
          enabled: false,
          domains: [{ domain: "example.com" }],
        },
      },
    ],
    [
      "inbound is off",
      {
        inbound: { ...INBOUND, enabled: false },
        replyThreading: { enabled: true, domains: [{ domain: "example.com" }] },
      },
    ],
  ])("has no ssm: action when %s", async (_label, emailConfig) => {
    expect(await ssmStatements(emailConfig)).toEqual([]);
  });
});
