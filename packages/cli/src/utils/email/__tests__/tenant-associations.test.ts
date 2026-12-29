import { ListResourceTenantsCommand, SESv2Client } from "@aws-sdk/client-sesv2";
import * as clack from "@clack/prompts";
import { mockClient } from "aws-sdk-client-mock";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setJsonMode } from "../../shared/json-output.js";
import {
  assertNoTenantAssociations,
  findTenantAssociations,
} from "../tenant-associations.js";

vi.mock("@clack/prompts");

const ses = mockClient(SESv2Client);

const IDENTITY_ARN = "arn:aws:ses:us-east-1:123456789012:identity/example.com";
const CONFIG_SET_ARN =
  "arn:aws:ses:us-east-1:123456789012:configuration-set/wraps-email-example-com";

const target = {
  region: "us-east-1",
  identities: ["example.com"],
  configurationSets: ["wraps-email-example-com"],
};
const identity = {
  accountId: "123456789012",
  userId: "AIDATEST",
  arn: "arn:aws:iam::123456789012:user/test",
};

const find = (overrides: Partial<typeof target> = {}) =>
  findTenantAssociations({
    ...target,
    accountId: "123456789012",
    partition: "aws",
    ...overrides,
  });
const assertNone = (previewOf?: string) =>
  assertNoTenantAssociations({ ...target, identity, previewOf });

const names = (count: number, from = 1) =>
  Array.from({ length: count }, (_, i) => `tenant-${from + i}`);
const page = (tenants: string[], NextToken?: string) => ({
  ResourceTenants: tenants.map((TenantName) => ({ TenantName })),
  NextToken,
});
const awsError = (name: string, httpStatusCode?: number) =>
  Object.assign(new Error(name), { name, $metadata: { httpStatusCode } });

let stderr: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  ses.reset();
  ses.on(ListResourceTenantsCommand).resolves({ ResourceTenants: [] });
  vi.clearAllMocks();
  vi.mocked(clack.log).warn = vi.fn();
  stderr = vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  setJsonMode(false);
  stderr.mockRestore();
});

describe("reading tenants", () => {
  it("passes silently when nothing is associated", async () => {
    await expect(assertNone()).resolves.toEqual({ unchecked: false });
    expect(clack.log.warn).not.toHaveBeenCalled();
    expect(stderr).not.toHaveBeenCalled();
  });

  it("names the domain, the tenant and that nothing was deleted", async () => {
    ses
      .on(ListResourceTenantsCommand, { ResourceArn: IDENTITY_ARN })
      .resolves(page(["acme"]));

    await expect(assertNone()).rejects.toMatchObject({
      code: "TENANTS_ATTACHED",
      message:
        "SES tenants still use what this command deletes: domain example.com is used by acme. Nothing was deleted.",
      suggestion: expect.stringContaining("Delete these tenants first"),
      data: { resources: [{ resource: "example.com", tenants: 1 }] },
    });
  });

  it("reports every resource that has tenants, not only the first", async () => {
    ses.on(ListResourceTenantsCommand).resolves(page(["acme"]));

    const { associations } = await find();

    expect(associations.map((a) => a.label)).toEqual([
      "domain example.com",
      "configuration set wraps-email-example-com",
    ]);
  });

  it("reads every page and stops on a token that repeats", async () => {
    ses
      .on(ListResourceTenantsCommand, { ResourceArn: IDENTITY_ARN })
      .resolvesOnce(page(["a"], "t1"))
      .resolvesOnce(page(["b"], "t2"))
      .resolvesOnce(page(["c"], "t2"))
      .rejects(new Error("read past the repeated token"));

    const { associations, unchecked } = await find();

    expect(associations[0].tenants).toEqual(["a", "b", "c"]);
    expect(unchecked).toBe(false);
  });

  it("stops on an empty page that still carries a token", async () => {
    ses
      .on(ListResourceTenantsCommand, { ResourceArn: IDENTITY_ARN })
      .resolvesOnce(page(["a"], "t1"))
      .resolvesOnce(page([], "t2"))
      .rejects(new Error("read past the empty page"));

    const { associations, unchecked } = await find();

    expect(associations[0].tenants).toEqual(["a"]);
    expect(unchecked).toBe(false);
  });

  it("shows five names and counts the rest", async () => {
    ses
      .on(ListResourceTenantsCommand, { ResourceArn: IDENTITY_ARN })
      .resolves(page(names(7)));

    await expect(assertNone()).rejects.toThrow(
      "used by tenant-1, tenant-2, tenant-3, tenant-4, tenant-5 and 2 more."
    );
  });

  it("stops reading at 100 names and says 100 or more", async () => {
    ses
      .on(ListResourceTenantsCommand, { ResourceArn: IDENTITY_ARN })
      .resolvesOnce(page(names(60), "t1"))
      .resolvesOnce(page(names(60, 61), "t2"))
      .rejects(new Error("read past 100 names"));

    await expect(assertNone()).rejects.toThrow(
      "used by 100 or more tenants, including tenant-1, tenant-2, tenant-3, tenant-4, tenant-5."
    );
  });

  it("finds tenants of a domain typed in mixed case", async () => {
    ses
      .on(ListResourceTenantsCommand, { ResourceArn: IDENTITY_ARN })
      .resolves(page(["acme"]));

    const { associations } = await find({ identities: ["Example.COM"] });

    expect(associations).toHaveLength(1);
  });

  it("looks in the partition of the caller", async () => {
    ses
      .on(ListResourceTenantsCommand, {
        ResourceArn: IDENTITY_ARN.replace("arn:aws:", "arn:aws-us-gov:"),
      })
      .resolves(page(["acme"]));

    await expect(
      assertNoTenantAssociations({
        ...target,
        identity: {
          ...identity,
          arn: "arn:aws-us-gov:iam::123456789012:user/test",
        },
      })
    ).rejects.toMatchObject({ code: "TENANTS_ATTACHED" });
  });
});

describe("a failed lookup", () => {
  it("treats not found as no tenants, without a warning", async () => {
    ses
      .on(ListResourceTenantsCommand)
      .rejects(awsError("NotFoundException", 404));

    await expect(assertNone()).resolves.toEqual({ unchecked: false });
    expect(clack.log.warn).not.toHaveBeenCalled();
  });

  it.each([
    awsError("TooManyRequestsException", 429),
    awsError("ThrottlingException", 400),
    awsError("InternalFailure", 503),
    awsError("TimeoutError"),
    // The SDK passes these on under the name "Error", without a status.
    Object.assign(new Error("getaddrinfo EAI_AGAIN"), { code: "EAI_AGAIN" }),
    Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }),
  ])("stops on a temporary failure: $message", async (error) => {
    ses.on(ListResourceTenantsCommand).rejects(error);

    await expect(assertNone()).rejects.toMatchObject({
      code: "TENANT_CHECK_FAILED",
      message:
        "Could not check for SES tenants. Nothing was deleted. Run the command again.",
    });
  });

  it("only warns on a temporary failure in a preview", async () => {
    ses
      .on(ListResourceTenantsCommand)
      .rejects(awsError("ThrottlingException", 400));

    await expect(assertNone("wraps email destroy")).resolves.toEqual({
      unchecked: true,
    });
    expect(clack.log.warn).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining("Could not check for SES tenants")
    );
  });

  it("warns once and carries on when access is denied", async () => {
    ses
      .on(ListResourceTenantsCommand)
      .rejects(awsError("AccessDeniedException", 403));

    await expect(assertNone()).resolves.toEqual({ unchecked: true });

    expect(clack.log.warn).toHaveBeenCalledExactlyOnceWith(
      expect.stringMatching(/ses:ListResourceTenants.*mail will stop/)
    );
  });

  it("keeps the warning off stdout in JSON mode", async () => {
    setJsonMode(true);
    ses
      .on(ListResourceTenantsCommand)
      .rejects(awsError("AccessDeniedException", 403));

    await expect(assertNone()).resolves.toEqual({ unchecked: true });

    expect(clack.log.warn).not.toHaveBeenCalled();
    expect(stderr).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining("ses:ListResourceTenants")
    );
  });

  it("warns when there is no account to look in", async () => {
    await expect(
      assertNoTenantAssociations({ ...target, identity: undefined })
    ).resolves.toEqual({ unchecked: true });
    expect(clack.log.warn).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining("ses:ListResourceTenants")
    );
  });

  it.each(["AccessDeniedException", "ThrottlingException"])(
    "still reports found tenants when another lookup fails: %s",
    async (name) => {
      ses
        .on(ListResourceTenantsCommand, { ResourceArn: IDENTITY_ARN })
        .rejects(awsError(name, 400));
      ses
        .on(ListResourceTenantsCommand, { ResourceArn: CONFIG_SET_ARN })
        .resolves(page(["acme"]));

      await expect(assertNone()).rejects.toMatchObject({
        code: "TENANTS_ATTACHED",
      });
    }
  );

  it("still reports the tenants of the first page when the second fails", async () => {
    ses
      .on(ListResourceTenantsCommand, { ResourceArn: IDENTITY_ARN })
      .resolvesOnce(page(["acme"], "t1"))
      .rejects(awsError("ThrottlingException", 400));

    await expect(assertNone()).rejects.toMatchObject({
      code: "TENANTS_ATTACHED",
    });
  });
});
