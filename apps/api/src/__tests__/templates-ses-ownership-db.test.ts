/**
 * Wraps updates or deletes an SES template only if Wraps created it.
 *
 * Publish (POST /v1/templates/:id/publish) and delete (DELETE /v1/templates/:id)
 * on a real DB. The mock sits at the SES client (`SESv2Client.send`), so every
 * Create, Update and Delete the routes send is observable; `@wraps/email` runs
 * for real. SES state is kept per AWS account (the credentials name the
 * account), region and template name. Every test also asserts a command it
 * expects to see, so a mock that never ran can't pass a "sends no Update"
 * check.
 *
 * File suffix `-db.test.ts` = real Neon test branch (no `@wraps/db` mocks).
 */

import { awsAccount, db, eq, sesTemplateClaim, template } from "@wraps/db";
import { and } from "drizzle-orm";
import { Elysia } from "elysia";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import {
  cleanupBaseOrg,
  seedBaseOrg,
} from "../(ee)/__tests__/fixtures/real-db";
import { createErrorHarness } from "./error-handler-harness";

type SentCommand = { kind: string; input: { TemplateName?: string } };
type Sent = SentCommand & { account: string; region: string };

const { sent, ses, publishFailures } = vi.hoisted(() => ({
  sent: [] as Sent[],
  /** Templates in SES, keyed `account:region:name`. */
  ses: new Set<string>(),
  publishFailures: { next: 0 },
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
    account: string;
    region: string;
    constructor(config: {
      region: string;
      credentials: { accessKeyId: string };
    }) {
      this.region = config.region;
      this.account = config.credentials.accessKeyId;
    }
    send(command: SentCommand) {
      sent.push({ ...command, account: this.account, region: this.region });
      const key = `${this.account}:${this.region}:${command.input.TemplateName}`;
      if (command.kind === "Create") {
        if (ses.has(key)) {
          const error = new Error(`Template ${key} already exists`);
          error.name = "AlreadyExistsException";
          return Promise.reject(error);
        }
        ses.add(key);
      }
      if (command.kind === "Delete") {
        ses.delete(key);
      }
      return Promise.resolve({});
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

// The access key names the account, so the SES mock keeps accounts apart.
vi.mock("../services/credentials", () => ({
  getCredentials: vi.fn(async (awsAccountId: string) => ({
    accessKeyId: awsAccountId,
    secretAccessKey: "b",
    sessionToken: "c",
    expiration: new Date(Date.now() + 3_600_000),
    region: "us-east-1",
  })),
}));

vi.mock("../middleware/rate-limit", () => ({
  rateLimitMiddleware: new Elysia(),
}));

vi.mock("@wraps/template-store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@wraps/template-store")>();
  return {
    ...actual,
    markPublished: vi.fn(
      async (...args: Parameters<typeof actual.markPublished>) => {
        if (publishFailures.next > 0) {
          publishFailures.next--;
          throw new Error("database unavailable");
        }
        return actual.markPublished(...args);
      }
    ),
  };
});

const { templatesRoutes } = await import("../routes/templates");

// PREFIX doubles as a route param (`id: t.String({ maxLength: 36 })`).
const PREFIX = `tses-${crypto.randomUUID().slice(0, 8)}`;

let ids: Awaited<ReturnType<typeof seedBaseOrg>>["ids"];
/** A second AWS account of the same org, in the same region. */
let secondAccount: string;

function app() {
  const { app: harness } = createErrorHarness();
  return harness
    .derive(() => ({
      auth: {
        apiKeyId: null,
        organizationId: ids.org,
        userId: ids.user,
        planId: "pro",
      },
    }))
    .use(templatesRoutes);
}

async function seedTemplate(
  id: string,
  overrides: Partial<typeof template.$inferInsert> = {}
) {
  const now = new Date();
  await db.insert(template).values({
    id,
    organizationId: ids.org,
    name: "Welcome",
    subject: "Hello",
    content: {},
    status: "DRAFT",
    sourceFormat: "react-email",
    compiledHtml: "<p>Hi</p>",
    compiledText: "Hi",
    createdAt: now,
    updatedAt: now,
    ...overrides,
  } as typeof template.$inferInsert);
}

/** Publish the way the CLI's `templates publish` does: naming the account. */
function publish(id: string, awsAccountId = ids.awsAccount) {
  return app().handle(
    new Request(`http://localhost/v1/templates/${id}/publish`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ awsAccountId }),
    })
  );
}

function remove(id: string) {
  return app().handle(
    new Request(`http://localhost/v1/templates/${id}?confirm=true`, {
      method: "DELETE",
    })
  );
}

const sentOf = (kind: string) =>
  sent
    .filter((c) => c.kind === kind)
    .map((c) => `${c.account}:${c.region}:${c.input.TemplateName}`);

async function claims() {
  return db
    .select({
      account: sesTemplateClaim.awsAccountId,
      region: sesTemplateClaim.region,
      name: sesTemplateClaim.templateName,
      createdByWraps: sesTemplateClaim.createdByWrapsAt,
    })
    .from(sesTemplateClaim)
    .where(eq(sesTemplateClaim.organizationId, ids.org));
}

async function seedClaim(
  awsAccountId: string,
  templateName: string,
  createdByWraps: boolean
) {
  await db.insert(sesTemplateClaim).values({
    organizationId: ids.org,
    awsAccountId,
    region: "us-east-1",
    templateName,
    createdByWrapsAt: createdByWraps ? new Date() : null,
  });
}

async function clearState() {
  await db
    .delete(sesTemplateClaim)
    .where(eq(sesTemplateClaim.organizationId, ids.org));
  await db.delete(template).where(eq(template.organizationId, ids.org));
}

beforeAll(async () => {
  // A real endpoint is never reachable from these tests, even if the client
  // mock stopped applying.
  vi.stubEnv("AWS_ENDPOINT_URL", "http://127.0.0.1:9");
  const fixture = await seedBaseOrg(PREFIX);
  ids = fixture.ids;
  secondAccount = `${PREFIX}-aws-b`;
  await db
    .insert(awsAccount)
    .values({
      id: secondAccount,
      organizationId: ids.org,
      name: "Second AWS",
      accountId: "210987654321",
      region: "us-east-1",
      roleArn: "arn:aws:iam::210987654321:role/wraps",
      externalId: `${PREFIX}-ext-b`,
    } as typeof awsAccount.$inferInsert)
    .onConflictDoNothing();
});

beforeEach(async () => {
  await clearState();
  sent.length = 0;
  ses.clear();
  publishFailures.next = 0;
});

afterAll(async () => {
  await clearState();
  await cleanupBaseOrg(PREFIX);
  vi.unstubAllEnvs();
});

describe("publish only updates an SES template Wraps created", () => {
  it("refuses a name that already exists in SES and Wraps did not create, and sends no Update", async () => {
    const id = `${PREFIX}-taken`;
    await seedTemplate(id);
    ses.add(`${ids.awsAccount}:us-east-1:Welcome`);

    const res = await publish(id);

    expect(res.status).toBe(409);
    const body = (await res.json()) as { error: string };
    expect(body.error).toMatch(
      /already exists in your SES account.*Wraps won't overwrite it.*Rename/s
    );
    expect(sentOf("Create")).toHaveLength(1);
    expect(sentOf("Update")).toEqual([]);
    const [row] = await db
      .select({ status: template.status, ses: template.sesTemplateName })
      .from(template)
      .where(eq(template.id, id));
    expect(row).toEqual({ status: "DRAFT", ses: null });
  });

  it("records a claim when it creates the template, and then updates it on republish", async () => {
    const id = `${PREFIX}-own`;
    await seedTemplate(id);

    expect((await publish(id)).status).toBe(200);
    expect((await publish(id)).status).toBe(200);

    const key = `${ids.awsAccount}:us-east-1:Welcome`;
    expect(sentOf("Create")).toEqual([key, key]);
    expect(sentOf("Update")).toEqual([key]);
    const [claim] = await claims();
    expect(claim?.account).toBe(ids.awsAccount);
    expect(claim?.createdByWraps).not.toBeNull();
  });

  it("updates a template it published before claims existed (a claim with no creation time)", async () => {
    const id = `${PREFIX}-legacy`;
    await seedTemplate(id, { status: "PUBLISHED", sesTemplateName: "Welcome" });
    ses.add(`${ids.awsAccount}:us-east-1:Welcome`);
    await seedClaim(ids.awsAccount, "Welcome", false);

    const res = await publish(id);

    expect(res.status).toBe(200);
    expect(sentOf("Update")).toEqual([`${ids.awsAccount}:us-east-1:Welcome`]);
  });

  it("a claim in one AWS account does not allow an update in another", async () => {
    const id = `${PREFIX}-acct`;
    await seedTemplate(id);
    expect((await publish(id, ids.awsAccount)).status).toBe(200);
    ses.add(`${secondAccount}:us-east-1:Welcome`);

    const res = await publish(id, secondAccount);

    expect(res.status).toBe(409);
    expect(sentOf("Create")).toEqual([
      `${ids.awsAccount}:us-east-1:Welcome`,
      `${secondAccount}:us-east-1:Welcome`,
    ]);
    expect(sentOf("Update")).toEqual([]);
  });

  it("a claim recorded before claims existed in one account does not allow an update in another", async () => {
    const id = `${PREFIX}-acct-legacy`;
    await seedTemplate(id, { status: "PUBLISHED", sesTemplateName: "Welcome" });
    await seedClaim(ids.awsAccount, "Welcome", false);
    ses.add(`${secondAccount}:us-east-1:Welcome`);

    const res = await publish(id, secondAccount);

    expect(res.status).toBe(409);
    expect(sentOf("Create")).toEqual([`${secondAccount}:us-east-1:Welcome`]);
    expect(sentOf("Update")).toEqual([]);
  });

  it("keeps the claim when recording the publish fails after the Create, so a republish updates", async () => {
    const id = `${PREFIX}-retry`;
    await seedTemplate(id);
    publishFailures.next = 1;

    expect((await publish(id)).status).toBe(500);
    expect((await publish(id)).status).toBe(200);

    expect(sentOf("Update")).toEqual([`${ids.awsAccount}:us-east-1:Welcome`]);
  });

  it("publishing under a new name leaves the old SES name in place", async () => {
    const id = `${PREFIX}-renamed`;
    await seedTemplate(id, {
      name: "Welcome v2",
      status: "PUBLISHED",
      sesTemplateName: "Welcome",
    });
    await seedClaim(ids.awsAccount, "Welcome", true);

    const res = await publish(id);

    expect(res.status).toBe(200);
    expect(sentOf("Create")).toEqual([
      `${ids.awsAccount}:us-east-1:Welcome-v2`,
    ]);
    expect(sentOf("Delete")).toEqual([]);
  });
});

describe("publishing a template pushed from the CLI", () => {
  it("creates it when SES has no template of that name, and records the claim", async () => {
    const id = `${PREFIX}-pushed-new`;
    await seedTemplate(id, {
      status: "PUBLISHED",
      sesTemplateName: "Welcome",
      pushedFromCli: true,
    });

    const res = await publish(id);

    expect(res.status).toBe(200);
    expect(sentOf("Create")).toEqual([`${ids.awsAccount}:us-east-1:Welcome`]);
    const [claim] = await claims();
    expect(claim?.createdByWraps).not.toBeNull();
  });

  it("refuses when SES already holds it, points to the CLI push, and sends no Update", async () => {
    const id = `${PREFIX}-pushed`;
    await seedTemplate(id, {
      status: "PUBLISHED",
      sesTemplateName: "Welcome",
      pushedFromCli: true,
    });
    ses.add(`${ids.awsAccount}:us-east-1:Welcome`);

    const res = await publish(id);

    expect(res.status).toBe(409);
    const body = (await res.json()) as { error: string };
    expect(body.error).toMatch(/pushed from the CLI/);
    expect(body.error).toMatch(/wraps email templates push/);
    expect(sentOf("Create")).toHaveLength(1);
    expect(sentOf("Update")).toEqual([]);
  });
});

describe("delete only removes an SES template Wraps created", () => {
  it("removes the row of a template Wraps never created in SES, and sends no Delete", async () => {
    const id = `${PREFIX}-pushdel`;
    await seedTemplate(id, {
      status: "PUBLISHED",
      sesTemplateName: "Welcome",
      pushedFromCli: true,
    });

    const res = await remove(id);

    expect(res.status).toBe(200);
    const rows = await db
      .select({ id: template.id })
      .from(template)
      .where(eq(template.id, id));
    expect(rows).toHaveLength(0);
    expect(sentOf("Delete")).toEqual([]);
  });

  it("deletes the SES template only in the account and region where Wraps created it, and drops the claim", async () => {
    const id = `${PREFIX}-del`;
    await seedTemplate(id);
    expect((await publish(id, secondAccount)).status).toBe(200);

    expect((await remove(id)).status).toBe(200);

    expect(sentOf("Delete")).toEqual([`${secondAccount}:us-east-1:Welcome`]);
    expect(await claims()).toEqual([]);
  });

  it("leaves a template published before claims existed in SES, and drops the claim", async () => {
    const id = `${PREFIX}-del-legacy`;
    await seedTemplate(id, { status: "PUBLISHED", sesTemplateName: "Welcome" });
    await seedClaim(ids.awsAccount, "Welcome", false);

    expect((await remove(id)).status).toBe(200);

    expect(sentOf("Delete")).toEqual([]);
    expect(await claims()).toEqual([]);
  });

  it("keeps the SES template and its claim while a same-name template still uses it", async () => {
    const id = `${PREFIX}-shared`;
    const other = `${PREFIX}-shared-2`;
    await seedTemplate(id);
    expect((await publish(id)).status).toBe(200);
    await seedTemplate(other, {
      status: "PUBLISHED",
      sesTemplateName: "Welcome",
    });

    expect((await remove(id)).status).toBe(200);

    expect(sentOf("Delete")).toEqual([]);
    expect(await claims()).toHaveLength(1);
  });

  it("after Wraps deletes its template, a same-name template the customer then creates is not updated", async () => {
    const first = `${PREFIX}-gone`;
    await seedTemplate(first);
    expect((await publish(first)).status).toBe(200);
    expect((await remove(first)).status).toBe(200);
    ses.add(`${ids.awsAccount}:us-east-1:Welcome`);
    const second = `${PREFIX}-gone-2`;
    await seedTemplate(second);

    const res = await publish(second);

    expect(res.status).toBe(409);
    expect(sentOf("Update")).toEqual([]);
    expect(
      await db
        .select({ id: sesTemplateClaim.id })
        .from(sesTemplateClaim)
        .where(
          and(
            eq(sesTemplateClaim.organizationId, ids.org),
            eq(sesTemplateClaim.templateName, "Welcome")
          )
        )
    ).toEqual([]);
  });
});
