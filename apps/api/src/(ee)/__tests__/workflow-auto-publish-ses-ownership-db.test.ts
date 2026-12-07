/**
 * Workflow auto-publish only updates an SES template Wraps created.
 *
 * A send_email step whose template has no SES name publishes it first. The
 * mock sits at the SES client (`SESv2Client.send`) so the Create, Update and
 * SendEmail commands are observable; `@wraps/email` runs for real.
 *
 * TEST_PREFIX: wf-autopub-own-db (unique across all *-db.test.ts files)
 */

import {
  contact as contactTable,
  db,
  eq,
  sesTemplateClaim,
  template as templateTable,
  workflow,
  workflowExecution,
} from "@wraps/db";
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
  baseOrgIds,
  cleanupBaseOrg,
  clearWorkflowState,
  executionRow,
  seedBaseOrg,
  workflowRow,
} from "./fixtures/real-db";

type SentCommand = { kind: string; input: { TemplateName?: string } };

const { sent, sesBehaviour } = vi.hoisted(() => ({
  sent: [] as Array<SentCommand & { region: string }>,
  sesBehaviour: { existing: new Set<string>() },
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
    send(command: SentCommand) {
      sent.push({ ...command, region: this.region });
      const key = `${this.region}:${command.input.TemplateName}`;
      if (command.kind === "Create" && sesBehaviour.existing.has(key)) {
        const error = new Error(`Template ${key} already exists`);
        error.name = "AlreadyExistsException";
        return Promise.reject(error);
      }
      return Promise.resolve({ MessageId: `ses-msg-${sent.length}` });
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

vi.mock("../../services/credentials", () => ({
  getCredentials: vi.fn().mockResolvedValue({
    accessKeyId: "AKIA-TEST",
    secretAccessKey: "secret-test",
    sessionToken: "session-test",
  }),
}));

vi.mock("../../lib/activation-tracking", () => ({
  trackFirstEmailSent: vi.fn().mockResolvedValue(undefined),
}));

process.env.API_BASE_URL = "https://api.test.local";
process.env.APP_BASE_URL = "https://app.test.local";

const { handleSendEmail } = await import("../workers/workflow-step-handlers");

const TEST_PREFIX = "wf-autopub-own-db";
const ids = baseOrgIds(TEST_PREFIX);

const WF_ID = `${ids.org}-wf`;
const EXEC_ID = `${ids.org}-exec`;
const TEMPLATE_ID = `${ids.org}-tmpl`;
const STEP_ID = "step-send-email";
const stepConfig = { type: "send_email" as const, templateId: TEMPLATE_ID };

async function seedGraph() {
  await db.insert(workflow).values(
    workflowRow(ids, {
      id: WF_ID,
      defaultFrom: "noreply@example.com",
      defaultFromName: "Test Sender",
      awsAccountId: ids.awsAccount,
      steps: [
        {
          id: STEP_ID,
          type: "send_email" as const,
          name: "Send email",
          position: { x: 0, y: 0 },
          config: stepConfig,
        },
      ],
      transitions: [],
    })
  );
  await db.insert(workflowExecution).values(
    executionRow(ids, {
      id: EXEC_ID,
      workflowId: WF_ID,
      status: "active",
      currentStepId: STEP_ID,
    })
  );
  await db.insert(templateTable).values({
    id: TEMPLATE_ID,
    organizationId: ids.org,
    name: "Welcome",
    subject: "Hello",
    emailType: "transactional",
    channel: "email",
    content: {},
    compiledHtml: "<h1>Hi</h1>",
    sesTemplateName: null,
  } as typeof templateTable.$inferInsert);
}

async function runStep() {
  const [execution] = await db
    .select()
    .from(workflowExecution)
    .where(eq(workflowExecution.id, EXEC_ID));
  const [contactRecord] = await db
    .select()
    .from(contactTable)
    .where(eq(contactTable.id, ids.contact));
  return handleSendEmail(
    stepConfig,
    execution,
    contactRecord,
    ids.org,
    STEP_ID
  );
}

async function storedSesName() {
  const [row] = await db
    .select({ ses: templateTable.sesTemplateName })
    .from(templateTable)
    .where(eq(templateTable.id, TEMPLATE_ID));
  return row?.ses ?? null;
}

const kinds = (kind: string) => sent.filter((c) => c.kind === kind);

describe("workflow auto-publish only updates an SES template Wraps created", () => {
  beforeAll(async () => {
    vi.stubEnv("AWS_ENDPOINT_URL", "http://127.0.0.1:9");
    await seedBaseOrg(TEST_PREFIX);
  });

  beforeEach(async () => {
    sent.length = 0;
    sesBehaviour.existing.clear();
    await clearWorkflowState(ids.org);
    await db
      .delete(sesTemplateClaim)
      .where(eq(sesTemplateClaim.organizationId, ids.org));
    await db.delete(templateTable).where(eq(templateTable.id, TEMPLATE_ID));
    await seedGraph();
  });

  afterAll(async () => {
    await db
      .delete(sesTemplateClaim)
      .where(eq(sesTemplateClaim.organizationId, ids.org));
    await db.delete(templateTable).where(eq(templateTable.id, TEMPLATE_ID));
    await cleanupBaseOrg(TEST_PREFIX);
    vi.unstubAllEnvs();
  });

  it("leaves a same-name SES template it did not create untouched and sends the step as raw HTML", async () => {
    sesBehaviour.existing.add("us-east-1:Welcome");

    await runStep();

    expect(kinds("Create")).toHaveLength(1);
    expect(kinds("Update")).toHaveLength(0);
    expect(kinds("SendEmail")).toHaveLength(1);
    expect(await storedSesName()).toBeNull();
  });

  it("creates the template, records the claim and sends by template name", async () => {
    await runStep();

    expect(kinds("Create")).toHaveLength(1);
    expect(await storedSesName()).toBe("Welcome");
    const [claim] = await db
      .select({
        account: sesTemplateClaim.awsAccountId,
        createdByWraps: sesTemplateClaim.createdByWrapsAt,
      })
      .from(sesTemplateClaim)
      .where(eq(sesTemplateClaim.organizationId, ids.org));
    expect(claim?.account).toBe(ids.awsAccount);
    expect(claim?.createdByWraps).toBeInstanceOf(Date);
  });

  it("updates a same-name SES template Wraps holds a claim on in the workflow's account", async () => {
    sesBehaviour.existing.add("us-east-1:Welcome");
    await db.insert(sesTemplateClaim).values({
      organizationId: ids.org,
      awsAccountId: ids.awsAccount,
      region: "us-east-1",
      templateName: "Welcome",
      createdByWrapsAt: null,
    });

    await runStep();

    expect(kinds("Update")).toHaveLength(1);
    expect(await storedSesName()).toBe("Welcome");
  });
});
