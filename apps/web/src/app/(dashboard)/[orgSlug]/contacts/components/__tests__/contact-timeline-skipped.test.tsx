/**
 * Contact timeline — a skipped send (plan 099b) has no timestamps, so without
 * its own chip it rendered as a message with no outcome at all.
 *
 * @vitest-environment jsdom
 */

import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { TimelineEvent } from "@/actions/contacts-analytics";
import { ContactTimeline } from "../contact-timeline";

const events = vi.hoisted(() => ({ list: [] as TimelineEvent[] }));

vi.mock("@/actions/contacts-analytics", () => ({
  getContactTimeline: vi.fn(async () => ({
    success: true,
    events: events.list,
    hasMore: false,
    history: {
      agedOutEvents: 0,
      hasUnshowableHistory: false,
      recordedEmailsSent: 0,
      recordedSmsSent: 0,
    },
  })),
}));

function message(overrides: Partial<TimelineEvent>): TimelineEvent {
  return {
    id: "row-1",
    type: "message",
    timestamp: new Date("2026-12-01T10:00:00Z"),
    channel: "email",
    subject: "Welcome",
    sourceType: "batch",
    batchName: "December news",
    messageId: null,
    status: { sentAt: null },
    ...overrides,
  };
}

afterEach(() => {
  cleanup();
});

describe("ContactTimeline", () => {
  it("shows a Skipped chip on a skipped send", async () => {
    events.list = [message({ sendStatus: "skipped" })];
    render(
      <ContactTimeline contactId="c1" organizationId="o1" orgSlug="acme" />
    );

    expect(await screen.findByText("December news")).toBeInTheDocument();
    expect(screen.getByText("Skipped")).toBeInTheDocument();
  });

  it("shows no Skipped chip on a sent message", async () => {
    events.list = [
      message({
        sendStatus: "sent",
        messageId: "ses-1",
        status: { sentAt: new Date("2026-12-01T10:00:00Z") },
      }),
    ];
    render(
      <ContactTimeline contactId="c1" organizationId="o1" orgSlug="acme" />
    );

    expect(await screen.findByText("December news")).toBeInTheDocument();
    expect(screen.queryByText("Skipped")).toBeNull();
  });
});
