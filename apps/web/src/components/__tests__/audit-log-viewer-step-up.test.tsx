/**
 * @vitest-environment jsdom
 */

import "@testing-library/jest-dom/vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@/actions/audit-log", () => ({ listAuditLogs: vi.fn() }));
vi.mock("@/actions/export", () => ({ exportAuditLogs: vi.fn() }));

import { AuditLogViewer } from "../audit-log-viewer";

function row(id: string, action: string) {
  return {
    id,
    action,
    actorEmail: "ada@example.com",
    actorId: "u1",
    resource: "session",
    resourceId: null,
    ipAddress: "203.0.113.9",
    createdAt: new Date("2026-12-01T10:00:00Z"),
  };
}

describe("AuditLogViewer step-up rows", () => {
  afterEach(cleanup);

  it("renders the step-up actions with readable labels, not raw action ids", () => {
    const initialData = {
      success: true,
      data: [
        row("1", "auth.step_up.verified"),
        row("2", "auth.step_up.failed"),
        row("3", "auth.step_up.locked"),
      ],
      nextCursor: null,
      retentionDays: 30,
      canExtend: false,
    };
    render(
      <QueryClientProvider client={new QueryClient()}>
        <AuditLogViewer
          canExport={false}
          initialData={initialData as never}
          organizationId="org_1"
          orgSlug="acme"
        />
      </QueryClientProvider>
    );
    expect(screen.getByText("Identity Verified")).toBeInTheDocument();
    expect(screen.getByText("Verification Failed")).toBeInTheDocument();
    expect(screen.getByText("Verification Locked")).toBeInTheDocument();
    expect(screen.queryByText("auth.step_up.verified")).toBeNull();
  });
});
