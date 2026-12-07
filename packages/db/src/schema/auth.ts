import { relations } from "drizzle-orm";
import {
  boolean,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
} from "drizzle-orm/pg-core";

export const user = pgTable("user", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  email: text("email").notNull().unique(),
  emailVerified: boolean("email_verified").notNull(),
  image: text("image"),
  createdAt: timestamp("created_at").notNull(),
  updatedAt: timestamp("updated_at").notNull(),
  twoFactorEnabled: boolean("two_factor_enabled"),
  lastLoginMethod: text("last_login_method"),
  // Stripe plugin field
  stripeCustomerId: text("stripe_customer_id"),
  // Phone number for SMS notifications (E.164 format, e.g., +14155551234)
  phoneNumber: text("phone_number"),
  // Whether to send SMS alerts on new device/IP login
  loginAlertsEnabled: boolean("login_alerts_enabled").default(false),
  // Admin plugin fields, kept while the admin() plugin is registered. Nothing
  // writes them: @better-auth/scim never sets `banned`, and SCIM
  // deprovisioning removes the user's member row in that org instead.
  role: text("role"),
  banned: boolean("banned").default(false),
  banReason: text("ban_reason"),
  banExpires: timestamp("ban_expires"),
});

export const session = pgTable("session", {
  id: text("id").primaryKey(),
  expiresAt: timestamp("expires_at").notNull(),
  token: text("token").notNull().unique(),
  createdAt: timestamp("created_at").notNull(),
  updatedAt: timestamp("updated_at").notNull(),
  ipAddress: text("ip_address"),
  userAgent: text("user_agent"),
  userId: text("user_id")
    .notNull()
    .references(() => user.id, { onDelete: "cascade" }),
  activeOrganizationId: text("active_organization_id"),
  // Admin plugin field — required by its schema even though impersonation is
  // never exposed (adminRoles is empty; see packages/auth/src/index.ts).
  impersonatedBy: text("impersonated_by"),
  // When this session last proved who the user is: set at sign-in and by
  // step-up re-verify (@wraps/auth/step-up/session). Null means stale. Not
  // declared to better-auth (it never writes it), but the Drizzle adapter
  // selects and returns every column declared here, so migration 0103 must
  // reach production before code that declares this column deploys.
  verifiedAt: timestamp("verified_at"),
});

export const account = pgTable("account", {
  id: text("id").primaryKey(),
  accountId: text("account_id").notNull(),
  providerId: text("provider_id").notNull(),
  userId: text("user_id")
    .notNull()
    .references(() => user.id, { onDelete: "cascade" }),
  accessToken: text("access_token"),
  refreshToken: text("refresh_token"),
  idToken: text("id_token"),
  accessTokenExpiresAt: timestamp("access_token_expires_at"),
  refreshTokenExpiresAt: timestamp("refresh_token_expires_at"),
  scope: text("scope"),
  password: text("password"),
  createdAt: timestamp("created_at").notNull(),
  updatedAt: timestamp("updated_at").notNull(),
});

export const verification = pgTable("verification", {
  id: text("id").primaryKey(),
  identifier: text("identifier").notNull(),
  value: text("value").notNull(),
  expiresAt: timestamp("expires_at").notNull(),
  createdAt: timestamp("created_at"),
  updatedAt: timestamp("updated_at"),
});

// Passkey plugin tables
export const passkey = pgTable("passkey", {
  id: text("id").primaryKey(),
  name: text("name"),
  publicKey: text("public_key").notNull(),
  userId: text("user_id")
    .notNull()
    .references(() => user.id, { onDelete: "cascade" }),
  credentialID: text("credential_id").notNull(),
  counter: integer("counter").notNull(),
  deviceType: text("device_type").notNull(),
  backedUp: boolean("backed_up").notNull(),
  transports: text("transports"),
  createdAt: timestamp("created_at").notNull(),
  aaguid: text("aaguid"),
});

// Two-factor authentication plugin tables
export const twoFactor = pgTable("two_factor", {
  id: text("id").primaryKey(),
  secret: text("secret").notNull(),
  backupCodes: text("backup_codes").notNull(),
  userId: text("user_id")
    .notNull()
    .references(() => user.id, { onDelete: "cascade" }),
  verified: boolean("verified").default(true),
  // Account lockout fields — written on every sign-in verification attempt
  failedVerificationCount: integer("failed_verification_count").default(0),
  lockedUntil: timestamp("locked_until"),
});

// Device authorization plugin table (CLI device flow)
export const deviceCode = pgTable("device_code", {
  id: text("id").primaryKey(),
  deviceCode: text("device_code").notNull(),
  userCode: text("user_code").notNull(),
  userId: text("user_id"),
  expiresAt: timestamp("expires_at").notNull(),
  status: text("status").notNull(),
  lastPolledAt: timestamp("last_polled_at"),
  pollingInterval: integer("polling_interval"),
  clientId: text("client_id"),
  scope: text("scope"),
});

// Organization plugin tables
export const organization = pgTable("organization", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  slug: text("slug").unique(),
  logo: text("logo"),
  brandColor: text("brand_color"), // Hex color for branding (e.g., "#3b82f6")
  metadata: text("metadata"),
  stripeOrganizationId: text("stripe_organization_id"),
  // The org's own Stripe customer (better-auth stripe organization mode).
  // Unrelated to `stripeOrganizationId` above.
  stripeCustomerId: text("stripe_customer_id"),
  createdAt: timestamp("created_at").notNull(),
});

export const member = pgTable("member", {
  id: text("id").primaryKey(),
  organizationId: text("organization_id")
    .notNull()
    .references(() => organization.id, { onDelete: "cascade" }),
  userId: text("user_id")
    .notNull()
    .references(() => user.id, { onDelete: "cascade" }),
  role: text("role").notNull(),
  createdAt: timestamp("created_at").notNull(),
});

export const invitation = pgTable("invitation", {
  id: text("id").primaryKey(),
  organizationId: text("organization_id")
    .notNull()
    .references(() => organization.id, { onDelete: "cascade" }),
  email: text("email").notNull(),
  role: text("role"),
  status: text("status").notNull(),
  expiresAt: timestamp("expires_at").notNull(),
  inviterId: text("inviter_id")
    .notNull()
    .references(() => user.id, { onDelete: "cascade" }),
  createdAt: timestamp("created_at").defaultNow().notNull(),
});

// Access Control plugin table (DAC)
export const statement = pgTable("statement", {
  id: text("id").primaryKey(),
  userId: text("user_id").references(() => user.id, { onDelete: "cascade" }),
  organizationId: text("organization_id")
    .notNull()
    .references(() => organization.id, { onDelete: "cascade" }),
  roleId: text("role_id"),
  effect: text("effect").notNull(), // 'allow' | 'deny'
  action: text("action").notNull(),
  resource: text("resource").notNull(),
  condition: text("condition"), // JSON string
  expiresAt: timestamp("expires_at"),
  createdAt: timestamp("created_at").notNull(),
  updatedAt: timestamp("updated_at").notNull(),
});

// Stripe plugin subscription table
export const subscription = pgTable(
  "subscription",
  {
    id: text("id").primaryKey(),
    plan: text("plan").notNull(),
    referenceId: text("reference_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    stripeCustomerId: text("stripe_customer_id"),
    stripeSubscriptionId: text("stripe_subscription_id"),
    status: text("status").notNull(), // 'active' | 'trialing' | 'canceled' | 'past_due' etc.
    periodStart: timestamp("period_start"),
    periodEnd: timestamp("period_end"),
    cancelAtPeriodEnd: boolean("cancel_at_period_end"),
    seats: integer("seats"),
    trialStart: timestamp("trial_start"),
    trialEnd: timestamp("trial_end"),
    annual: boolean("annual").default(false), // true for annual billing, false for monthly
    cancelAt: timestamp("cancel_at"),
    canceledAt: timestamp("canceled_at"),
    endedAt: timestamp("ended_at"),
    billingInterval: text("billing_interval"),
    stripeScheduleId: text("stripe_schedule_id"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
  },
  (table) => [
    // Postgres does not index a foreign key automatically, and this table had
    // only its primary key. The SES webhook looks a subscription up by
    // referenceId on every inbound event (lib/subscription-gate.ts), which
    // made that an unindexed scan on the API's highest-volume path.
    index("subscription_reference_id_idx").on(table.referenceId),
  ]
);

// @byo-oss/notifications plugin tables (in-app inbox, email/SMS delivery,
// presence). Field names and shapes are owned by the plugin's schema
// (https://github.com/byo-oss/notifications, docs/schema.mdx); the plugin
// reads these by export name, so keep the exports and columns in step with it.
//
// Exception to the organizationId rule in packages/db/CLAUDE.md: these tables
// carry no organizationId. The plugin defines their shape and deletes a
// user's rows through the userId foreign keys. Organization cleanup reaches
// notifications through notification.organizationId.
export const notification = pgTable(
  "notification",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    organizationId: text("organization_id").references(() => organization.id, {
      onDelete: "cascade",
    }),
    type: text("type").notNull(),
    title: text("title").notNull(),
    body: text("body"),
    href: text("href"),
    data: jsonb("data").$type<Record<string, unknown>>(),
    read: boolean("read").default(false).notNull(),
    seenAt: timestamp("seen_at"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (table) => [
    index("notification_org_idx").on(table.organizationId),
    index("notification_user_read_idx").on(table.userId, table.read),
    // The three below are declared here so drizzle tracks them, but created
    // out-of-band, CONCURRENTLY, via scripts/index-manifest.ts (notification is
    // an existing table).
    // Organization cleanup and export look notifications up by org, then by time.
    index("notification_org_created_idx").on(
      table.organizationId,
      table.createdAt
    ),
    // The inbox list query: one user's notifications, newest first.
    index("notification_user_created_idx").on(table.userId, table.createdAt),
    // Time-ordered scans across all notifications (retention, backfills).
    index("notification_created_idx").on(table.createdAt),
  ]
);

export const notificationDelivery = pgTable(
  "notification_delivery",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    notificationId: text("notification_id")
      .notNull()
      .references(() => notification.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    type: text("type").notNull(),
    channel: text("channel").notNull(),
    // pending | sending | sent | skipped | failed
    status: text("status").notNull(),
    scheduledFor: timestamp("scheduled_for").notNull(),
    attempts: integer("attempts").default(0).notNull(),
    claimedAt: timestamp("claimed_at"),
    sentAt: timestamp("sent_at"),
    detail: text("detail"),
    createdAt: timestamp("created_at").notNull(),
  },
  (table) => [
    // The email sweep: status + due time.
    index("notification_delivery_due_idx").on(table.status, table.scheduledFor),
    // Throttling: recent sends per user, type and channel.
    index("notification_delivery_throttle_idx").on(
      table.userId,
      table.type,
      table.channel,
      table.sentAt
    ),
    // Postgres does not index foreign keys on its own.
    index("notification_delivery_notification_idx").on(table.notificationId),
  ]
);

export const inboxPresence = pgTable("inbox_presence", {
  id: text("id")
    .primaryKey()
    .$defaultFn(() => crypto.randomUUID()),
  userId: text("user_id")
    .notNull()
    .unique()
    .references(() => user.id, { onDelete: "cascade" }),
  lastSeenAt: timestamp("last_seen_at").notNull(),
});

// Relations
export const userRelations = relations(user, ({ many }) => ({
  sessions: many(session),
  accounts: many(account),
  passkeys: many(passkey),
  twoFactors: many(twoFactor),
  members: many(member, {
    relationName: "userMemberships",
  }),
  invitations: many(invitation),
  statements: many(statement),
}));

export const sessionRelations = relations(session, ({ one }) => ({
  user: one(user, {
    fields: [session.userId],
    references: [user.id],
  }),
}));

export const accountRelations = relations(account, ({ one }) => ({
  user: one(user, {
    fields: [account.userId],
    references: [user.id],
  }),
}));

export const passkeyRelations = relations(passkey, ({ one }) => ({
  user: one(user, {
    fields: [passkey.userId],
    references: [user.id],
  }),
}));

export const twoFactorRelations = relations(twoFactor, ({ one }) => ({
  user: one(user, {
    fields: [twoFactor.userId],
    references: [user.id],
  }),
}));

export const memberRelations = relations(member, ({ one }) => ({
  organization: one(organization, {
    fields: [member.organizationId],
    references: [organization.id],
  }),
  user: one(user, {
    fields: [member.userId],
    references: [user.id],
    relationName: "userMemberships",
  }),
}));

export const invitationRelations = relations(invitation, ({ one }) => ({
  organization: one(organization, {
    fields: [invitation.organizationId],
    references: [organization.id],
  }),
  inviter: one(user, {
    fields: [invitation.inviterId],
    references: [user.id],
  }),
}));

export const statementRelations = relations(statement, ({ one }) => ({
  user: one(user, {
    fields: [statement.userId],
    references: [user.id],
  }),
  organization: one(organization, {
    fields: [statement.organizationId],
    references: [organization.id],
  }),
}));

export const notificationRelations = relations(notification, ({ one }) => ({
  user: one(user, {
    fields: [notification.userId],
    references: [user.id],
  }),
  organization: one(organization, {
    fields: [notification.organizationId],
    references: [organization.id],
  }),
}));

export const subscriptionRelations = relations(subscription, ({ one }) => ({
  // referenceId points to organization ID for org subscriptions
  organization: one(organization, {
    fields: [subscription.referenceId],
    references: [organization.id],
  }),
}));

// Note: organizationRelations is defined in app.ts with all relations (extension, awsAccounts, etc.)
