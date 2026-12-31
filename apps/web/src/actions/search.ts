"use server";

import {
  brandKit,
  db,
  escapeIlike,
  ownScope,
  searchBroadcasts,
  searchContacts,
  searchSegments,
  searchTopics,
  searchWorkflows,
  template,
} from "@wraps/db";
import { and, eq, ilike, or } from "drizzle-orm";
import { checkFeatureAccess } from "@/lib/plan-limits";
import { orgAction } from "./shared/org-action";

export type SearchEntityType =
  | "contact"
  | "template"
  | "broadcast"
  | "workflow"
  | "segment"
  | "topic"
  | "brandKit";

export type SearchResultItem = {
  id: string;
  type: SearchEntityType;
  title: string;
  subtitle: string | null;
  status: string | null;
  url: string;
};

export type UniversalSearchResult =
  | { success: true; results: Record<SearchEntityType, SearchResultItem[]> }
  | { success: false; error: string };

const RESULTS_PER_TYPE = 5;

/**
 * Universal search across all Wraps entities
 */
export const universalSearch = orgAction(
  {
    name: "universalSearch",
    resource: "contacts",
    permission: ["read"],
    orgId: (organizationId: string, _query: string) => organizationId,
    onError: "Search failed",
  },
  async (
    ctx,
    organizationId: string,
    query: string
  ): Promise<UniversalSearchResult> => {
    const { orgSlug } = ctx.access;
    const scope = ownScope(organizationId);
    const term = query.trim();
    const pattern = `%${escapeIlike(term)}%`;

    // Check feature access for gated entities in parallel
    const [workflowAccess, segmentAccess, topicAccess] = await Promise.all([
      checkFeatureAccess(organizationId, "workflows"),
      checkFeatureAccess(organizationId, "segments"),
      checkFeatureAccess(organizationId, "topics"),
    ]);

    // Build queries array - always include base entities, conditionally include gated ones
    const queries = await Promise.all([
      // Contacts - always available
      searchContacts(scope, term, RESULTS_PER_TYPE),

      // Templates - always available
      db
        .select({
          id: template.id,
          name: template.name,
          subject: template.subject,
          status: template.status,
        })
        .from(template)
        .where(
          and(
            eq(template.organizationId, organizationId),
            or(ilike(template.name, pattern), ilike(template.subject, pattern))
          )
        )
        .limit(RESULTS_PER_TYPE),

      // Broadcasts - always available
      searchBroadcasts(scope, term, RESULTS_PER_TYPE),

      // Workflows - gated
      workflowAccess.allowed
        ? searchWorkflows(scope, term, RESULTS_PER_TYPE)
        : Promise.resolve([]),

      // Segments - gated
      segmentAccess.allowed
        ? searchSegments(scope, term, RESULTS_PER_TYPE)
        : Promise.resolve([]),

      // Topics - gated
      topicAccess.allowed
        ? searchTopics(scope, term, RESULTS_PER_TYPE)
        : Promise.resolve([]),

      // Brand Kits - always available
      db
        .select({
          id: brandKit.id,
          name: brandKit.name,
          companyName: brandKit.companyName,
        })
        .from(brandKit)
        .where(
          and(
            eq(brandKit.organizationId, organizationId),
            or(
              ilike(brandKit.name, pattern),
              ilike(brandKit.companyName, pattern)
            )
          )
        )
        .limit(RESULTS_PER_TYPE),
    ]);

    const [
      contacts,
      templates,
      broadcasts,
      workflows,
      segments,
      topics,
      brandKits,
    ] = queries;

    const results: Record<SearchEntityType, SearchResultItem[]> = {
      contact: contacts.map((c) => ({
        id: c.id,
        type: "contact" as const,
        title:
          c.firstName || c.lastName
            ? [c.firstName, c.lastName].filter(Boolean).join(" ")
            : c.email || "Unknown",
        subtitle: c.firstName || c.lastName ? c.email : null,
        status: null,
        url: `/${orgSlug}/contacts?contactId=${c.id}`,
      })),
      template: templates.map((t) => ({
        id: t.id,
        type: "template" as const,
        title: t.name,
        subtitle: t.subject,
        status: t.status,
        url: `/${orgSlug}/emails/templates/${t.id}`,
      })),
      broadcast: broadcasts.map((b) => ({
        id: b.id,
        type: "broadcast" as const,
        title: b.name || "Untitled",
        subtitle: b.channel === "sms" ? "SMS" : "Email",
        status: b.status,
        url: `/${orgSlug}/emails/broadcasts/${b.id}`,
      })),
      workflow: workflows.map((w) => ({
        id: w.id,
        type: "workflow" as const,
        title: w.name,
        subtitle: w.description,
        status: w.status,
        url: `/${orgSlug}/automations/${w.id}`,
      })),
      segment: segments.map((s) => ({
        id: s.id,
        type: "segment" as const,
        title: s.name,
        subtitle: s.description || `${s.memberCount} members`,
        status: null,
        url: `/${orgSlug}/segments`,
      })),
      topic: topics.map((t) => ({
        id: t.id,
        type: "topic" as const,
        title: t.name,
        subtitle: t.description,
        status: null,
        url: `/${orgSlug}/topics`,
      })),
      brandKit: brandKits.map((b) => ({
        id: b.id,
        type: "brandKit" as const,
        title: b.name,
        subtitle: b.companyName,
        status: null,
        url: `/${orgSlug}/emails/brand-kits/${b.id}`,
      })),
    };

    return { success: true, results };
  }
);
