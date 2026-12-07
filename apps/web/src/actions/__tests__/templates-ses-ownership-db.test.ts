/**
 * Wraps updates or deletes an SES template only if Wraps created it: the
 * dashboard's publish action, publish and unpublish routes, and bulk delete.
 *
 * Real DB. The mock sits at the SES client (`SESv2Client.send`), so every
 * Create, Update and Delete is observable; `@wraps/email` runs for real. Every
 * test also asserts a command it expects to see, so a mock that never ran
 * can't pass a "sends no Update" check.
 */

import {
  awsAccount,
  db,
  member,
  organization,
  sesTemplateClaim,
  template,
  user,
} from "@wraps/db";
import { eq } from "drizzle-orm";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

const PREFIX = `tses-web-${crypto.randomUUID().slice(0, 8)}`;

const testUser = {
  id: `${PREFIX}-user`,
  email: `${PREFIX}@example.com`,
  name: "SES Ownership User",
  emailVerified: true,
  createdAt: new Date(),
  updatedAt: new Date(),
};

const testOrganization = {
  id: `${PREFIX}-org`,
  name: "SES Ownership Org",
  slug: `${PREFIX}-org`,
  createdAt: new Date(),
};

const testMember = {
  id: `${PREFIX}-member`,
  organizationId: testOrganization.id,
  userId: testUser.id,
  role: "owner" as const,
  createdAt: new Date(),
};

const testAwsAccount = {
  id: `${PREFIX}-aws`,
  organizationId: testOrganization.id,
  name: "Primary AWS",
  accountId: "123456789012",
  region: "us-east-1",
  roleArn: "arn:aws:iam::123456789012:role/test-role",
  externalId: `${PREFIX}-ext-${Date.now()}`,
  createdAt: new Date(),
  updatedAt: new Date(),
};

type SentCommand = { kind: string; input: { TemplateName?: string } };

const { sent, sesBehaviour } = vi.hoisted(() => ({
  sent: [] as Array<SentCommand & { region: string }>,
  sesBehaviour: {
    existing: new Set<string>(),
    /**
     * Hold an AlreadyExists answer until Wraps has recorded creating that
     * name: SES answers the losing Create of two concurrent ones only after
     * it created the winner's template, and real round trips are slower than
     * the winner's claim insert. Holds the org id to look in, or null.
     */
    answerAlreadyExistsAfterClaimIn: null as string | null,
    /**
     * Hold each Create of a name until this many Creates of it are in flight,
     * as when two publishes reach SES at the same moment. 0 = off.
     */
    concurrentCreates: 0,
    createsSent: new Map<string, number>(),
  },
}));

vi.mock("@aws-sdk/client-sesv2", () => {
  function commandClass(kind: string) {
    return class {
      kind = kind;
      input: unknown;
      constructor(input: unknown) {
        this.input = input;
      }
    };
  }
  class SESv2Client {
    region: string;
    constructor(config: { region: string }) {
      this.region = config.region;
    }
    async send(command: SentCommand) {
      sent.push({ ...command, region: this.region });
      const name = command.input.TemplateName;
      const key = `${this.region}:${name}`;
      if (
        command.kind === "Create" &&
        sesBehaviour.concurrentCreates > 0 &&
        !name?.startsWith("wraps-probe-")
      ) {
        const createsSent = (sesBehaviour.createsSent.get(key) ?? 0) + 1;
        sesBehaviour.createsSent.set(key, createsSent);
        await vi.waitFor(
          () => {
            if (
              (sesBehaviour.createsSent.get(key) ?? 0) <
              sesBehaviour.concurrentCreates
            ) {
              throw new Error(`waiting for concurrent Creates of ${key}`);
            }
          },
          { timeout: 5000, interval: 10 }
        );
      }
      if (command.kind === "Create" && sesBehaviour.existing.has(key)) {
        const claimOrg = sesBehaviour.answerAlreadyExistsAfterClaimIn;
        if (claimOrg && name) {
          const { db, sesTemplateClaim } = await import("@wraps/db");
          const { and, eq, isNotNull } = await import("drizzle-orm");
          await vi.waitFor(
            async () => {
              const rows = await db
                .select({ id: sesTemplateClaim.id })
                .from(sesTemplateClaim)
                .where(
                  and(
                    eq(sesTemplateClaim.organizationId, claimOrg),
                    eq(sesTemplateClaim.templateName, name),
                    isNotNull(sesTemplateClaim.createdByWrapsAt)
                  )
                );
              if (rows.length === 0) {
                throw new Error(`no claim on ${name} yet`);
              }
            },
            { timeout: 5000, interval: 20 }
          );
        }
        const error = new Error(`Template ${key} already exists`);
        error.name = "AlreadyExistsException";
        throw error;
      }
      if (command.kind === "Create") {
        sesBehaviour.existing.add(key);
      }
      if (command.kind === "Delete") {
        sesBehaviour.existing.delete(key);
      }
      return {};
    }
  }
  return {
    SESv2Client,
    CreateEmailTemplateCommand: commandClass("Create"),
    UpdateEmailTemplateCommand: commandClass("Update"),
    DeleteEmailTemplateCommand: commandClass("Delete"),
    GetEmailTemplateCommand: commandClass("Get"),
    TestRenderEmailTemplateCommand: commandClass("TestRender"),
    SendEmailCommand: commandClass("SendEmail"),
  };
});

vi.mock("next/headers", () => ({ headers: () => new Headers() }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

vi.mock("@wraps/auth", () => ({
  auth: {
    api: {
      getSession: vi.fn(async () => ({
        user: { id: testUser.id, email: testUser.email, name: testUser.name },
        session: {
          id: `${PREFIX}-session`,
          createdAt: new Date(),
          updatedAt: new Date(),
          userId: testUser.id,
          expiresAt: new Date(Date.now() + 86_400_000),
          token: "test-token",
        },
      })),
    },
  },
}));

vi.mock("@/lib/aws/credential-cache", () => ({
  getOrAssumeRole: vi.fn(async () => ({
    accessKeyId: "test-key",
    secretAccessKey: "test-secret",
    sessionToken: "test-token",
  })),
}));

vi.mock("@/lib/activation-tracking", () => ({
  trackTemplatePublished: vi.fn(),
}));

const { publishTemplateToSES, bulkDeleteTemplates, bulkUpdateTemplateStatus } =
  await import("../templates");
const publishRoute = await import(
  "@/app/api/[orgSlug]/emails/templates/[id]/publish/route"
);

async function seedTemplate(
  id: string,
  overrides: Partial<typeof template.$inferInsert> = {}
) {
  const now = new Date();
  await db.insert(template).values({
    id,
    organizationId: testOrganization.id,
    name: "Welcome",
    subject: "Hello",
    content: {},
    compiledHtml: "<p>Hi</p>",
    compiledText: "Hi",
    sourceFormat: "react-email",
    status: "DRAFT",
    emailType: "transactional",
    createdAt: now,
    updatedAt: now,
    createdBy: testUser.id,
    ...overrides,
  } as typeof template.$inferInsert);
}

function routeContext(id: string) {
  return {
    params: Promise.resolve({ orgSlug: testOrganization.slug, id }),
  };
}

function routeRequest(method: string) {
  return new Request("http://localhost/api/x/emails/templates/x/publish", {
    method,
  });
}

const named = (kind: string) =>
  sent.filter((c) => c.kind === kind).map((c) => c.input.TemplateName);

async function storedRow(id: string) {
  const [row] = await db
    .select({ status: template.status, ses: template.sesTemplateName })
    .from(template)
    .where(eq(template.id, id));
  return row;
}

beforeAll(async () => {
  vi.stubEnv("AWS_ENDPOINT_URL", "http://127.0.0.1:9");
  await db
    .insert(user)
    .values(testUser as typeof user.$inferInsert)
    .onConflictDoUpdate({ target: user.id, set: { updatedAt: new Date() } });
  await db
    .insert(organization)
    .values(testOrganization as typeof organization.$inferInsert)
    .onConflictDoUpdate({
      target: organization.id,
      set: { name: testOrganization.name },
    });
  await db
    .insert(member)
    .values(testMember)
    .onConflictDoUpdate({ target: member.id, set: { role: "owner" } });
  await db
    .insert(awsAccount)
    .values(testAwsAccount)
    .onConflictDoUpdate({
      target: awsAccount.id,
      set: { updatedAt: new Date() },
    });
});

async function claims() {
  return db
    .select({
      name: sesTemplateClaim.templateName,
      createdByWraps: sesTemplateClaim.createdByWrapsAt,
    })
    .from(sesTemplateClaim)
    .where(eq(sesTemplateClaim.organizationId, testOrganization.id));
}

async function seedClaim(templateName: string, createdByWraps: boolean) {
  await db.insert(sesTemplateClaim).values({
    organizationId: testOrganization.id,
    awsAccountId: testAwsAccount.id,
    region: "us-east-1",
    templateName,
    createdByWrapsAt: createdByWraps ? new Date() : null,
  });
}

beforeEach(async () => {
  await db
    .delete(sesTemplateClaim)
    .where(eq(sesTemplateClaim.organizationId, testOrganization.id));
  await db
    .delete(template)
    .where(eq(template.organizationId, testOrganization.id));
  sent.length = 0;
  sesBehaviour.existing.clear();
  sesBehaviour.answerAlreadyExistsAfterClaimIn = null;
  sesBehaviour.concurrentCreates = 0;
  sesBehaviour.createsSent.clear();
});

afterAll(async () => {
  await db
    .delete(sesTemplateClaim)
    .where(eq(sesTemplateClaim.organizationId, testOrganization.id));
  await db
    .delete(template)
    .where(eq(template.organizationId, testOrganization.id));
  await db.delete(awsAccount).where(eq(awsAccount.id, testAwsAccount.id));
  await db.delete(member).where(eq(member.id, testMember.id));
  await db.delete(organization).where(eq(organization.id, testOrganization.id));
  await db.delete(user).where(eq(user.id, testUser.id));
  vi.unstubAllEnvs();
});

describe("dashboard publish action only updates an SES template Wraps created", () => {
  it("refuses a name that already exists in SES and Wraps did not create, and sends no Update", async () => {
    const id = `${PREFIX}-act-taken`;
    await seedTemplate(id);
    sesBehaviour.existing.add("us-east-1:Welcome");

    const result = await publishTemplateToSES(id, testOrganization.id);

    expect(result.success).toBe(false);
    expect(result.success === false && result.error).toMatch(
      /already exists .*Wraps won't overwrite it.*Rename/s
    );
    expect(named("Create")).toContain("Welcome");
    expect(named("Update")).toEqual([]);
    expect(await storedRow(id)).toEqual({ status: "DRAFT", ses: null });
  });

  it("publishing under a new name leaves the old SES name in place", async () => {
    const id = `${PREFIX}-act-renamed`;
    await seedTemplate(id, {
      name: "Welcome v2",
      status: "PUBLISHED",
      sesTemplateName: "Welcome",
    });
    await seedClaim("Welcome", true);

    const result = await publishTemplateToSES(id, testOrganization.id);

    expect(result.success).toBe(true);
    expect(named("Create")).toContain("Welcome-v2");
    expect(named("Delete")).not.toContain("Welcome");
  });

  it("records a claim when it creates the template, and then updates it on republish", async () => {
    const id = `${PREFIX}-act-own`;
    await seedTemplate(id);

    expect((await publishTemplateToSES(id, testOrganization.id)).success).toBe(
      true
    );
    sesBehaviour.existing.add("us-east-1:Welcome");
    expect((await publishTemplateToSES(id, testOrganization.id)).success).toBe(
      true
    );

    expect(named("Update")).toEqual(["Welcome"]);
    const [claim] = await claims();
    expect(claim?.createdByWraps).toBeInstanceOf(Date);
  });

  it("refuses a template pushed from the CLI that SES already holds, and points to the CLI push", async () => {
    const id = `${PREFIX}-act-pushed`;
    await seedTemplate(id, {
      status: "PUBLISHED",
      sesTemplateName: "Welcome",
      pushedFromCli: true,
    });
    sesBehaviour.existing.add("us-east-1:Welcome");

    const result = await publishTemplateToSES(id, testOrganization.id);

    expect(result.success).toBe(false);
    expect(result.success === false && result.error).toMatch(
      /pushed from the CLI.*wraps email templates push/s
    );
    expect(named("Create")).toContain("Welcome");
    expect(named("Update")).toEqual([]);
  });
});

describe("bulk publish of two templates with the same SES name", () => {
  it("creates the SES template once and updates it for the other, with no errors", async () => {
    const first = `${PREFIX}-bulk-a`;
    const second = `${PREFIX}-bulk-b`;
    await seedTemplate(first);
    await seedTemplate(second);
    sesBehaviour.concurrentCreates = 2;
    sesBehaviour.answerAlreadyExistsAfterClaimIn = testOrganization.id;

    const result = await bulkUpdateTemplateStatus(
      testOrganization.id,
      [first, second],
      "PUBLISHED"
    );

    expect(result).toMatchObject({ success: true, published: 2, errors: [] });
    expect(named("Create").filter((n) => n === "Welcome")).toHaveLength(2);
    expect(named("Update")).toEqual(["Welcome"]);
    expect(await storedRow(first)).toEqual({
      status: "PUBLISHED",
      ses: "Welcome",
    });
    expect(await storedRow(second)).toEqual({
      status: "PUBLISHED",
      ses: "Welcome",
    });
    const [claim] = await claims();
    expect(claim?.createdByWraps).toBeInstanceOf(Date);
  });
});

describe("publish route only updates an SES template Wraps created", () => {
  it("refuses a name that already exists in SES and Wraps did not create, and sends no Update", async () => {
    const id = `${PREFIX}-rt-taken`;
    await seedTemplate(id);
    sesBehaviour.existing.add("us-east-1:Welcome");

    const res = await publishRoute.POST(routeRequest("POST"), routeContext(id));

    expect(res.status).toBe(409);
    const body = (await res.json()) as { error: string };
    expect(body.error).toMatch(
      /already exists .*Wraps won't overwrite it.*Rename/s
    );
    expect(named("Create")).toEqual(["Welcome"]);
    expect(named("Update")).toEqual([]);
  });

  it("publishing under a new name leaves the old SES name in place", async () => {
    const id = `${PREFIX}-rt-renamed`;
    await seedTemplate(id, {
      name: "Welcome v2",
      status: "PUBLISHED",
      sesTemplateName: "Welcome",
    });
    await seedClaim("Welcome", true);

    const res = await publishRoute.POST(routeRequest("POST"), routeContext(id));

    expect(res.status).toBe(200);
    expect(named("Create")).toEqual(["Welcome-v2"]);
    expect(named("Delete")).toEqual([]);
  });

  it("updates a template Wraps holds a claim on", async () => {
    const id = `${PREFIX}-rt-claimed`;
    await seedTemplate(id, { status: "PUBLISHED", sesTemplateName: "Welcome" });
    await seedClaim("Welcome", false);
    sesBehaviour.existing.add("us-east-1:Welcome");

    const res = await publishRoute.POST(routeRequest("POST"), routeContext(id));

    expect(res.status).toBe(200);
    expect(named("Update")).toEqual(["Welcome"]);
  });
});

describe("unpublish and delete only remove an SES template Wraps created", () => {
  it("unpublish deletes a template Wraps created and drops its claim", async () => {
    const id = `${PREFIX}-unpub-own`;
    await seedTemplate(id, { status: "PUBLISHED", sesTemplateName: "Welcome" });
    await seedClaim("Welcome", true);

    const res = await publishRoute.DELETE(
      routeRequest("DELETE"),
      routeContext(id)
    );

    expect(res.status).toBe(200);
    expect(((await res.json()) as { message: string }).message).toBe(
      "Template unpublished, and its SES template was removed"
    );
    expect(named("Delete")).toEqual(["Welcome"]);
    expect(await claims()).toEqual([]);
  });

  it("unpublish leaves a template published before claims existed in SES, and keeps its claim", async () => {
    const id = `${PREFIX}-unpub-legacy`;
    await seedTemplate(id, { status: "PUBLISHED", sesTemplateName: "Welcome" });
    await seedClaim("Welcome", false);

    const res = await publishRoute.DELETE(
      routeRequest("DELETE"),
      routeContext(id)
    );

    expect(res.status).toBe(200);
    expect(((await res.json()) as { message: string }).message).toBe(
      "Template unpublished; its SES template was left in place"
    );
    expect(await storedRow(id)).toEqual({ status: "DRAFT", ses: null });
    expect(named("Delete")).toEqual([]);
    expect(await claims()).toHaveLength(1);
  });

  it("bulk delete deletes a template Wraps created and drops its claim", async () => {
    const id = `${PREFIX}-bulkdel-own`;
    await seedTemplate(id, { status: "PUBLISHED", sesTemplateName: "Welcome" });
    await seedClaim("Welcome", true);

    const result = await bulkDeleteTemplates(testOrganization.id, [id]);

    expect(result).toEqual({ success: true, count: 1 });
    expect(named("Delete")).toEqual(["Welcome"]);
    expect(await claims()).toEqual([]);
  });

  it("unpublish marks a template Wraps never created in SES as a draft, and sends no Delete", async () => {
    const id = `${PREFIX}-unpub`;
    await seedTemplate(id, {
      status: "PUBLISHED",
      sesTemplateName: "Welcome",
      pushedFromCli: true,
    });

    const res = await publishRoute.DELETE(
      routeRequest("DELETE"),
      routeContext(id)
    );

    expect(res.status).toBe(200);
    expect(await storedRow(id)).toEqual({ status: "DRAFT", ses: null });
    expect(named("Delete")).toEqual([]);
  });

  it("bulk delete removes the row of a template Wraps never created in SES, and sends no Delete", async () => {
    const id = `${PREFIX}-bulkdel`;
    await seedTemplate(id, {
      status: "PUBLISHED",
      sesTemplateName: "Welcome",
      pushedFromCli: true,
    });

    const result = await bulkDeleteTemplates(testOrganization.id, [id]);

    expect(result).toEqual({ success: true, count: 1 });
    expect(await storedRow(id)).toBeUndefined();
    expect(named("Delete")).toEqual([]);
  });
});
