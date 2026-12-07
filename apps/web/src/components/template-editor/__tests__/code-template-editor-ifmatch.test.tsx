// @vitest-environment jsdom
/**
 * Which hash each save sends, and when it moves, is decided across the editor,
 * the code view and the AI panel. These tests mount the real CodeTemplateEditor
 * with the real code view and the real AI panel (its chat stream is faked),
 * change the `template` prop the way a refetch does, and read the requests
 * they send.
 */

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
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

// The AI chat stream: a test sets `messages` and rerenders to land a proposal.
const chat = vi.hoisted(() => ({ messages: [] as unknown[] }));
vi.mock("@ai-sdk/react", () => ({
  useChat: () => ({
    messages: chat.messages,
    setMessages: vi.fn(),
    sendMessage: vi.fn(),
    status: "ready",
    stop: vi.fn(),
    regenerate: vi.fn(),
    error: undefined,
  }),
}));
vi.mock("@/hooks/use-ai-usage", () => ({
  useAiUsage: () => ({ data: undefined, refetch: vi.fn() }),
  getAiUsageQueryKey: (o: string) => ["ai-usage", o],
}));
vi.mock("@/hooks/use-brand-kit-queries", () => ({
  useBrandKits: () => ({ data: [] }),
}));
vi.mock("@/components/ui/assistant-conversation", () => ({
  AssistantConversation: () => null,
}));
vi.mock("@/components/ui/markdown", () => ({ Markdown: () => null }));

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
      conversation: (o: string, id: string) => [
        "templates",
        "detail",
        o,
        id,
        "conversation",
      ],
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
    variables: [],
    testData: {},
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
      <button onClick={() => onViewChange("design")} type="button">
        show design
      </button>
      <button onClick={onToggleVersionHistory} type="button">
        history
      </button>
    </>
  ),
}));
// Stands in for a confirmed restore: the route returns the restored row.
vi.mock("../version-history-panel", () => ({
  VersionHistoryPanel: ({
    onRestored,
  }: {
    onRestored: (row: Partial<Template>) => void;
  }) => (
    <button
      onClick={() =>
        onRestored({ source: "restored source", sourceHash: "hash-restored" })
      }
      type="button"
    >
      restore version
    </button>
  ),
}));

import { CodeTemplateEditor } from "../code-template-editor";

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
// The row after a commit made elsewhere (an agent through MCP).
const agentTemplate = {
  ...template,
  source: "agent source",
  sourceHash: "hash-agent",
} as Template;

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status });
const saved = (hash: string) => () =>
  json(200, { success: true, template: { sourceHash: hash } });
const conflict = () =>
  json(409, {
    error: "conflict",
    sourceHash: "hash-agent",
    updatedAt: "2026-01-01T00:00:00.000Z",
    lastEditedFrom: "api",
  });

/** Answers save-source POSTs from `saves` in order, and GETs with `latest`. */
function stubFetch(saves: Array<() => Response>, latest = agentTemplate) {
  const fetchMock = vi.fn(async (url: string) =>
    url.endsWith("/save-source")
      ? (saves.shift() ?? conflict)()
      : json(200, latest)
  );
  vi.stubGlobal("fetch", fetchMock);
  const saveBodies = () =>
    fetchMock.mock.calls
      .filter(([url]) => url.endsWith("/save-source"))
      .map((call) =>
        JSON.parse((call as unknown as [string, RequestInit])[1].body as string)
      );
  return { fetchMock, saveBodies };
}

const proposal = (code: string, id = "m1") => ({
  id,
  role: "assistant",
  parts: [{ type: "text", text: `Here you go:\n\n\`\`\`tsx\n${code}\n\`\`\`` }],
});

function renderEditor() {
  const queryClient = new QueryClient();
  queryClient.setQueryData(["templates", "detail", "acme", "t1"], template);
  const element = (t: Template) => (
    <QueryClientProvider client={queryClient}>
      <CodeTemplateEditor orgSlug="acme" template={t} templateId="t1" />
    </QueryClientProvider>
  );
  const { rerender } = render(element(template));
  return { rerender: (t: Template) => rerender(element(t)) };
}

/** Land an AI proposal in the panel, generated against the current template. */
function landProposal(
  rerender: (t: Template) => void,
  t: Template,
  code: string,
  id?: string
) {
  chat.messages = [proposal(code, id)];
  rerender(t);
}

const applyCard = () => screen.queryByText("Apply generated template?");
const aiToast = () => {
  const call = toastMock.warning.mock.calls
    .filter(([title]: unknown[]) => title === "The AI's change wasn't applied")
    .at(-1);
  if (!call) {
    throw new Error("no AI conflict toast");
  }
  return call[1];
};
const sourceBox = () => screen.getByLabelText("source") as HTMLTextAreaElement;
const type = (value: string) =>
  fireEvent.change(sourceBox(), { target: { value } });
const clickSave = () =>
  act(async () => {
    fireEvent.click(screen.getByRole("button", { name: /^save$/i }));
  });

beforeEach(() => {
  vi.clearAllMocks();
  chat.messages = [];
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("CodeTemplateEditor: the code tab follows a refreshed template", () => {
  it("with edits, keeps them and the old hash, so the next save gets a 409", async () => {
    const { saveBodies } = stubFetch([conflict]);
    const { rerender } = renderEditor();
    fireEvent.click(screen.getByText("show code"));
    await screen.findByLabelText("source");
    type("my edit");

    rerender(agentTemplate);
    await clickSave();

    await waitFor(() => expect(saveBodies()).toHaveLength(1));
    expect(saveBodies()[0]).toMatchObject({
      source: "my edit",
      ifMatch: "hash-1",
    });
    await waitFor(() =>
      expect(toastMock.warning).toHaveBeenCalledWith(
        "This template changed elsewhere",
        expect.anything()
      )
    );
    expect(sourceBox().value).toBe("my edit");
  });

  it("while clean, shows the new text and the next save sends the new hash", async () => {
    const { saveBodies } = stubFetch([saved("hash-2")]);
    const { rerender } = renderEditor();
    fireEvent.click(screen.getByText("show code"));
    await screen.findByLabelText("source");

    rerender(agentTemplate);
    await waitFor(() => expect(sourceBox().value).toBe("agent source"));
    type("agent source, edited");
    await clickSave();

    await waitFor(() => expect(saveBodies()).toHaveLength(1));
    expect(saveBodies()[0].ifMatch).toBe("hash-agent");
  });

  it("a restore resets the edit base: the next save sends the restored row's hash", async () => {
    const { saveBodies } = stubFetch([saved("hash-2")]);
    renderEditor();
    fireEvent.click(screen.getByText("show code"));
    await screen.findByLabelText("source");
    type("unsaved edit");

    fireEvent.click(screen.getByText("history"));
    fireEvent.click(screen.getByText("restore version"));
    await waitFor(() => expect(sourceBox().value).toBe("restored source"));
    type("restored source, edited");
    await clickSave();

    await waitFor(() => expect(saveBodies()).toHaveLength(1));
    expect(saveBodies()[0].ifMatch).toBe("hash-restored");
  });

  it("a code tab save moves the held hash so the next save carries it", async () => {
    const { saveBodies } = stubFetch([saved("hash-2"), saved("hash-3")]);
    renderEditor();
    fireEvent.click(screen.getByText("show code"));
    await screen.findByLabelText("source");

    type("first edit");
    await clickSave();
    await waitFor(() => expect(toastMock.success).toHaveBeenCalled());
    type("second edit");
    await clickSave();

    await waitFor(() => expect(saveBodies()).toHaveLength(2));
    expect(saveBodies().map((b) => b.ifMatch)).toEqual(["hash-1", "hash-2"]);
  });
});

describe("CodeTemplateEditor: AI apply", () => {
  it("sends the hash the proposal was generated against, even after the template moves on", async () => {
    const { saveBodies } = stubFetch([conflict]);
    const { rerender } = renderEditor();
    landProposal(rerender, template, "ai source");
    await waitFor(() => expect(applyCard()).not.toBeNull());

    rerender(agentTemplate);
    fireEvent.click(screen.getByRole("button", { name: /^apply$/i }));

    await waitFor(() => expect(saveBodies()).toHaveLength(1));
    expect(saveBodies()[0]).toMatchObject({
      source: "ai source",
      ifMatch: "hash-1",
    });
  });

  it("a later proposal is pinned to the hash the last apply saved", async () => {
    const { saveBodies } = stubFetch([saved("hash-2"), saved("hash-3")]);
    const { rerender } = renderEditor();
    landProposal(rerender, template, "ai source");
    fireEvent.click(await screen.findByRole("button", { name: /^apply$/i }));
    await waitFor(() => expect(applyCard()).toBeNull());

    landProposal(rerender, template, "ai source 2", "m2");
    fireEvent.click(await screen.findByRole("button", { name: /^apply$/i }));

    await waitFor(() => expect(saveBodies()).toHaveLength(2));
    expect(saveBodies().map((b) => b.ifMatch)).toEqual(["hash-1", "hash-2"]);
  });

  it("a 409 saves nothing more, says the AI's change wasn't applied, and keeps the card", async () => {
    const { saveBodies } = stubFetch([conflict]);
    const { rerender } = renderEditor();
    landProposal(rerender, template, "ai source");
    fireEvent.click(await screen.findByRole("button", { name: /^apply$/i }));

    await waitFor(() => expect(toastMock.warning).toHaveBeenCalledTimes(1));
    expect(aiToast().description).toContain("The API or an agent saved");
    expect(saveBodies()).toHaveLength(1);
    expect(applyCard()).not.toBeNull();
    expect(toastMock.success).not.toHaveBeenCalled();
  });

  it("Load latest on the AI toast asks first; on yes the card is gone and nothing is saved", async () => {
    const confirmMock = vi
      .fn()
      .mockReturnValueOnce(false)
      .mockReturnValue(true);
    vi.stubGlobal("confirm", confirmMock);
    const { fetchMock, saveBodies } = stubFetch([conflict]);
    const { rerender } = renderEditor();
    landProposal(rerender, template, "ai source");
    fireEvent.click(await screen.findByRole("button", { name: /^apply$/i }));
    await waitFor(() => expect(toastMock.warning).toHaveBeenCalledTimes(1));

    act(() => aiToast().cancel.onClick());
    expect(confirmMock).toHaveBeenCalledTimes(1);
    expect(applyCard()).not.toBeNull();

    act(() => aiToast().cancel.onClick());
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    // The refetched row arrives, and the chat re-renders the same messages
    rerender(agentTemplate);
    chat.messages = [...chat.messages];
    rerender(agentTemplate);

    await waitFor(() =>
      expect(toastMock.success).toHaveBeenCalledWith(
        "Loaded the latest version"
      )
    );
    expect(applyCard()).toBeNull();
    expect(saveBodies()).toHaveLength(1);
  });

  it("an AI conflict toast is dismissed on a tab switch, and can't move a dirty code tab's hash", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const { saveBodies } = stubFetch([
      conflict,
      saved("hash-ai"),
      saved("hash-x"),
    ]);
    const { rerender } = renderEditor();
    landProposal(rerender, template, "ai source");
    fireEvent.click(await screen.findByRole("button", { name: /^apply$/i }));
    await waitFor(() => expect(toastMock.warning).toHaveBeenCalledTimes(1));
    const overwrite = aiToast().action.onClick;
    toastMock.dismiss.mockClear();

    fireEvent.click(screen.getByText("show code"));
    expect(toastMock.dismiss).toHaveBeenCalledWith("save-conflict-t1");

    // Even if the stale toast's Overwrite still ran, the code tab's edits keep
    // the hash they were made against.
    await screen.findByLabelText("source");
    type("typed in the code tab");
    await act(async () => {
      overwrite();
    });
    await waitFor(() => expect(saveBodies()).toHaveLength(2));
    expect(saveBodies()[1]).toMatchObject({
      source: "ai source",
      ifMatch: "hash-agent",
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(61_000);
    });

    await waitFor(() => expect(saveBodies()).toHaveLength(3));
    expect(saveBodies()[2]).toMatchObject({
      source: "typed in the code tab",
      ifMatch: "hash-1",
    });
  });
});
