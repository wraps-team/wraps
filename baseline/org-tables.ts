// Which organization check each database table needs. Every pgTable in
// packages/db/src/schema is in exactly one of `orgScoped`, `child` and `global`,
// by its export name; architecture.test.ts fails when one is missing or
// misplaced. `tenantOwned` and `throughTenantRow` name some of the same tables
// again.
//
// The org-scoped-*.grit rules carry their own copy of these names, because Grit
// can't import. The same test compares the copies with this file.

/** Tables with an `organizationId` column. Every query names it in its `where`. */
export const orgScoped = [
  "agent",
  "agentApprovalQueue",
  "aiConversation",
  "aiUsageLog",
  "aiUsageMonthly",
  "apiKey",
  "apiRateLimitWindow",
  "apiUsageDaily",
  "auditLog",
  "awsAccount",
  "awsMarketplaceSubscription",
  "batchSend",
  "brandKit",
  "contact",
  "contactEvent",
  "domainAuthCheck",
  "emailTemplate",
  "eventUsageMonthly",
  "invitation",
  "member",
  "messageSend",
  "messageSendDiagnostic",
  "messageUsageMonthly",
  "notification",
  "organizationExtension",
  "reusableBlock",
  "scimProvider",
  "segment",
  "sesTemplateClaim",
  "ssoProvider",
  "statement",
  "template",
  "templateDraft",
  "templateLibraryFile",
  "templateOp",
  "templateVariable",
  "tenant",
  "topic",
  "topicSettings",
  "workflow",
  "workflowExecution",
] as const;

/**
 * Tables without the column whose rows belong to a row of an organization's
 * table: child → parent. An update or delete carries a condition on the parent.
 */
export const child: Record<string, (typeof orgScoped)[number]> = {
  awsAccountPermission: "awsAccount",
  contactTopic: "contact",
  notificationDelivery: "notification",
  templateLibraryFileVersion: "templateLibraryFile",
  templateVersion: "template",
  workflowStepExecution: "workflowExecution",
};

/**
 * Tables that belong to a tenant: a `tenantId` column. Outside packages/db they
 * are queried through a repository function that takes a TenantScope.
 * architecture.test.ts compares this list with the schema.
 */
export const tenantOwned = [
  "batchSend",
  "contact",
  "segment",
  "topic",
  "workflow",
] as const;

/**
 * Tables without a `tenantId` column whose rows are deleted with a row of a
 * tenant-owned table, or of one of these: table → that table. `messageSend`
 * isn't here: a send stays when its contact is deleted.
 */
export const throughTenantRow: Record<string, string> = {
  contactEvent: "contact",
  contactTopic: "contact",
  workflowExecution: "contact",
  workflowStepExecution: "workflowExecution",
};

/**
 * Tables without the column and without a foreign key to an org-scoped table:
 * table → what its rows are, or what they are keyed by. Some rows still belong
 * to one organization, as in `subscription` and the SCIM tables; the lint
 * rules don't check queries on these tables.
 */
export const global: Record<string, string> = {
  account: "a user's sign-in accounts",
  deviceCode: "CLI sign-in, before an organization is known",
  inboxPresence: "one row per user",
  organization: "the organization itself, keyed by id",
  passkey: "a user's passkeys",
  scimConnectionBinding: "keyed by SCIM connection",
  scimGroup: "keyed by SCIM connection",
  scimGroupMember: "keyed by SCIM connection",
  scimIdentityTombstone: "keyed by SCIM connection",
  scimProjectionGrant: "keyed by SCIM connection",
  scimSubject: "keyed by user",
  scimUser: "keyed by SCIM connection",
  session: "a user's sessions",
  subscription: "keyed by referenceId, which holds the organization id",
  twoFactor: "a user's second factor",
  user: "users can be in several organizations",
  verification: "sign-in tokens",
  waitlist: "sign-ups without an account",
};
