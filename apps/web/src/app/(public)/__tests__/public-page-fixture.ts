import {
  awsAccount,
  contact,
  contactTopic,
  db,
  organization,
  ownScope,
  type TenantScope,
  tenant,
  topic,
} from "@wraps/db";
import { inArray } from "drizzle-orm";

type ContactValues = Omit<
  typeof contact.$inferInsert,
  "id" | "organizationId" | "tenantId" | "emailHash" | "phoneHash"
>;
type TopicValues = Omit<
  typeof topic.$inferInsert,
  "id" | "organizationId" | "tenantId" | "name" | "slug"
>;

/**
 * Rows for the public token pages. Every id, slug and hash carries a suffix of
 * this run, so files that run in parallel never share a row.
 */
export function createPublicPageFixture() {
  const run = crypto.randomUUID().slice(0, 8);
  const organizationIds: string[] = [];

  const fixture = {
    async organization(label: string) {
      const id = `public-pages-${label}-${run}`;
      const name = `${label} Org ${run}`;
      await db.insert(organization).values({
        id,
        name,
        slug: id,
        createdAt: new Date(),
      });
      organizationIds.push(id);
      return { id, name };
    },

    async tenant(organizationId: string, label: string): Promise<TenantScope> {
      const tenantId = `tenant-${label}-${run}`;
      await db
        .insert(tenant)
        .values({ id: tenantId, organizationId, name: label });
      return { organizationId, tenantId };
    },

    async contact(scope: TenantScope, label: string, values: ContactValues) {
      const id = `contact-${label}-${run}`;
      await db.insert(contact).values({
        ...values,
        ...scope,
        id,
        emailHash: values.email ? `email-hash-${label}-${run}` : null,
        phoneHash: values.phone ? `phone-hash-${label}-${run}` : null,
      });
      return id;
    },

    async topic(scope: TenantScope, label: string, values: TopicValues = {}) {
      const id = `topic-${label}-${run}`;
      const name = `${label} topic ${run}`;
      await db
        .insert(topic)
        .values({ ...values, ...scope, id, name, slug: `${label}-${run}` });
      return { id, name };
    },

    async link(
      contactId: string,
      topicId: string,
      values: Omit<
        typeof contactTopic.$inferInsert,
        "id" | "contactId" | "topicId"
      >
    ) {
      await db.insert(contactTopic).values({ ...values, contactId, topicId });
    },

    async smsAccount(organizationId: string) {
      await db.insert(awsAccount).values({
        id: `aws-${organizationId}`,
        organizationId,
        name: "SMS account",
        accountId: "123456789012",
        region: "us-east-1",
        roleArn: "arn:aws:iam::123456789012:role/wraps-console-access-role",
        externalId: `external-${organizationId}`,
        smsEnabled: true,
      });
    },

    /**
     * An organization with two tenants. The organization itself and each tenant
     * have one public topic.
     */
    async organizationWithTenants() {
      const org = await fixture.organization("shared");
      const own = ownScope(org.id);
      const a = await fixture.tenant(org.id, "a");
      const b = await fixture.tenant(org.id, "b");
      const doubleOptIn = { doubleOptIn: true };
      return {
        own: {
          scope: own,
          topic: await fixture.topic(own, "own", doubleOptIn),
        },
        a: { scope: a, topic: await fixture.topic(a, "tenant-a", doubleOptIn) },
        b: { scope: b, topic: await fixture.topic(b, "tenant-b", doubleOptIn) },
      };
    },

    /** Everything else is deleted with its organization. */
    async cleanup() {
      await db
        .delete(organization)
        .where(inArray(organization.id, organizationIds));
    },
  };
  return fixture;
}

export type OrganizationWithTenants = Awaited<
  ReturnType<
    ReturnType<typeof createPublicPageFixture>["organizationWithTenants"]
  >
>;

/** What `notFound()` throws. */
export const NOT_FOUND = { digest: "NEXT_HTTP_ERROR_FALLBACK;404" };
