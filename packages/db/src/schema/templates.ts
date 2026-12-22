import { relations, sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  foreignKey,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
} from "drizzle-orm/pg-core";
import { apiKey, awsAccount } from "./app";
import { organization, user } from "./auth";

// Enums
export const templateStatusEnum = pgEnum("template_status", [
  "DRAFT",
  "PUBLISHED",
  "ARCHIVED",
]);
export const emailTypeEnum = pgEnum("email_type", [
  "marketing", // Includes unsubscribe headers/footer, subject to opt-out
  "transactional", // No unsubscribe (password resets, order confirmations, etc.)
]);
export const variableTypeEnum = pgEnum("variable_type", [
  "TEXT",
  "NUMBER",
  "BOOLEAN",
  "DATE",
  "URL",
  "EMAIL",
]);

// Templates table
export const template = pgTable(
  "template",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),

    // Multi-tenant: organization-scoped
    organizationId: text("organization_id")
      .references(() => organization.id, { onDelete: "cascade" })
      .notNull(),

    name: text("name").notNull(),
    description: text("description"),
    subject: text("subject"), // Email subject line (supports variables like {{firstName}})
    previewText: text("preview_text"), // Preview text shown after subject in email clients

    // Email type determines compliance behavior
    emailType: emailTypeEnum("email_type").default("marketing").notNull(), // marketing = unsubscribe headers, transactional = no unsubscribe

    // Channel: email or sms
    channel: text("channel")
      .$type<"email" | "sms">()
      .default("email")
      .notNull(),

    // Single content field (Yjs-compatible structure)
    content: jsonb("content").$type<Record<string, unknown>>().notNull(),

    // Rendered outputs (cached for performance)
    compiledHtml: text("compiled_html"),
    compiledText: text("compiled_text"),

    // Variables and test data
    variables: jsonb("variables")
      .$type<Record<string, unknown>[]>()
      .default([]),
    testData: jsonb("test_data").$type<Record<string, unknown>>().default({}),

    // Collaboration fields (ready but unused)
    roomId: text("room_id"),
    isCollaborative: boolean("is_collaborative").default(false).notNull(),

    // AI generation metadata
    aiGenerated: boolean("ai_generated").default(false).notNull(),
    aiConversationId: text("ai_conversation_id"),

    // Brand kit preference
    brandKitId: text("brand_kit_id").references(() => brandKit.id, {
      onDelete: "set null",
    }),

    // SES publishing
    sesTemplateName: text("ses_template_name"), // Name of template in AWS SES (e.g., "wraps-{id}")
    publishedAt: timestamp("published_at"), // When last published to SES

    // Metadata
    status: templateStatusEnum("status").default("DRAFT").notNull(),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
    createdBy: text("created_by").references(() => user.id, {
      onDelete: "set null",
    }),
    lastEditedBy: text("last_edited_by").references(() => user.id, {
      onDelete: "set null",
    }),

    // Templates-as-code (CLI push)
    slug: text("slug"),
    source: text("source"), // React Email TSX source
    sourceFormat: text("source_format")
      .$type<"tiptap" | "react-email">()
      .default("react-email")
      .notNull(),
    sourceHash: text("source_hash"), // SHA256 for change detection
    pushedFromCli: boolean("pushed_from_cli").default(false).notNull(),
    lastPushedAt: timestamp("last_pushed_at"),
    cliProjectPath: text("cli_project_path"), // e.g. "templates/welcome.tsx"
    lastEditedFrom: text("last_edited_from").$type<
      "cli" | "dashboard" | "api"
    >(),

    // Template editor (design §1.3-1.4, written by @wraps/template-store).
    // bundleHash, libraryImports, visualEditable and engineIssues describe the
    // last compile, not the current library: a library write rewrites no
    // template row, so they go stale on purpose. The ops path computes the
    // current hash and never reads this column.
    // sha256 over the entry's sourceHash plus the sorted path:sourceHash of
    // every library file it imports; null when the engine could not compile
    // the template ("unknown", never "behind").
    bundleHash: text("bundle_hash"),
    // bundleHash of the bundle the last publish sent to SES; null = unknown.
    publishedBundleHash: text("published_bundle_hash"),
    // template_library_file paths in the entry's import closure; null = not
    // computed yet. Deliberately no '{}' default: drizzle-kit 0.31 introspects
    // an empty text[] default as '{""}', so every push would re-apply it.
    libraryImports: text("library_imports").array(),
    // True when the server's engine compiled the source (and, for a CLI push,
    // produced the CLI's HTML), so the visual editor may edit it.
    visualEditable: boolean("visual_editable").default(false).notNull(),
    // Why the engine could not compile it, or a CLI/engine HTML mismatch.
    engineIssues: jsonb("engine_issues")
      .$type<TemplateEngineIssue[]>()
      .default(sql`'[]'::jsonb`)
      .notNull(),
    // One entry per variable, derived by the engine when it compiled this
    // row's compiled_html (plan 099a); null = not derived (never compiled
    // since, not compiled, or a CLI push whose HTML differs from the engine's).
    variableSchema:
      jsonb("variable_schema").$type<TemplateVariableSchemaEntry[]>(),
  },
  (table) => [
    index("template_org_idx").on(table.organizationId),
    index("template_status_updated_at_idx").on(table.status, table.updatedAt),
    index("template_created_by_idx").on(table.createdBy),
    uniqueIndex("template_room_id_idx").on(table.roomId),
    uniqueIndex("template_org_slug_idx").on(table.organizationId, table.slug),
  ]
);

// Template versions table
export const templateVersion = pgTable(
  "template_version",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),

    templateId: text("template_id")
      .notNull()
      .references(() => template.id, { onDelete: "cascade" }),

    content: jsonb("content").$type<Record<string, unknown>>().notNull(),
    source: text("source"),
    compiledHtml: text("compiled_html"),
    version: integer("version").notNull(),

    createdAt: timestamp("created_at").defaultNow().notNull(),
    createdBy: text("created_by").references(() => user.id, {
      onDelete: "set null",
    }),
    changeNote: text("change_note"),
    sourceHash: text("source_hash"),
    // { [library path]: sourceHash } this version compiled with.
    libraryHashes: jsonb("library_hashes").$type<Record<string, string>>(),
    lastEditedFrom: text("last_edited_from").$type<
      "cli" | "dashboard" | "api"
    >(),
    // The variable schema written beside this version (plan 099a); null =
    // not derived. Not read for sending: 099b reads the template row's.
    variableSchema:
      jsonb("variable_schema").$type<TemplateVariableSchemaEntry[]>(),
  },
  (table) => [
    uniqueIndex("template_version_template_version_idx").on(
      table.templateId,
      table.version
    ),
    index("template_version_template_created_at_idx").on(
      table.templateId,
      table.createdAt
    ),
  ]
);

// The SES templates Wraps may write, per AWS account and region. Wraps updates
// a template in a customer's SES account only when a claim exists for that
// account, region and name, and deletes it only when `createdByWrapsAt` is set:
// our own Create succeeded there. A claim with a null `createdByWrapsAt` was
// recorded for a template Wraps published before claims existed; it allows
// updates, never a delete. SES names come from the display name and are shared
// by same-name templates, so a claim is keyed by name, and `templateId` (the
// template that recorded it) is kept for the audit trail only.
export const sesTemplateClaim = pgTable(
  "ses_template_claim",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),

    organizationId: text("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),

    // aws_account.id (the row id), not the 12-digit account number.
    awsAccountId: text("aws_account_id")
      .notNull()
      .references(() => awsAccount.id, { onDelete: "cascade" }),

    region: text("region").notNull(),
    templateName: text("template_name").notNull(),

    templateId: text("template_id").references(() => template.id, {
      onDelete: "set null",
    }),

    createdByWrapsAt: timestamp("created_by_wraps_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    uniqueIndex("ses_template_claim_account_region_name_idx").on(
      table.awsAccountId,
      table.region,
      table.templateName
    ),
    index("ses_template_claim_org_name_idx").on(
      table.organizationId,
      table.templateName
    ),
  ]
);

// The org's template component library (design §1.2): files keyed by their
// path relative to the CLI's wraps/ directory, e.g.
// "templates/_components/footer.tsx" or "brand.ts".
export const templateLibraryFile = pgTable(
  "template_library_file",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    organizationId: text("organization_id")
      .references(() => organization.id, { onDelete: "cascade" })
      .notNull(),
    path: text("path").notNull(),
    source: text("source").notNull(),
    sourceHash: text("source_hash").notNull(),
    lastEditedFrom: text("last_edited_from").$type<
      "cli" | "dashboard" | "api"
    >(),
    lastEditedBy: text("last_edited_by").references(() => user.id, {
      onDelete: "set null",
    }),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex("template_library_file_org_path_idx").on(
      table.organizationId,
      table.path
    ),
  ]
);

export const templateLibraryFileVersion = pgTable(
  "template_library_file_version",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    // FK declared below with an explicit name: the generated one is longer
    // than Postgres's 63-byte identifier limit, so the stored name would be
    // truncated and every drizzle-kit push would drop and re-add it.
    libraryFileId: text("library_file_id").notNull(),
    source: text("source").notNull(),
    sourceHash: text("source_hash").notNull(),
    version: integer("version").notNull(),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    createdBy: text("created_by").references(() => user.id, {
      onDelete: "set null",
    }),
  },
  (table) => [
    foreignKey({
      name: "template_library_file_version_file_fk",
      columns: [table.libraryFileId],
      foreignColumns: [templateLibraryFile.id],
    }).onDelete("cascade"),
    uniqueIndex("template_library_file_version_file_version_idx").on(
      table.libraryFileId,
      table.version
    ),
  ]
);

// Reusable blocks table
export const reusableBlock = pgTable(
  "reusable_block",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),

    // Multi-tenant: organization-scoped
    organizationId: text("organization_id")
      .references(() => organization.id, { onDelete: "cascade" })
      .notNull(),

    name: text("name").notNull(),
    description: text("description"),
    category: text("category").default("custom").notNull(), // header, footer, cta, content, custom

    // The block content (TipTap JSON fragment)
    content: jsonb("content").$type<Record<string, unknown>>().notNull(),

    // Preview thumbnail (optional, base64 or URL)
    thumbnail: text("thumbnail"),

    // Metadata
    isPublic: boolean("is_public").default(false).notNull(),
    usageCount: integer("usage_count").default(0).notNull(),

    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
    createdBy: text("created_by").references(() => user.id, {
      onDelete: "set null",
    }),
  },
  (table) => [
    index("reusable_block_org_idx").on(table.organizationId),
    index("reusable_block_created_by_category_idx").on(
      table.createdBy,
      table.category
    ),
    index("reusable_block_public_category_idx").on(
      table.isPublic,
      table.category
    ),
  ]
);

// Template variables table (global variables available to all templates in org)
export const templateVariable = pgTable(
  "template_variable",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),

    // Multi-tenant: organization-scoped
    organizationId: text("organization_id")
      .references(() => organization.id, { onDelete: "cascade" })
      .notNull(),

    name: text("name").notNull(), // e.g., "firstName"
    label: text("label").notNull(), // e.g., "First Name"
    type: variableTypeEnum("type").notNull(),
    required: boolean("required").default(false).notNull(),
    fallback: text("fallback"), // Default value if not provided
    validation: jsonb("validation").$type<Record<string, unknown>>(), // JSON schema for validation

    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex("template_variable_org_name_idx").on(
      table.organizationId,
      table.name
    ),
  ]
);

// Brand Kit table
export const brandKit = pgTable(
  "brand_kit",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),

    organizationId: text("organization_id")
      .references(() => organization.id, { onDelete: "cascade" })
      .notNull(),

    name: text("name").notNull().default("Default"),

    // Visual identity
    logoUrl: text("logo_url"),
    primaryColor: text("primary_color").default("#5046e5").notNull(),
    secondaryColor: text("secondary_color").default("#6366f1").notNull(),
    backgroundColor: text("background_color").default("#ffffff").notNull(),
    textColor: text("text_color").default("#1f2937").notNull(),

    // Typography
    fontFamily: text("font_family").default("system-ui, sans-serif").notNull(),
    headingFontFamily: text("heading_font_family"),

    // Button styles
    buttonStyle: text("button_style").default("rounded").notNull(), // rounded, square, pill
    buttonRadius: text("button_radius").default("4px").notNull(),

    // Footer defaults
    companyName: text("company_name"),
    companyAddress: text("company_address"),
    socialLinks: jsonb("social_links")
      .$type<Array<{ platform: string; url: string }>>()
      .default([]),

    // Source domain (for auto-extraction)
    sourceDomain: text("source_domain"),
    autoExtracted: boolean("auto_extracted").default(false).notNull(),

    isDefault: boolean("is_default").default(false).notNull(),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
  },
  (table) => [
    index("brand_kit_org_idx").on(table.organizationId),
    index("brand_kit_default_idx").on(table.organizationId, table.isDefault),
  ]
);

// AI Conversation History table
export const aiConversation = pgTable(
  "ai_conversation",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),

    organizationId: text("organization_id")
      .references(() => organization.id, { onDelete: "cascade" })
      .notNull(),

    templateId: text("template_id").references(() => template.id, {
      onDelete: "cascade",
    }),

    // Conversation messages (array of { role, content })
    messages: jsonb("messages")
      .$type<Array<{ role: string; content: string }>>()
      .default([]),

    // Token usage tracking
    totalTokens: integer("total_tokens").default(0).notNull(),

    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
    createdBy: text("created_by").references(() => user.id, {
      onDelete: "set null",
    }),
  },
  (table) => [
    index("ai_conversation_org_idx").on(table.organizationId),
    index("ai_conversation_template_idx").on(table.templateId),
  ]
);

// Template editor ops (plan 089a, design §3.1): a draft holds an AI or MCP
// turn's staged edits to a template's entry file until a person keeps or
// discards it. v1 never edits library files, so only the entry is stored; its
// module set is the org library plus `entry`, rebuilt on each read.
export const templateDraft = pgTable(
  "template_draft",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    organizationId: text("organization_id")
      .references(() => organization.id, { onDelete: "cascade" })
      .notNull(),
    templateId: text("template_id")
      .references(() => template.id, { onDelete: "cascade" })
      .notNull(),
    // Client-generated (1-64 of [A-Za-z0-9_-]) or server-generated.
    turnId: text("turn_id").notNull(),
    // "api" for API-key callers, "dashboard" for sessions; plan 092 adds "ai".
    source: text("source").notNull(),
    // Display only (e.g. "claude-code"); never trusted for authorization.
    client: text("client"),
    // The template's computed bundleHash when the draft opened.
    baseBundleHash: text("base_bundle_hash").notNull(),
    baseEntry: text("base_entry").notNull(),
    entry: text("entry").notNull(),
    // bundleHash of the org library plus `entry`.
    bundleHash: text("bundle_hash").notNull(),
    status: text("status").$type<"open" | "kept" | "discarded">().notNull(),
    createdBy: text("created_by").references(() => user.id, {
      onDelete: "set null",
    }),
    apiKeyId: text("api_key_id").references(() => apiKey.id, {
      onDelete: "set null",
    }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    index("template_draft_org_template_status_idx").on(
      table.organizationId,
      table.templateId,
      table.status
    ),
    // The template FK's cascade deletes by template_id alone; the org-led
    // indexes can't serve it.
    index("template_draft_template_idx").on(table.templateId),
    uniqueIndex("template_draft_open_turn_idx")
      .on(table.organizationId, table.templateId, table.turnId)
      .where(sql`status = 'open'`),
  ]
);

// One row per ops apply call (one change a person keeps or undoes). `seq`
// orders a template's changes; `inverse` is the engine's exact undo and never
// leaves the server.
export const templateOp = pgTable(
  "template_op",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    organizationId: text("organization_id")
      .references(() => organization.id, { onDelete: "cascade" })
      .notNull(),
    templateId: text("template_id")
      .references(() => template.id, { onDelete: "cascade" })
      .notNull(),
    seq: bigint("seq", { mode: "number" }).notNull(),
    // Null for a direct commit.
    draftId: text("draft_id").references(() => templateDraft.id, {
      onDelete: "cascade",
    }),
    source: text("source").notNull(),
    client: text("client"),
    turnId: text("turn_id"),
    userId: text("user_id").references(() => user.id, {
      onDelete: "set null",
    }),
    apiKeyId: text("api_key_id").references(() => apiKey.id, {
      onDelete: "set null",
    }),
    ops: jsonb("ops").$type<unknown[]>().notNull(),
    inverse: jsonb("inverse").$type<unknown[]>().notNull(),
    baseBundleHash: text("base_bundle_hash").notNull(),
    resultBundleHash: text("result_bundle_hash").notNull(),
    status: text("status")
      .$type<"committed" | "staged" | "kept" | "undone" | "discarded">()
      .notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    uniqueIndex("template_op_org_template_seq_idx").on(
      table.organizationId,
      table.templateId,
      table.seq
    ),
    // Draft queries (change counts, staged rows, undo's lookup) and the
    // draft FK's cascade filter on draft_id; keep's last staged seq sorts by seq.
    index("template_op_draft_seq_idx").on(table.draftId, table.seq),
    // The template FK's cascade deletes by template_id alone.
    index("template_op_template_idx").on(table.templateId),
  ]
);

// Relations
export const templateRelations = relations(template, ({ one, many }) => ({
  organization: one(organization, {
    fields: [template.organizationId],
    references: [organization.id],
  }),
  createdByUser: one(user, {
    fields: [template.createdBy],
    references: [user.id],
    relationName: "templateCreatedBy",
  }),
  lastEditedByUser: one(user, {
    fields: [template.lastEditedBy],
    references: [user.id],
    relationName: "templateLastEditedBy",
  }),
  versions: many(templateVersion),
  aiConversation: one(aiConversation, {
    fields: [template.aiConversationId],
    references: [aiConversation.id],
  }),
  brandKitRef: one(brandKit, {
    fields: [template.brandKitId],
    references: [brandKit.id],
  }),
}));

export const templateVersionRelations = relations(
  templateVersion,
  ({ one }) => ({
    template: one(template, {
      fields: [templateVersion.templateId],
      references: [template.id],
    }),
    createdByUser: one(user, {
      fields: [templateVersion.createdBy],
      references: [user.id],
    }),
  })
);

export const templateLibraryFileRelations = relations(
  templateLibraryFile,
  ({ one, many }) => ({
    organization: one(organization, {
      fields: [templateLibraryFile.organizationId],
      references: [organization.id],
    }),
    lastEditedByUser: one(user, {
      fields: [templateLibraryFile.lastEditedBy],
      references: [user.id],
    }),
    versions: many(templateLibraryFileVersion),
  })
);

export const templateLibraryFileVersionRelations = relations(
  templateLibraryFileVersion,
  ({ one }) => ({
    libraryFile: one(templateLibraryFile, {
      fields: [templateLibraryFileVersion.libraryFileId],
      references: [templateLibraryFile.id],
    }),
    createdByUser: one(user, {
      fields: [templateLibraryFileVersion.createdBy],
      references: [user.id],
    }),
  })
);

export const reusableBlockRelations = relations(reusableBlock, ({ one }) => ({
  organization: one(organization, {
    fields: [reusableBlock.organizationId],
    references: [organization.id],
  }),
  createdByUser: one(user, {
    fields: [reusableBlock.createdBy],
    references: [user.id],
  }),
}));

export const templateVariableRelations = relations(
  templateVariable,
  ({ one }) => ({
    organization: one(organization, {
      fields: [templateVariable.organizationId],
      references: [organization.id],
    }),
  })
);

export const brandKitRelations = relations(brandKit, ({ one }) => ({
  organization: one(organization, {
    fields: [brandKit.organizationId],
    references: [organization.id],
  }),
}));

export const aiConversationRelations = relations(aiConversation, ({ one }) => ({
  organization: one(organization, {
    fields: [aiConversation.organizationId],
    references: [organization.id],
  }),
  template: one(template, {
    fields: [aiConversation.templateId],
    references: [template.id],
  }),
  createdByUser: one(user, {
    fields: [aiConversation.createdBy],
    references: [user.id],
  }),
}));

// Types
/**
 * One entry of template.engine_issues: an engine issue (`at` names the node
 * or file), or `code: "cli_html_mismatch"` when a CLI push's HTML differs
 * from the engine's.
 */
export type TemplateEngineIssue = {
  code?: string;
  at?: string;
  message?: string;
};
/**
 * One entry of template.variable_schema: `VariableSchemaEntry` from
 * @wraps/template-engine, without the API's read-time `label`.
 */
export type TemplateVariableSchemaEntry = {
  name: string;
  sesName: string;
  type: "string" | "number" | "boolean" | "unknown";
  required: boolean;
  example?: string | number | boolean;
  fallback?: string;
};
export type TemplateChannel = "email" | "sms";
export type EmailType = "marketing" | "transactional";
export type Template = typeof template.$inferSelect;
export type NewTemplate = typeof template.$inferInsert;
export type TemplateVersion = typeof templateVersion.$inferSelect;
export type NewTemplateVersion = typeof templateVersion.$inferInsert;
export type TemplateLibraryFile = typeof templateLibraryFile.$inferSelect;
export type NewTemplateLibraryFile = typeof templateLibraryFile.$inferInsert;
export type TemplateLibraryFileVersion =
  typeof templateLibraryFileVersion.$inferSelect;
export type ReusableBlock = typeof reusableBlock.$inferSelect;
export type NewReusableBlock = typeof reusableBlock.$inferInsert;
export type TemplateVariable = typeof templateVariable.$inferSelect;
export type NewTemplateVariable = typeof templateVariable.$inferInsert;
export type BrandKit = typeof brandKit.$inferSelect;
export type NewBrandKit = typeof brandKit.$inferInsert;
export type TemplateDraft = typeof templateDraft.$inferSelect;
export type NewTemplateDraft = typeof templateDraft.$inferInsert;
export type TemplateOp = typeof templateOp.$inferSelect;
export type NewTemplateOp = typeof templateOp.$inferInsert;
export type AIConversation = typeof aiConversation.$inferSelect;
export type NewAIConversation = typeof aiConversation.$inferInsert;
