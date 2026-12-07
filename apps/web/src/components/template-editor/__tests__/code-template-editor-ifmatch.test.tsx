// @vitest-environment jsdom
/**
 * Half of the lost-update bug lives in the editor: which hash each save sends,
 * and when that hash moves. These tests mount the real CodeTemplateEditor and
 * the real code view, and read the requests they send.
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
    select({ actions: { setSelectedBrandKitId: vi.fn() } }),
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
  }: {
    onViewChange: (v: string) => void;
  }) => (
    <>
      <button onClick={() => onViewChange("code")} type="button">
        show code
      </button>
      <button onClick={() => onViewChange("design")} type="button">
        show design
      </button>
    </>
  ),
}));
vi.mock("../version-history-panel", () => ({
  VersionHistoryPanel: () => null,
}));
// The AI panel stands in for the real one: it applies a fixed proposal and
// reports what the editor resolved.
vi.mock("../code-template-ai-panel", () => ({
  CodeTemplateAIPanel: ({
    onApply,
  }: {
    onApply: (s: string, c: unknown) => Promise<string>;
  }) => {
    const [outcome, setOutcome] = useState("");
    return (
      <>
        <button
          onClick={async () =>
            setOutcome(
              await onApply("ai source", {
                compiledHtml: "<p>ai</p>",
                compiledText: "ai",
                variables: [],
                testData: {},
              })
            )
          }
          type="button"
        >
          apply ai
        </button>
        <output data-testid="outcome">{outcome}</output>
      </>
    );
  },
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

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status });
const saved = (hash: string) =>
  json(200, { success: true, template: { sourceHash: hash } });
const conflict = () =>
  json(409, {
    error: "conflict",
    sourceHash: "hash-agent",
    updatedAt: "2026-01-01T00:00:00.000Z",
    lastEditedFrom: "api",
  });
const bodyOf = (fetchMock: ReturnType<typeof vi.fn>, call: number) =>
  JSON.parse(fetchMock.mock.calls[call][1].body);

function renderEditor() {
  const queryClient = new QueryClient();
  queryClient.setQueryData(["templates", "detail", "acme", "t1"], template);
  render(
    <QueryClientProvider client={queryClient}>
      <CodeTemplateEditor orgSlug="acme" template={template} templateId="t1" />
    </QueryClientProvider>
  );
}

beforeEach(() => vi.clearAllMocks());
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("CodeTemplateEditor saves", () => {
  it("AI apply sends the loaded hash, then the hash the last save returned", async () => {
    const fetchMock = vi
      .fn()
      .mockImplementationOnce(async () => saved("hash-2"))
      .mockImplementationOnce(async () => saved("hash-3"));
    vi.stubGlobal("fetch", fetchMock);
    renderEditor();

    fireEvent.click(screen.getByText("apply ai"));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(bodyOf(fetchMock, 0).ifMatch).toBe("hash-1");
    await waitFor(() =>
      expect(screen.getByTestId("outcome").textContent).toBe("ok")
    );

    fireEvent.click(screen.getByText("apply ai"));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    expect(bodyOf(fetchMock, 1).ifMatch).toBe("hash-2");
  });

  it("an AI apply that hits a 409 saves nothing more, says it was not applied, and resolves conflict", async () => {
    const fetchMock = vi.fn().mockImplementation(async () => conflict());
    vi.stubGlobal("fetch", fetchMock);
    renderEditor();

    fireEvent.click(screen.getByText("apply ai"));

    await waitFor(() =>
      expect(screen.getByTestId("outcome").textContent).toBe("conflict")
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(bodyOf(fetchMock, 0).ifMatch).toBe("hash-1");
    const [title, options] = toastMock.warning.mock.calls[0];
    expect(title).toBe("The AI's change wasn't applied");
    expect(options.description).toContain("The API or an agent saved");
    expect(toastMock.success).not.toHaveBeenCalled();
  });

  it("AI Load latest asks for confirmation first", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation(async () => conflict())
    );
    const confirmMock = vi.fn().mockReturnValue(false);
    vi.stubGlobal("confirm", confirmMock);
    renderEditor();
    fireEvent.click(screen.getByText("apply ai"));
    await waitFor(() => expect(toastMock.warning).toHaveBeenCalledTimes(1));

    toastMock.warning.mock.calls[0][1].cancel.onClick();

    expect(confirmMock).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("a code tab save moves the held hash so the next save carries it", async () => {
    const fetchMock = vi
      .fn()
      .mockImplementationOnce(async () => saved("hash-2"))
      .mockImplementationOnce(async () => saved("hash-3"));
    vi.stubGlobal("fetch", fetchMock);
    renderEditor();
    fireEvent.click(screen.getByText("show code"));
    const editor = await screen.findByLabelText("source");

    fireEvent.change(editor, { target: { value: "first edit" } });
    fireEvent.click(screen.getByRole("button", { name: /save/i }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(bodyOf(fetchMock, 0).ifMatch).toBe("hash-1");
    await waitFor(() => expect(toastMock.success).toHaveBeenCalled());

    fireEvent.change(screen.getByLabelText("source"), {
      target: { value: "second edit" },
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /save/i }));
    });
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    expect(bodyOf(fetchMock, 1).ifMatch).toBe("hash-2");
  });
});
