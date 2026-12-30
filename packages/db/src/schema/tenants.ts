import { relations } from "drizzle-orm";
import { pgTable, text, timestamp, uniqueIndex } from "drizzle-orm/pg-core";
import { awsAccount } from "./app";
import { organization } from "./auth";

/**
 * Tenant: one customer of a platform that uses Wraps. It has the same name as
 * that customer's Amazon SES tenant.
 *
 * Rows that belong to a tenant carry a nullable `tenant_id` and reach it
 * through a composite (organization_id, tenant_id) foreign key to
 * `tenant_org_id_idx`, so a row can never point at another organization's
 * tenant.
 */
export const tenant = pgTable(
  "tenant",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    organizationId: text("organization_id")
      .references(() => organization.id, { onDelete: "cascade" })
      .notNull(),

    name: text("name").notNull(),
    displayName: text("display_name"),
    logo: text("logo"),
    brandColor: text("brand_color"),

    defaultFrom: text("default_from"),
    defaultFromName: text("default_from_name"),
    defaultReplyTo: text("default_reply_to"),
    defaultAwsAccountId: text("default_aws_account_id").references(
      () => awsAccount.id,
      { onDelete: "set null" }
    ),

    deletedAt: timestamp("deleted_at"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex("tenant_org_name_idx").on(table.organizationId, table.name),
    // Target of the composite foreign keys from the tenant-scoped tables.
    uniqueIndex("tenant_org_id_idx").on(table.organizationId, table.id),
  ]
);

export const tenantRelations = relations(tenant, ({ one }) => ({
  organization: one(organization, {
    fields: [tenant.organizationId],
    references: [organization.id],
  }),
  defaultAwsAccount: one(awsAccount, {
    fields: [tenant.defaultAwsAccountId],
    references: [awsAccount.id],
  }),
}));

export type Tenant = typeof tenant.$inferSelect;
export type NewTenant = typeof tenant.$inferInsert;
