/**
 * The numbers of the whole organization (real DB): the plan limits, the
 * onboarding steps, the "first" activation events, the invitation email and how
 * often a template is used. They count a tenant's rows too, and never another
 * organization's.
 */

import {
  batchSend,
  contact,
  db,
  hashContactValue,
  member,
  organization,
  template,
  tenant,
  user,
  type WorkflowStep,
  workflow,
} from "@wraps/db";
import { eq, inArray } from "drizzle-orm";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { inviteMember } from "@/actions/members";
import { GET as listTemplates } from "@/app/api/[orgSlug]/emails/templates/route";
import {
  trackBroadcastCreated,
  trackContactCreated,
  trackWorkflowCreated,
} from "../activation-tracking";
import { checkContactLimit, checkWorkflowLimit } from "../plan-limits";
import { getSetupStatus } from "../setup-status";

// The setup file replaces it; its counts are under test here.
vi.unmock("@/lib/activation-tracking");

const PREFIX = `org-counts-${crypto.randomUUID().slice(0, 8)}`;
const USER = {
  id: `${PREFIX}-user`,
  email: `${PREFIX}@example.com`,
  name: "Organization Counts User",
};

const { captured, sendInvitationEmail } = vi.hoisted(() => ({
  captured: [] as string[],
  sendInvitationEmail: vi.fn(async (_email: Record<string, unknown>) => ({
    success: true,
  })),
}));

vi.mock("next/headers", () => ({ headers: () => new Headers() }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@wraps/auth", () => ({
  auth: {
    api: {
      getSession: vi.fn(async () => ({
        user: USER,
        session: { token: "session-token" },
      })),
    },
  },
}));
vi.mock("@wraps/auth/step-up/session", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@wraps/auth/step-up/session")>()),
  requireRecentAuth: async () => ({ ok: true }),
}));
vi.mock("@wraps/email/emails/invitation", () => ({ sendInvitationEmail }));
vi.mock("@/lib/posthog-server", () => ({
  getPostHogClient: () => ({
    capture: ({ event }: { event: string }) => captured.push(event),
  }),
}));

type Owner = { organizationId: string; tenantId: string | null };

const organizationIds: string[] = [];

async function createOrganization(): Promise<{
  own: Owner;
  theirs: Owner;
}> {
  const organizationId = `${PREFIX}-${organizationIds.length}`;
  const tenantId = crypto.randomUUID();
  organizationIds.push(organizationId);
  await db.insert(organization).values({
    id: organizationId,
    name: organizationId,
    slug: organizationId,
    createdAt: new Date(),
  });
  await db.insert(member).values({
    id: `${organizationId}-member`,
    organizationId,
    userId: USER.id,
    role: "owner",
    createdAt: new Date(),
  });
  await db
    .insert(tenant)
    .values({ id: tenantId, organizationId, name: "Tenant" });
  return {
    own: { organizationId, tenantId: null },
    theirs: { organizationId, tenantId },
  };
}

const addContacts = (owner: Owner, number: number) =>
  db.insert(contact).values(
    Array.from({ length: number }, () => {
      const email = `${crypto.randomUUID()}@example.com`;
      return { ...owner, email, emailHash: hashContactValue(email) };
    })
  );

const addWorkflows = (
  owner: Owner,
  names: string[],
  steps: WorkflowStep[] = []
) =>
  db.insert(workflow).values(names.map((name) => ({ ...owner, name, steps })));

const addBroadcasts = (
  owner: Owner,
  ...broadcasts: Omit<
    typeof batchSend.$inferInsert,
    "name" | "organizationId" | "tenantId"
  >[]
) =>
  db
    .insert(batchSend)
    .values(broadcasts.map((row) => ({ ...owner, name: "News", ...row })));

beforeAll(async () => {
  vi.stubEnv("WRAPS_API_KEY", "");
  const now = new Date();
  await db
    .insert(user)
    .values({ ...USER, emailVerified: true, createdAt: now, updatedAt: now });
});

beforeEach(() => {
  captured.length = 0;
  sendInvitationEmail.mockClear();
});

afterAll(async () => {
  vi.unstubAllEnvs();
  await db
    .delete(organization)
    .where(inArray(organization.id, organizationIds));
  await db.delete(user).where(eq(user.id, USER.id));
});

describe("the plan limits", () => {
  it("count the contacts and workflows of the organization and its tenants", async () => {
    const { own, theirs } = await createOrganization();
    const other = await createOrganization();
    await addContacts(own, 1);
    await addContacts(theirs, 2);
    await addContacts(other.own, 1);
    await addWorkflows(own, ["a", "b"]);
    await addWorkflows(theirs, ["c", "d", "e"]);
    await addWorkflows(other.theirs, ["f"]);

    expect(await checkContactLimit(own.organizationId)).toMatchObject({
      current: 3,
    });
    expect(await checkWorkflowLimit(own.organizationId)).toMatchObject({
      current: 5,
    });
  });
});

describe("the onboarding steps", () => {
  const steps = async (organizationId: string) => {
    const { setupStatus } = await getSetupStatus(organizationId);
    const { hasContact, hasBroadcast, hasWorkflow } = setupStatus;
    return { hasContact, hasBroadcast, hasWorkflow };
  };

  it("are open when only another organization has rows", async () => {
    const { own } = await createOrganization();
    const other = await createOrganization();
    await addContacts(other.own, 1);
    await addWorkflows(other.own, ["a"]);
    await addBroadcasts(other.own, { channel: "email", status: "completed" });

    expect(await steps(own.organizationId)).toEqual({
      hasContact: false,
      hasBroadcast: false,
      hasWorkflow: false,
    });
  });

  it("are done when a tenant has a contact and a workflow", async () => {
    const { own, theirs } = await createOrganization();
    await addContacts(theirs, 1);
    await addWorkflows(theirs, ["a"]);

    expect(await steps(own.organizationId)).toMatchObject({
      hasContact: true,
      hasWorkflow: true,
    });
  });

  it("ask for an email broadcast that was started", async () => {
    const { own, theirs } = await createOrganization();
    await addBroadcasts(
      own,
      { channel: "email", status: "draft" },
      { channel: "sms", status: "completed" }
    );
    expect((await steps(own.organizationId)).hasBroadcast).toBe(false);

    await addBroadcasts(theirs, { channel: "email", status: "completed" });
    expect((await steps(own.organizationId)).hasBroadcast).toBe(true);
  });
});

describe("the first activation event", () => {
  const kinds = [
    {
      event: "activation_first_contact",
      add: (owner: Owner) => addContacts(owner, 1),
      track: (id: string) => trackContactCreated(USER.email, id),
    },
    {
      event: "activation_first_automation",
      add: (owner: Owner) => addWorkflows(owner, ["a"]),
      track: (id: string) => trackWorkflowCreated(USER.email, id),
    },
    {
      event: "activation_first_broadcast",
      // The draft doesn't count, and the channel doesn't matter.
      add: (owner: Owner) =>
        addBroadcasts(owner, { channel: "sms", status: "completed" }),
      track: async (id: string) => {
        await addBroadcasts(
          { organizationId: id, tenantId: null },
          { channel: "email", status: "draft" }
        );
        await trackBroadcastCreated(USER.email, id, {
          channel: "sms",
          recipientCount: 1,
        });
      },
    },
  ];

  it.each(kinds)(
    "$event is sent for the only row, also when it's a tenant's",
    async ({ event, add, track }) => {
      const { theirs } = await createOrganization();
      const other = await createOrganization();
      await add(theirs);
      await add(other.own);

      await track(theirs.organizationId);

      expect(captured).toContain(event);
    }
  );

  it.each(kinds)(
    "$event isn't sent when a tenant had a row before",
    async ({ event, add, track }) => {
      const { own, theirs } = await createOrganization();
      await add(theirs);
      await add(own);

      await track(own.organizationId);

      // The score is the last event, so the function got to its end.
      expect(captured).toContain("activation_score_updated");
      expect(captured).not.toContain(event);
    }
  );
});

describe("the list of templates", () => {
  it("counts the started broadcasts and the workflows of the organization and its tenants", async () => {
    const { own, theirs } = await createOrganization();
    const other = await createOrganization();
    const used = `${own.organizationId}-used`;
    const unused = `${own.organizationId}-unused`;
    await db.insert(template).values(
      [used, unused].map((id) => ({
        id,
        organizationId: own.organizationId,
        name: id,
        content: {},
      }))
    );
    const broadcast = (status: "completed" | "draft") => ({
      emailTemplateId: used,
      status,
    });
    await addBroadcasts(own, broadcast("completed"), broadcast("draft"));
    await addBroadcasts(theirs, broadcast("completed"), broadcast("completed"));
    await addBroadcasts(other.own, broadcast("completed"));
    const send = (id: string): WorkflowStep => ({
      id,
      type: "send_email",
      name: "Send",
      position: { x: 0, y: 0 },
      config: { type: "send_email", templateId: used },
    });
    await addWorkflows(own, ["Own"], [send("first"), send("second")]);
    await addWorkflows(theirs, ["Theirs"], [send("first")]);
    await addWorkflows(other.own, ["Other"], [send("first")]);

    const response = await listTemplates(new Request("http://localhost/"), {
      params: Promise.resolve({ orgSlug: own.organizationId }),
    });

    const templates: {
      id: string;
      broadcastCount: number;
      automationCount: number;
      automationNames: string[];
    }[] = await response.json();
    const usage = templates.map(
      ({ id, broadcastCount, automationCount, automationNames }) => ({
        id,
        broadcastCount,
        automationCount,
        automationNames: automationNames.sort(),
      })
    );
    expect(usage).toHaveLength(2);
    expect(usage).toEqual(
      expect.arrayContaining([
        {
          id: used,
          broadcastCount: 3,
          automationCount: 2,
          automationNames: ["Own", "Theirs"],
        },
        {
          id: unused,
          broadcastCount: 0,
          automationCount: 0,
          automationNames: [],
        },
      ])
    );
  });
});

describe("the invitation email", () => {
  it("names the contacts of the organization and its tenants", async () => {
    const { own, theirs } = await createOrganization();
    const other = await createOrganization();
    await addContacts(own, 1);
    await addContacts(theirs, 2);
    await addContacts(other.own, 1);

    const result = await inviteMember(
      `invited-${PREFIX}@example.com`,
      "member",
      own.organizationId
    );

    expect(result).toMatchObject({ success: true });
    expect(sendInvitationEmail).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        workspaceContext: expect.objectContaining({ contactCount: 3 }),
      })
    );
  });
});
