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

// The AI chat stream, driven by the test: `set` changes status or messages and
// re-renders the panel. Like the real hook, send appends the user's message
// and regenerate drops the last answer; both are recorded with their options.
const chat = vi.hoisted(() => {
  const listeners = new Set<() => void>();
  const state = {
    messages: [] as unknown[],
    status: "ready" as string,
    sendMessage: vi.fn((message: { text: string }) =>
      state.set({
        status: "submitted",
        messages: [
          ...state.messages,
          {
            id: `u${state.messages.length}`,
            role: "user",
            parts: [{ type: "text", text: message.text }],
          },
        ],
      })
    ),
    regenerate: vi.fn(() =>
      state.set({ status: "submitted", messages: state.messages.slice(0, -1) })
    ),
    listeners,
    set(patch: { messages?: unknown[]; status?: string }) {
      Object.assign(state, patch);
      for (const listener of listeners) {
        listener();
      }
    },
  };
  return state;
});
vi.mock("@ai-sdk/react", async () => {
  const { useEffect, useReducer } = await import("react");
  return {
    useChat: () => {
      const [, rerender] = useReducer((n: number) => n + 1, 0);
      useEffect(() => {
        chat.listeners.add(rerender);
        return () => {
          chat.listeners.delete(rerender);
        };
      }, []);
      return {
        messages: chat.messages,
        setMessages: (messages: unknown[]) => chat.set({ messages }),
        sendMessage: chat.sendMessage,
        status: chat.status,
        stop: vi.fn(),
        regenerate: chat.regenerate,
        error: undefined,
      };
    },
  };
});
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

import { IF_MATCH_EMPTY } from "@wraps/template-store/if-match";
import { compileTemplate } from "@/lib/compile-template";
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

const proposal = (code: string, id = "m1") => ({
  id,
  role: "assistant",
  parts: [{ type: "text", text: `Here you go:\n\n\`\`\`tsx\n${code}\n\`\`\`` }],
});

/**
 * Answers save-source POSTs from `saves` in order, the conversation GET with
 * `conversation`, and the template GET with `latest`.
 */
function stubFetch(
  saves: Array<() => Response | Promise<Response>>,
  { latest = agentTemplate, conversation = [] as unknown[] } = {}
) {
  const fetchMock = vi.fn(async (url: string, _init?: RequestInit) => {
    if (url.endsWith("/save-source")) {
      return (saves.shift() ?? conflict)();
    }
    if (url.endsWith("/conversation")) {
      return json(200, { conversationId: "c1", messages: conversation });
    }
    return json(200, latest);
  });
  // The editor also reads the template's tree to pick its first view. These
  // tests are about saves, so it is answered (as not visually editable)
  // outside `fetchMock` and its call counts.
  vi.stubGlobal(
    "fetch",
    vi.fn((url: string, init?: RequestInit) =>
      url.includes("/editor/tree")
        ? Promise.resolve(json(422, { error: "unsupported_template" }))
        : fetchMock(url, init)
    )
  );
  const saveBodies = () =>
    fetchMock.mock.calls
      .filter(([url]) => url.endsWith("/save-source"))
      .map((call) =>
        JSON.parse((call as unknown as [string, RequestInit])[1].body as string)
      );
  return { fetchMock, saveBodies };
}

function renderEditor(initial: Template = template) {
  const queryClient = new QueryClient();
  queryClient.setQueryData(["templates", "detail", "acme", "t1"], initial);
  const element = (t: Template) => (
    <QueryClientProvider client={queryClient}>
      <CodeTemplateEditor orgSlug="acme" template={t} templateId="t1" />
    </QueryClientProvider>
  );
  const { rerender } = render(element(initial));
  return { rerender: (t: Template) => rerender(element(t)) };
}

/** Type a prompt into the AI panel and send it; the stream starts. */
function sendPrompt(text = "make the button blue") {
  const box = screen.getByRole("textbox");
  fireEvent.change(box, { target: { value: text } });
  fireEvent.keyDown(box, { key: "Enter" });
  act(() => chat.set({ status: "streaming" }));
}
/** The stream finishes with `code` in a new assistant message. */
const land = (code: string, id = "m1") =>
  act(() =>
    chat.set({
      status: "ready",
      messages: [...chat.messages, proposal(code, id)],
    })
  );
/** Restore a version from history (the stub returns `hash-restored`). */
function restoreVersion() {
  fireEvent.click(screen.getByText("history"));
  fireEvent.click(screen.getByText("restore version"));
}

const applyCard = () => screen.queryByText("Apply generated template?");
const clickApply = async () =>
  fireEvent.click(await screen.findByRole("button", { name: /^apply$/i }));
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
  chat.status = "ready";
  chat.listeners.clear();
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("CodeTemplateEditor: the code tab keeps the base it loaded", () => {
  it("with edits, a refetched template leaves them and the old hash, so the next save gets a 409", async () => {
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

  it("while clean, a refetched template doesn't move it: the next save sends the old hash and gets a 409", async () => {
    const { saveBodies } = stubFetch([conflict]);
    const { rerender } = renderEditor();
    fireEvent.click(screen.getByText("show code"));
    await screen.findByLabelText("source");

    rerender(agentTemplate);
    expect(sourceBox().value).toBe("original source");
    type("original source, edited");
    await clickSave();

    await waitFor(() => expect(saveBodies()).toHaveLength(1));
    expect(saveBodies()[0].ifMatch).toBe("hash-1");
    await waitFor(() =>
      expect(toastMock.warning).toHaveBeenCalledWith(
        "This template changed elsewhere",
        expect.anything()
      )
    );
  });

  it("a restore resets the edit base: the next save sends the restored row's hash", async () => {
    const { saveBodies } = stubFetch([saved("hash-2")]);
    renderEditor();
    fireEvent.click(screen.getByText("show code"));
    await screen.findByLabelText("source");
    type("unsaved edit");

    restoreVersion();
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

  it("after this session's AI apply, a code tab save carries the applied hash (no 409)", async () => {
    const { saveBodies } = stubFetch([saved("hash-ai"), saved("hash-2")]);
    renderEditor();
    sendPrompt();
    land("ai source");
    await clickApply();
    await waitFor(() => expect(applyCard()).toBeNull());

    fireEvent.click(screen.getByText("show code"));
    await waitFor(() => expect(sourceBox().value).toBe("ai source"));
    type("ai source, edited");
    await clickSave();

    await waitFor(() => expect(saveBodies()).toHaveLength(2));
    expect(saveBodies()[1].ifMatch).toBe("hash-ai");
    await waitFor(() =>
      expect(toastMock.success).toHaveBeenCalledWith("Template saved")
    );
    expect(toastMock.warning).not.toHaveBeenCalled();
  });
});

describe("CodeTemplateEditor: a template with no source yet", () => {
  const emptyTemplate = {
    ...template,
    source: null,
    sourceHash: null,
  } as unknown as Template;

  it("the first code tab save expects it still empty; a source written elsewhere first gives a 409 toast", async () => {
    const { saveBodies } = stubFetch([conflict]);
    renderEditor(emptyTemplate);
    fireEvent.click(screen.getByText("show code"));
    await screen.findByLabelText("source");
    type("my first source");
    await clickSave();

    await waitFor(() => expect(saveBodies()).toHaveLength(1));
    expect(saveBodies()[0]).toMatchObject({
      source: "my first source",
      ifMatch: IF_MATCH_EMPTY,
    });
    await waitFor(() =>
      expect(toastMock.warning).toHaveBeenCalledWith(
        "This template changed elsewhere",
        expect.anything()
      )
    );
    expect(sourceBox().value).toBe("my first source");
  });

  it("an AI proposal for it expects it still empty", async () => {
    const { saveBodies } = stubFetch([conflict]);
    renderEditor(emptyTemplate);
    sendPrompt();
    expect(chat.sendMessage).toHaveBeenCalledWith(
      { text: "make the button blue" },
      { body: { existingSource: undefined } }
    );
    land("ai source");
    await clickApply();

    await waitFor(() => expect(saveBodies()).toHaveLength(1));
    expect(saveBodies()[0]).toMatchObject({
      source: "ai source",
      ifMatch: IF_MATCH_EMPTY,
    });
    await waitFor(() => expect(toastMock.warning).toHaveBeenCalledTimes(1));
    expect(applyCard()).not.toBeNull();
  });
});

describe("CodeTemplateEditor: AI apply", () => {
  it("a proposal is pinned to the source and hash its request was sent with", async () => {
    const { saveBodies } = stubFetch([conflict]);
    const { rerender } = renderEditor();

    sendPrompt();
    expect(chat.sendMessage).toHaveBeenCalledWith(
      { text: "make the button blue" },
      { body: { existingSource: "original source" } }
    );
    // While it generates: a refetch brings an agent's commit, and a restore
    // moves this editor's base.
    rerender(agentTemplate);
    restoreVersion();
    land("ai source");
    await clickApply();

    await waitFor(() => expect(saveBodies()).toHaveLength(1));
    expect(saveBodies()[0]).toMatchObject({
      source: "ai source",
      ifMatch: "hash-1",
    });
  });

  it("a reloaded conversation shows no Apply card and saves nothing; Regenerate pins a new one to its send", async () => {
    const { fetchMock, saveBodies } = stubFetch([conflict], {
      conversation: [proposal("old ai source")],
    });
    renderEditor({ ...template, aiConversationId: "c1" } as Template);

    await waitFor(() => expect(chat.messages).toHaveLength(1));
    await act(async () => undefined);
    expect(applyCard()).toBeNull();
    expect(saveBodies()).toHaveLength(0);
    expect(fetchMock.mock.calls.map(([url]) => url)).not.toContainEqual(
      expect.stringContaining("save-source")
    );

    fireEvent.click(screen.getByRole("button", { name: "Regenerate" }));
    expect(chat.regenerate).toHaveBeenCalledWith({
      body: { existingSource: "original source" },
    });
    act(() => chat.set({ status: "streaming" }));
    restoreVersion();
    land("regenerated source", "m2");
    await clickApply();

    await waitFor(() => expect(saveBodies()).toHaveLength(1));
    expect(saveBodies()[0]).toMatchObject({
      source: "regenerated source",
      ifMatch: "hash-1",
    });
  });

  it("an auto-fix after a compile failure is applied with the hash of the proposal it fixes", async () => {
    const { saveBodies } = stubFetch([saved("hash-2")]);
    renderEditor();
    sendPrompt();
    land("broken source");
    // The base moves before Apply, so the fix's own request goes out with a
    // different hash than the proposal it fixes.
    restoreVersion();
    vi.mocked(compileTemplate).mockRejectedValueOnce(new Error("bad tsx"));
    await clickApply();
    await waitFor(() => expect(chat.sendMessage).toHaveBeenCalledTimes(2));
    // The fix request gives the AI the current source, from its own snapshot
    expect(chat.sendMessage).toHaveBeenLastCalledWith(
      { text: expect.stringContaining("failed to compile") },
      { body: { existingSource: "restored source" } }
    );

    act(() => chat.set({ status: "streaming" }));
    land("fixed source", "m2");

    await waitFor(() => expect(saveBodies()).toHaveLength(1));
    expect(saveBodies()[0]).toMatchObject({
      source: "fixed source",
      ifMatch: "hash-1",
    });
  });

  it("a later proposal is pinned to the hash the last apply saved", async () => {
    const { saveBodies } = stubFetch([saved("hash-2"), saved("hash-3")]);
    renderEditor();
    sendPrompt();
    land("ai source");
    await clickApply();
    await waitFor(() => expect(applyCard()).toBeNull());

    fireEvent.click(screen.getByRole("button", { name: "Regenerate" }));
    land("ai source 2", "m2");
    await clickApply();

    await waitFor(() => expect(saveBodies()).toHaveLength(2));
    expect(saveBodies().map((b) => b.ifMatch)).toEqual(["hash-1", "hash-2"]);
  });

  it("a 409 saves nothing more, says the AI's change wasn't applied, and keeps the card", async () => {
    const { saveBodies } = stubFetch([conflict]);
    renderEditor();
    sendPrompt();
    land("ai source");
    await clickApply();

    await waitFor(() => expect(toastMock.warning).toHaveBeenCalledTimes(1));
    expect(aiToast().description).toContain(
      "A newer version was saved from the API or an agent"
    );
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
    sendPrompt();
    land("ai source");
    await clickApply();
    await waitFor(() => expect(toastMock.warning).toHaveBeenCalledTimes(1));

    act(() => aiToast().cancel.onClick());
    expect(confirmMock).toHaveBeenCalledTimes(1);
    expect(applyCard()).not.toBeNull();

    act(() => aiToast().cancel.onClick());
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    // The refetched row arrives, and the chat re-renders the same messages
    rerender(agentTemplate);
    act(() => chat.set({ messages: [...chat.messages] }));

    await waitFor(() =>
      expect(toastMock.success).toHaveBeenCalledWith(
        "Loaded the latest version"
      )
    );
    expect(applyCard()).toBeNull();
    expect(saveBodies()).toHaveLength(1);
  });

  it("an AI apply that conflicts after a switch to the code tab says Load latest also discards code tab edits", async () => {
    const confirmMock = vi.fn().mockReturnValue(false);
    vi.stubGlobal("confirm", confirmMock);
    let answer: (r: Response) => void = () => undefined;
    const { fetchMock } = stubFetch([
      () => new Promise<Response>((resolve) => (answer = resolve)),
    ]);
    renderEditor();
    sendPrompt();
    land("ai source");
    await clickApply();
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));

    fireEvent.click(screen.getByText("show code"));
    await screen.findByLabelText("source");
    type("typed while the apply was in flight");
    await act(async () => {
      answer(conflict());
    });

    await waitFor(() => expect(toastMock.warning).toHaveBeenCalledTimes(1));
    act(() => aiToast().cancel.onClick());
    expect(confirmMock).toHaveBeenCalledWith(
      expect.stringContaining("any unsaved edits in the code tab")
    );
  });

  it("an AI conflict toast is dismissed on a tab switch, and can't move a dirty code tab's hash", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const { saveBodies } = stubFetch([
      conflict,
      saved("hash-ai"),
      saved("hash-x"),
    ]);
    renderEditor();
    sendPrompt();
    land("ai source");
    await clickApply();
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
