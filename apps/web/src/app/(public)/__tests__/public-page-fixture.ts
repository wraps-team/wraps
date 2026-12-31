import {
  awsAccount,
  contact,
  contactTopic,
  db,
  organization,
  type TenantScope,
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

  return {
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

    /** Everything else is deleted with its organization. */
    async cleanup() {
      await db
        .delete(organization)
        .where(inArray(organization.id, organizationIds));
    },
  };
}

/** What `notFound()` throws. */
export const NOT_FOUND = { digest: "NEXT_HTTP_ERROR_FALLBACK;404" };
