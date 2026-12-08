// @vitest-environment jsdom
/**
 * The legacy code tab is what orgs outside the `template-editor` rollout get.
 * It must send what the code tab sent before saves carried `ifMatch`: these
 * tests mount the real legacy editor with the real legacy code view, save from
 * the code tab and from an AI apply, and compare the request body with the
 * literal bytes that code tab produced for the same inputs.
 */

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import type { Template } from "@wraps/db";
import { useEffect, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const toastMock = vi.hoisted(() => ({
  success: vi.fn(),
  error: vi.fn(),
  warning: vi.fn(),
  info: vi.fn(),
  dismiss: vi.fn(),
}));
vi.mock("sonner", () => ({ toast: toastMock }));

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock("next/dynamic", () => ({
  default: (loader: () => Promise<React.ComponentType<never>>) =>
    function Dynamic(props: Record<string, unknown>) {
      const [Component, setComponent] = useState<React.ComponentType<
        Record<string, unknown>
      > | null>(null);
      useEffect(() => {
        loader().then((c) =>
          setComponent(() => c as React.ComponentType<Record<string, unknown>>)
        );
      }, []);
      return Component ? <Component {...props} /> : null;
    },
}));
vi.mock("@/actions/organizations", () => ({
  getSenderDefaultsAction: () => Promise.resolve({ success: false }),
}));
vi.mock("@/components/delete-confirm-dialog", () => ({
  DeleteConfirmDialog: () => null,
}));
vi.mock("@/hooks/use-template-queries", () => {
  const mutation = { mutateAsync: vi.fn(), isPending: false };
  return {
    templateKeys: {
      detail: (o: string, id: string) => ["templates", "detail", o, id],
    },
    useDeleteTemplate: () => mutation,
    useDuplicateTemplate: () => mutation,
    usePublishTemplate: () => mutation,
    useUnpublishTemplate: () => mutation,
    useUpdateTemplate: () => mutation,
  };
});
vi.mock("@/stores/template-store", () => ({
  useTemplateStore: (select: (s: unknown) => unknown) =>
    select({
      actions: { setSelectedBrandKitId: vi.fn() },
      localState: { selectedBrandKitId: null },
    }),
}));
vi.mock("@wraps/ui/components/ui/resizable", () => ({
  ResizablePanelGroup: ({ children }: { children: React.ReactNode }) => (
    <div>{children}</div>
  ),
  ResizablePanel: ({ children }: { children: React.ReactNode }) => (
    <div>{children}</div>
  ),
  ResizableHandle: () => null,
}));
vi.mock("@wraps/ui/components/ui/tooltip", () => ({
  Tooltip: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  TooltipTrigger: ({ children }: { children: React.ReactNode }) => (
    <>{children}</>
  ),
  TooltipContent: () => null,
}));
vi.mock("@monaco-editor/react", () => ({
  default: ({
    value,
    onChange,
  }: {
    value: string;
    onChange: (v: string) => void;
  }) => (
    <textarea
      aria-label="source"
      onChange={(e) => onChange(e.target.value)}
      value={value}
    />
  ),
}));
vi.mock("../monaco-react-email", () => ({
  configureMonacoForReactEmail: () => undefined,
}));
vi.mock("@/lib/compile-template", () => ({
  compileTemplate: vi.fn().mockResolvedValue({
    compiledHtml: "<p>compiled</p>",
    compiledText: "compiled",
    variables: [{ name: "name", fallback: "friend" }],
    testData: { name: "Ada" },
  }),
}));
vi.mock("../send-test-modal", () => ({ SendTestModal: () => null }));
vi.mock("../success-celebration", () => ({ SuccessCelebration: () => null }));
vi.mock("../code-template-preview", () => ({
  CodeTemplatePreview: () => null,
}));
vi.mock("../code-template-toolbar", () => ({
  CodeTemplateToolbar: ({
    onViewChange,
    onToggleVersionHistory,
  }: {
    onViewChange: (v: string) => void;
    onToggleVersionHistory: () => void;
  }) => (
    <>
      <button onClick={() => onViewChange("code")} type="button">
        show code
      </button>
      <button onClick={onToggleVersionHistory} type="button">
        history
      </button>
    </>
  ),
}));
// Stands in for the panel's Apply button; the real panel's chat stream is not
// what these tests are about.
vi.mock("../legacy-code-template-ai-panel", () => ({
  LegacyCodeTemplateAIPanel: ({
    onApply,
  }: {
    onApply: (source: string, compiled: unknown) => void;
  }) => (
    <button
      onClick={() =>
        onApply("ai source", {
          compiledHtml: "<p>ai</p>",
          compiledText: "ai",
          variables: [],
          testData: {},
        })
      }
      type="button"
    >
      apply ai
    </button>
  ),
}));
const versionHistoryProps = vi.hoisted(() => ({
  last: undefined as Record<string, unknown> | undefined,
}));
vi.mock("../version-history-panel", () => ({
  VersionHistoryPanel: (props: Record<string, unknown>) => {
    versionHistoryProps.last = props;
    return <div>version history</div>;
  },
}));

import { LegacyCodeTemplateEditor } from "../legacy-code-template-editor";

const template = {
  id: "t1",
  source: "original source",
  sourceHash: "hash-1",
  compiledHtml: "<p>old</p>",
  testData: {},
  variables: [],
  subject: "",
  previewText: "",
  emailType: "marketing",
  brandKitId: null,
  aiConversationId: null,
} as unknown as Template;

const noSourceTemplate = {
  ...template,
  source: null,
  sourceHash: null,
} as unknown as Template;

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status });

function mount(t: Template) {
  const queryClient = new QueryClient();
  render(
    <QueryClientProvider client={queryClient}>
      <LegacyCodeTemplateEditor orgSlug="acme" template={t} templateId="t1" />
    </QueryClientProvider>
  );
}

const requestOf = (fetchMock: ReturnType<typeof vi.fn>) => {
  expect(fetchMock).toHaveBeenCalledTimes(1);
  const [url, init] = fetchMock.mock.calls[0];
  return { url, init };
};

// What the code tab sent before saves carried `ifMatch`, key order included.
const MAIN_AI_BODY =
  '{"source":"ai source","compiledHtml":"<p>ai</p>","compiledText":"ai",' +
  '"variables":[],"testData":{}}';
const MAIN_CODE_TAB_BODY =
  '{"source":"my edit","compiledHtml":"<p>compiled</p>","compiledText":"compiled",' +
  '"variables":[{"name":"name","fallback":"friend"}],"testData":{"name":"Ada"}}';

beforeEach(() => {
  vi.clearAllMocks();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("LegacyCodeTemplateEditor save requests match the code tab before ifMatch", () => {
  it.each([
    ["a template with a source", template],
    ["a template with no source yet", noSourceTemplate],
  ])(
    "an AI apply on %s sends the old body, with no ifMatch",
    async (_name, t) => {
      const fetchMock = vi.fn().mockResolvedValue(json(200, { success: true }));
      vi.stubGlobal("fetch", fetchMock);
      mount(t);

      fireEvent.click(screen.getByRole("button", { name: "apply ai" }));

      await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
      const { url, init } = requestOf(fetchMock);
      expect(url).toBe("/api/acme/emails/templates/t1/save-source");
      expect(init.method).toBe("POST");
      expect(init.headers).toEqual({ "Content-Type": "application/json" });
      expect(init.body).toBe(MAIN_AI_BODY);
    }
  );

  it.each([
    ["a template with a source", template],
    ["a template with no source yet", noSourceTemplate],
  ])(
    "a code tab save on %s sends the old body, with no ifMatch",
    async (_name, t) => {
      const fetchMock = vi.fn().mockResolvedValue(json(200, { success: true }));
      vi.stubGlobal("fetch", fetchMock);
      mount(t);
      fireEvent.click(screen.getByRole("button", { name: "show code" }));
      fireEvent.change(await screen.findByLabelText("source"), {
        target: { value: "my edit" },
      });

      fireEvent.click(screen.getByRole("button", { name: /save/i }));

      await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
      const { url, init } = requestOf(fetchMock);
      expect(url).toBe("/api/acme/emails/templates/t1/save-source");
      expect(init.body).toBe(MAIN_CODE_TAB_BODY);
    }
  );

  it("a 409 is a plain failed save: no conflict flow, as before", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      json(409, {
        error: "conflict",
        sourceHash: "hash-elsewhere",
        updatedAt: "2026-12-07T00:00:00.000Z",
        lastEditedFrom: "mcp",
      })
    );
    vi.stubGlobal("fetch", fetchMock);
    mount(template);

    fireEvent.click(screen.getByRole("button", { name: "apply ai" }));

    await waitFor(() =>
      expect(toastMock.error).toHaveBeenCalledWith("Failed to apply template", {
        description: "conflict",
      })
    );
  });

  it("the version history panel gets no onRestored, as before", async () => {
    vi.stubGlobal("fetch", vi.fn());
    mount(template);

    fireEvent.click(screen.getByRole("button", { name: "history" }));

    await screen.findByText("version history");
    expect(versionHistoryProps.last).not.toHaveProperty("onRestored");
  });
});
