"use server";

import {
  countExpiredContactEvents,
  findContactById,
  getContactTotals,
  listContactSends,
  listContactTimelineEvents,
  listContactWorkflowExecutions,
  type MessageSendStatus,
  ownScope,
} from "@wraps/db";
import { orgAction } from "./shared/org-action";

// ═══════════════════════════════════════════════════════════════════════════
// TIMELINE TYPES
// ═══════════════════════════════════════════════════════════════════════════

export type TimelineEventType =
  | "message" // Consolidated message event (email or SMS)
  | "workflow_started"
  | "workflow_completed"
  | "workflow_failed"
  | "contact_created"
  | "custom_event"; // Custom events tracked from SDK

export type MessageStatusTimestamps = {
  sentAt?: Date | null;
  deliveredAt?: Date | null;
  openedAt?: Date | null;
  clickedAt?: Date | null;
  bouncedAt?: Date | null;
  complainedAt?: Date | null;
  optedOutAt?: Date | null; // SMS only
};

export type TimelineEvent = {
  id: string;
  type: TimelineEventType;
  timestamp: Date;
  // Message-specific (type: "message")
  channel?: "email" | "sms";
  subject?: string | null;
  recipient?: string | null;
  sourceType?: "transactional" | "batch" | "campaign" | "workflow" | null;
  batchId?: string | null;
  batchName?: string | null;
  messageId?: string | null;
  status?: MessageStatusTimestamps; // Consolidated status timestamps
  /** The row's own status; `skipped` rows have no timestamps to show (plan 099b). */
  sendStatus?: MessageSendStatus;
  // Workflow-specific
  workflowId?: string | null;
  workflowName?: string | null;
  executionId?: string | null;
  triggerType?: string | null;
  eventName?: string | null;
  eventData?: Record<string, unknown> | null;
};

/**
 * What the timeline can and cannot account for.
 *
 * Without this the timeline had one empty state — "No activity yet" — for two
 * very different situations: a contact nothing has ever been sent to, and a
 * contact whose events have aged out of stored history. The second one is a
 * confident false statement, so the shape below lets the UI tell them apart.
 */
export type TimelineHistory = {
  /** `contact_event` rows past their `expires_at` — recorded, no longer shown. */
  agedOutEvents: number;
  /**
   * The contact's own counters record engagement the timeline has no rows for.
   * Means "there is history we can't show", not "nothing happened".
   */
  hasUnshowableHistory: boolean;
  /** Emails the contact's counters say were sent, whatever survives as events. */
  recordedEmailsSent: number;
  /** SMS the contact's counters say were sent. */
  recordedSmsSent: number;
};

export type GetContactTimelineResult =
  | {
      success: true;
      events: TimelineEvent[];
      hasMore: boolean;
      history: TimelineHistory;
    }
  | { success: false; error: string };

/**
 * Ceiling on rows pulled from any one timeline source per request.
 *
 * Each source is fetched `offset + limit + 1` deep rather than a fixed 50/20/50,
 * because a k-way merge of three descending lists only needs the top
 * `offset + limit` of each to be globally correct. The old fixed caps made
 * `hasMore` go false at roughly 120 events no matter how chatty the contact
 * was, and everything older became unreachable.
 */
const MAX_SOURCE_ROWS = 500;

/**
 * Get timeline events for a contact
 */
export const getContactTimeline = orgAction(
  {
    name: "getContactTimeline",
    resource: "contacts",
    permission: ["read"],
    orgId: (
      _contactId: string,
      organizationId: string,
      _options?: { limit?: number; offset?: number }
    ) => organizationId,
    onError: "Failed to fetch timeline",
  },
  async (
    ctx,
    contactId: string,
    organizationId: string,
    options: { limit?: number; offset?: number } = {}
  ): Promise<GetContactTimelineResult> => {
    const { limit = 20, offset = 0 } = options;
    const events: TimelineEvent[] = [];
    const now = new Date();

    // Top-(offset+limit+1) of each source is enough for a correct merge.
    const depth = Math.min(offset + limit + 1, MAX_SOURCE_ROWS);
    let sourceTruncated = false;

    // Verify contact exists and get created date
    const scope = ownScope(organizationId);
    const contactRecord = await findContactById(contactId, scope);

    if (!contactRecord) {
      return { success: false, error: "Contact not found" };
    }

    // Add contact created event
    events.push({
      id: `contact_created_${contactRecord.id}`,
      type: "contact_created",
      timestamp: contactRecord.createdAt,
    });

    // Fetch messages sent to this contact
    const messages = await listContactSends(contactId, scope, depth);

    sourceTruncated ||= messages.length >= depth;

    // Convert messages to consolidated timeline events (one event per message)
    for (const msg of messages) {
      // Use sentAt as the primary timestamp, fallback to createdAt
      const timestamp = msg.sentAt ?? msg.createdAt;

      events.push({
        id: msg.id,
        type: "message",
        timestamp,
        channel: msg.channel as "email" | "sms",
        subject: msg.subject,
        recipient: msg.recipient,
        sourceType: msg.sourceType,
        batchId: msg.batchSendId,
        batchName: msg.batchName,
        messageId: msg.messageId,
        sendStatus: msg.status,
        status: {
          sentAt: msg.sentAt,
          deliveredAt: msg.deliveredAt,
          openedAt: msg.openedAt,
          clickedAt: msg.clickedAt,
          bouncedAt: msg.bouncedAt,
          complainedAt: msg.complainedAt,
          optedOutAt: msg.optedOutAt,
        },
      });
    }

    // Fetch workflow executions for this contact
    const executions = await listContactWorkflowExecutions(
      contactId,
      scope,
      depth
    );

    sourceTruncated ||= executions.length >= depth;

    // Convert workflow executions to timeline events
    for (const exec of executions) {
      const triggerConfig = exec.triggerConfig as { eventName?: string } | null;
      const baseEvent = {
        workflowId: exec.workflowId,
        workflowName: exec.workflowName,
        executionId: exec.id,
        triggerType: exec.triggerType,
        eventName: triggerConfig?.eventName ?? null,
        eventData: exec.triggerData as Record<string, unknown> | null,
      };

      // Add completion/failure event
      if (exec.status === "completed" && exec.completedAt) {
        events.push({
          id: `${exec.id}_completed`,
          type: "workflow_completed",
          timestamp: exec.completedAt,
          ...baseEvent,
        });
      } else if (exec.status === "failed" && exec.completedAt) {
        events.push({
          id: `${exec.id}_failed`,
          type: "workflow_failed",
          timestamp: exec.completedAt,
          ...baseEvent,
        });
      }

      // Add started event
      if (exec.startedAt) {
        events.push({
          id: `${exec.id}_started`,
          type: "workflow_started",
          timestamp: exec.startedAt,
          ...baseEvent,
        });
      }
    }

    // Fetch custom events for this contact. An event past its expires_at is gone
    // as far as the product is concerned: it is counted below and reported,
    // never rendered as if it were still part of the history.
    const customEvents = await listContactTimelineEvents(
      contactId,
      scope,
      depth,
      now
    );

    sourceTruncated ||= customEvents.length >= depth;

    // Events that have aged out. The timeline can't show them, but it can say
    // they existed instead of claiming nothing ever happened.
    const agedOutEvents = await countExpiredContactEvents(
      contactId,
      scope,
      now
    );

    // Convert custom events to timeline events
    for (const customEvent of customEvents) {
      events.push({
        id: customEvent.id,
        type: "custom_event",
        timestamp: customEvent.createdAt,
        eventName: customEvent.eventName,
        eventData: customEvent.eventData as Record<string, unknown> | null,
      });
    }

    // Sort all events by timestamp descending
    events.sort((a, b) => b.timestamp.getTime() - a.timestamp.getTime());

    // Apply pagination
    const paginatedEvents = events.slice(offset, offset + limit);
    const hasMore = events.length > offset + limit || sourceTruncated;

    // A skipped row (plan 099b) was never sent, so it can't stand in for the
    // sends the counters record. A full page of skipped rows proves nothing
    // about older history, so it doesn't claim either way.
    const showableMessages = messages.filter(
      (m) => m.status !== "skipped"
    ).length;
    const messagesUnknown = showableMessages === 0 && messages.length >= depth;
    const recordedEmailsSent = contactRecord.emailsSent ?? 0;
    const recordedSmsSent = contactRecord.smsSent ?? 0;

    return {
      success: true,
      events: paginatedEvents,
      hasMore,
      history: {
        agedOutEvents,
        // Counters say messages went out but no message row survives to show
        // them. Sends recorded before this contact's history was retained, or
        // rows cleaned up since — either way, "no activity" would be a lie.
        hasUnshowableHistory:
          agedOutEvents > 0 ||
          ((recordedEmailsSent > 0 || recordedSmsSent > 0) &&
            showableMessages === 0 &&
            !messagesUnknown),
        recordedEmailsSent,
        recordedSmsSent,
      },
    };
  }
);

// ═══════════════════════════════════════════════════════════════════════════
// ANALYTICS
// ═══════════════════════════════════════════════════════════════════════════

/**
 * All own contacts by email status.
 *
 * The card above the contacts table reported one number — total contacts — and
 * nothing about whether that list is healthy. For someone who owns their SES
 * account this is the figure that matters: bounces and complaints are what
 * costs them their sending reputation, and they were nowhere on this surface.
 */
export type ContactListHealth = {
  active: number;
  unsubscribed: number;
  bounced: number;
  /** Soft-bounced contacts are still sendable; they escalate to "bounced". */
  soft_bounced: number;
  complained: number;
  suppressed: number;
  /** Contacts with no email status yet — SMS-only contacts included. */
  noEmailStatus: number;
};

export type ContactAnalytics = {
  /** All own contacts, never scoped to the table's filters. */
  totalContacts: number;
  newContactsThisPeriod: number;
  growthPercent: number;
  avgOpenRate: number;
  avgClickRate: number;
  dailyGrowth: Array<{ date: string; count: number }>;
  /** All own contacts, same as totalContacts. */
  listHealth: ContactListHealth;
};

export type GetContactAnalyticsResult =
  | { success: true; analytics: ContactAnalytics }
  | { success: false; error: string };

/**
 * Get contact analytics for an organization
 */
export const getContactAnalytics = orgAction(
  {
    name: "getContactAnalytics",
    resource: "contacts",
    permission: ["read"],
    orgId: (organizationId: string, _days?: 7 | 30, _timezone?: string) =>
      organizationId,
    onError: "Failed to fetch contact analytics",
  },
  async (
    ctx,
    organizationId: string,
    days: 7 | 30 = 30,
    timezone = "UTC"
  ): Promise<GetContactAnalyticsResult> => {
    const now = new Date();

    // Validate timezone — fall back to UTC if invalid
    let tz = timezone;
    try {
      Intl.DateTimeFormat("en-CA", { timeZone: tz });
    } catch {
      tz = "UTC";
    }

    // Compute date boundaries in user's timezone.
    //
    // INVARIANT — both windows span exactly `days` calendar days, and
    // `dailyGrowth.length === days`:
    //   current  = [startStr, todayStr]     inclusive at both ends
    //   previous = [prevStartStr, startStr) half-open at the top
    //
    // `startStr` is the FIRST day *inside* the current window, so it is
    // `today - (days - 1)`. It used to be `today - days`, which — against
    // queries inclusive of both endpoints — made the current window `days + 1`
    // days long while the previous window stayed `days`, so `growthPercent`
    // divided a 31-day count by a 30-day one and overstated growth by roughly
    // one day of signups.
    //
    // Four consumers depend on these two boundaries: `newContactsThisPeriod`,
    // `previousPeriodContacts`, the `dailyGrowth` query, and the gap-fill walk
    // at the bottom of this function. They must agree on the conventions above
    // — changing one alone re-introduces the mismatch.
    const todayStr = now.toLocaleDateString("en-CA", { timeZone: tz });
    const [y, m, d] = todayStr.split("-").map(Number);
    const startStr = new Date(Date.UTC(y, m - 1, d - (days - 1)))
      .toISOString()
      .split("T")[0];
    const prevStartStr = new Date(Date.UTC(y, m - 1, d - (days * 2 - 1)))
      .toISOString()
      .split("T")[0];

    const totals = await getContactTotals(ownScope(organizationId), {
      timeZone: tz,
      today: todayStr,
      start: startStr,
      previousStart: prevStartStr,
    });

    const listHealth: ContactListHealth = {
      active: 0,
      unsubscribed: 0,
      bounced: 0,
      soft_bounced: 0,
      complained: 0,
      suppressed: 0,
      noEmailStatus: 0,
    };
    for (const row of totals.statuses) {
      const bucket = row.status ?? "noEmailStatus";
      if (bucket in listHealth) {
        listHealth[bucket as keyof ContactListHealth] += Number(row.count);
      } else {
        // An email_status the UI doesn't have a bucket for still belongs in a
        // total the operator can see, rather than silently vanishing.
        listHealth.noEmailStatus += Number(row.count);
      }
    }

    const totalContacts = totals.total;
    const newContactsThisPeriod = totals.created;
    const previousPeriodContacts = totals.createdBefore;

    // Calculate growth percent
    const growthPercent =
      previousPeriodContacts > 0
        ? ((newContactsThisPeriod - previousPeriodContacts) /
            previousPeriodContacts) *
          100
        : newContactsThisPeriod > 0
          ? 100
          : 0;

    const totalSent = Number(totals.emails?.sent ?? 0);
    const totalOpened = Number(totals.emails?.opened ?? 0);
    const totalClicked = Number(totals.emails?.clicked ?? 0);

    const avgOpenRate = totalSent > 0 ? (totalOpened / totalSent) * 100 : 0;
    const avgClickRate = totalSent > 0 ? (totalClicked / totalSent) * 100 : 0;

    // Fill in missing dates with 0 counts
    const dailyGrowth: Array<{ date: string; count: number }> = [];
    const dateMap = new Map(
      totals.createdPerDay.map((d) => [
        String(d.date).split("T")[0],
        Number(d.count),
      ])
    );

    // Walk from startStr to todayStr inclusive (both in user's timezone).
    // startStr is today - (days - 1), so this emits exactly `days` points.
    const [sy, sm, sd] = startStr.split("-").map(Number);
    const [ey, em, ed] = todayStr.split("-").map(Number);
    const cursor = new Date(Date.UTC(sy, sm - 1, sd));
    const endUTC = Date.UTC(ey, em - 1, ed);

    while (cursor.getTime() <= endUTC) {
      const dateStr = cursor.toISOString().split("T")[0];
      dailyGrowth.push({
        date: dateStr,
        count: dateMap.get(dateStr) ?? 0,
      });
      cursor.setUTCDate(cursor.getUTCDate() + 1);
    }

    return {
      success: true,
      analytics: {
        totalContacts,
        newContactsThisPeriod,
        growthPercent: Math.round(growthPercent * 10) / 10,
        avgOpenRate: Math.round(avgOpenRate * 10) / 10,
        avgClickRate: Math.round(avgClickRate * 10) / 10,
        dailyGrowth,
        listHealth,
      },
    };
  }
);
