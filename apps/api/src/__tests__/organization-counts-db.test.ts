/**
 * The numbers of the whole organization (real DB): the contact limit, the
 * workflow limit of a push and the "first" activation events. They count a
 * tenant's rows too, and never another organization's.
 */

import {
  contact,
  db,
  hashContactValue,
  organization,
  template,
  tenant,
  workflow,
} from "@wraps/db";
import { inArray } from "drizzle-orm";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { checkWorkflowPushLimit } from "../(ee)/lib/workflow-limit";
import { trackFirstResourceCreated } from "../lib/activation-tracking";
import { checkContactLimitForOrg } from "../services/contact-limits";

const PREFIX = `org-counts-${crypto.randomUUID().slice(0, 8)}`;
const ORG = `${PREFIX}-org`;
const OTHER_ORG = `${PREFIX}-other`;
const TENANT = crypto.randomUUID();

const captured = vi.hoisted((): string[] => []);
vi.mock("../lib/posthog", () => ({
  getPostHogClient: () => ({
    capture: ({ event }: { event: string }) => captured.push(event),
    groupIdentify: () => {},
  }),
}));

type Owner = { organizationId: string; tenantId: string | null };
const own: Owner = { organizationId: ORG, tenantId: null };
const theirs: Owner = { organizationId: ORG, tenantId: TENANT };
const other: Owner = { organizationId: OTHER_ORG, tenantId: null };

const addContacts = (owner: Owner, number: number) =>
  db.insert(contact).values(
    Array.from({ length: number }, () => {
      const email = `${crypto.randomUUID()}@example.com`;
      return { ...owner, email, emailHash: hashContactValue(email) };
    })
  );

const addWorkflow = (owner: Owner, slug: string) =>
  db.insert(workflow).values({ ...owner, name: slug, slug });

const addTemplate = ({ organizationId }: Owner) =>
  db.insert(template).values({ organizationId, name: "News", content: {} });

beforeAll(async () => {
  vi.stubEnv("WRAPS_API_KEY", "");
  await db.insert(organization).values(
    [ORG, OTHER_ORG].map((id) => ({
      id,
      name: id,
      slug: id,
      createdAt: new Date(),
    }))
  );
  await db
    .insert(tenant)
    .values({ id: TENANT, organizationId: ORG, name: "Tenant" });
});

beforeEach(async () => {
  captured.length = 0;
  const organizations = [ORG, OTHER_ORG];
  await db
    .delete(workflow)
    .where(inArray(workflow.organizationId, organizations));
  await db
    .delete(template)
    .where(inArray(template.organizationId, organizations));
});

afterAll(async () => {
  vi.unstubAllEnvs();
  await db
    .delete(organization)
    .where(inArray(organization.id, [ORG, OTHER_ORG]));
});

describe("the contact limit", () => {
  it("counts the contacts of the organization and its tenants", async () => {
    await addContacts(own, 1);
    await addContacts(theirs, 2);
    await addContacts(other, 1);

    expect(await checkContactLimitForOrg(ORG, "free")).toMatchObject({
      allowed: true,
      current: 3,
    });
  });
});

describe("the workflow limit of a push", () => {
  const push = (...slugs: string[]) =>
    checkWorkflowPushLimit(db, { organizationId: ORG, planId: "free", slugs });

  it("counts the workflows of the organization and its tenants", async () => {
    await addWorkflow(own, "own");
    await addWorkflow(theirs, "theirs");
    await addWorkflow(other, "other");

    expect(await push("new", "newer", "new")).toMatchObject({
      allowed: false,
      limit: 2,
      current: 2,
      newCount: 2,
    });
  });

  it("doesn't count a slug that a tenant's workflow uses as a new one", async () => {
    await addWorkflow(own, "own");
    await addWorkflow(theirs, "theirs");

    expect(await push("own", "theirs")).toEqual({ allowed: true });
    expect(await push("own", "theirs", "new")).toMatchObject({
      allowed: false,
      newCount: 1,
    });
  });

  it("counts a slug that only another organization uses as a new one", async () => {
    await addWorkflow(own, "own");
    await addWorkflow(own, "second");
    await addWorkflow(other, "other");

    expect(await push("other")).toMatchObject({ allowed: false, newCount: 1 });
  });

  it("allows a push without workflows at the limit", async () => {
    await addWorkflow(own, "own");
    await addWorkflow(theirs, "theirs");

    expect(await push()).toEqual({ allowed: true });
  });
});

describe("the first activation event of the organization", () => {
  it("is sent for the only workflow, also when it's a tenant's", async () => {
    await addWorkflow(theirs, "theirs");
    await addWorkflow(other, "other");
    // A count of the wrong table would see none, or two.
    await addTemplate(own);
    await addTemplate(own);

    await trackFirstResourceCreated(ORG, "workflow", "cli");

    expect(captured).toEqual(["activation_first_automation"]);
  });

  it("isn't sent when a tenant had a workflow before", async () => {
    await addWorkflow(theirs, "theirs");
    await addWorkflow(own, "own");

    await trackFirstResourceCreated(ORG, "workflow", "cli");

    expect(captured).toEqual([]);
  });

  it("is sent for the only template", async () => {
    await addTemplate(own);
    await addTemplate(other);
    await addWorkflow(own, "own");
    await addWorkflow(own, "second");

    await trackFirstResourceCreated(ORG, "template", "cli");

    expect(captured).toEqual(["activation_first_template"]);
  });

  it("isn't sent for the second template", async () => {
    await addTemplate(own);
    await addTemplate(own);

    await trackFirstResourceCreated(ORG, "template", "cli");

    expect(captured).toEqual([]);
  });
});
