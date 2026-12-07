// @vitest-environment jsdom
/**
 * The code tab saves on Cmd+S, the Save button and a 1-minute autosave. If
 * those saves do not carry the sourceHash the editor loaded, a person with the
 * tab open silently overwrites a commit made elsewhere (MCP, CLI). These tests
 * drive the rendered view and read the request it actually sends.
 */

import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import type { Template } from "@wraps/db";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const toastMock = vi.hoisted(() => ({
  success: vi.fn(),
  error: vi.fn(),
  warning: vi.fn(),
  dismiss: vi.fn(),
}));
vi.mock("sonner", () => ({ toast: toastMock }));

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
vi.mock("@wraps/ui/components/ui/tooltip", () => ({
  Tooltip: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  TooltipTrigger: ({ children }: { children: React.ReactNode }) => (
    <>{children}</>
  ),
  TooltipContent: () => null,
}));
vi.mock("@/lib/compile-template", () => ({
  compileTemplate: vi.fn().mockResolvedValue({
    compiledHtml: "<p>compiled</p>",
    compiledText: "compiled",
    variables: [],
    testData: {},
  }),
}));

import { IF_MATCH_EMPTY } from "@wraps/template-store/if-match";
import { CodeTemplateCodeView } from "../code-template-code-view";

const template = {
  id: "t1",
  source: "original source",
  compiledHtml: "<p>old</p>",
  sourceHash: "hash-loaded",
  cliProjectPath: null,
} as unknown as Template;

function json(status: number, body: unknown) {
  return new Response(JSON.stringify(body), { status });
}

function viewElement(
  props: { baseSource?: string | null; ifMatch?: string | null },
  onSourceSaved = vi.fn(),
  onLoadLatest = vi.fn()
) {
  return (
    <CodeTemplateCodeView
      base={{
        source:
          props.baseSource === undefined ? "original source" : props.baseSource,
        hash: props.ifMatch === undefined ? "hash-loaded" : props.ifMatch,
      }}
      onLoadLatest={onLoadLatest}
      onPreviewUpdate={vi.fn()}
      onSourceSaved={onSourceSaved}
      orgSlug="acme"
      template={template}
      templateId="t1"
    />
  );
}

function renderView(onSourceSaved = vi.fn(), onLoadLatest = vi.fn()) {
  render(viewElement({}, onSourceSaved, onLoadLatest));
  fireEvent.change(screen.getByLabelText("source"), {
    target: { value: "my edit" },
  });
  return { onSourceSaved, onLoadLatest };
}

const bodyOf = (fetchMock: ReturnType<typeof vi.fn>, call: number) =>
  JSON.parse(fetchMock.mock.calls[call][1].body);

beforeEach(() => {
  vi.clearAllMocks();
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("code tab save", () => {
  it("sends the loaded sourceHash as ifMatch and hands the saved row up", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(
        json(200, { success: true, template: { sourceHash: "hash-saved" } })
      );
    vi.stubGlobal("fetch", fetchMock);
    const { onSourceSaved } = renderView();

    fireEvent.click(screen.getByRole("button", { name: /save/i }));

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(bodyOf(fetchMock, 0).ifMatch).toBe("hash-loaded");
    await waitFor(() =>
      expect(onSourceSaved).toHaveBeenCalledWith({
        source: "my edit",
        sourceHash: "hash-saved",
      })
    );
  });

  it("on 409 keeps the edits, does not save again, and stops autosave", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const fetchMock = vi.fn().mockResolvedValue(
      json(409, {
        error: "conflict",
        sourceHash: "hash-mcp",
        updatedAt: "2026-01-01T00:00:00.000Z",
        lastEditedFrom: "api",
      })
    );
    vi.stubGlobal("fetch", fetchMock);
    const { onSourceSaved } = renderView();

    fireEvent.click(screen.getByRole("button", { name: /save/i }));
    await waitFor(() => expect(toastMock.warning).toHaveBeenCalledTimes(1));

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(onSourceSaved).not.toHaveBeenCalled();
    expect((screen.getByLabelText("source") as HTMLTextAreaElement).value).toBe(
      "my edit"
    );

    await act(async () => {
      await vi.advanceTimersByTimeAsync(5 * 60_000);
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("Overwrite saves once more with the 409's sourceHash", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        json(409, {
          error: "conflict",
          sourceHash: "hash-mcp",
          updatedAt: "2026-01-01T00:00:00.000Z",
          lastEditedFrom: "api",
        })
      )
      .mockResolvedValueOnce(
        json(200, { success: true, template: { sourceHash: "hash-new" } })
      );
    vi.stubGlobal("fetch", fetchMock);
    const { onSourceSaved } = renderView();

    fireEvent.click(screen.getByRole("button", { name: /save/i }));
    await waitFor(() => expect(toastMock.warning).toHaveBeenCalledTimes(1));
    const options = toastMock.warning.mock.calls[0][1];
    await act(async () => {
      options.action.onClick();
    });

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    expect(bodyOf(fetchMock, 1).ifMatch).toBe("hash-mcp");
    expect(bodyOf(fetchMock, 1).source).toBe("my edit");
    await waitFor(() => expect(onSourceSaved).toHaveBeenCalledTimes(1));
  });

  it("Load latest asks to confirm; declining keeps the edits, and saving again re-offers the choice", async () => {
    const fetchMock = vi.fn().mockImplementation(async () =>
      json(409, {
        error: "conflict",
        sourceHash: "hash-mcp",
        updatedAt: "2026-01-01T00:00:00.000Z",
        lastEditedFrom: "api",
      })
    );
    vi.stubGlobal("fetch", fetchMock);
    const confirmMock = vi
      .fn()
      .mockReturnValueOnce(false)
      .mockReturnValue(true);
    vi.stubGlobal("confirm", confirmMock);
    const { onLoadLatest } = renderView();

    fireEvent.click(screen.getByRole("button", { name: /save/i }));
    await waitFor(() => expect(toastMock.warning).toHaveBeenCalledTimes(1));
    toastMock.warning.mock.calls[0][1].cancel.onClick();
    expect(confirmMock).toHaveBeenCalledTimes(1);
    expect(onLoadLatest).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: /save/i }));
    await waitFor(() => expect(toastMock.warning).toHaveBeenCalledTimes(2));
    toastMock.warning.mock.calls[1][1].cancel.onClick();
    expect(onLoadLatest).toHaveBeenCalledTimes(1);
  });

  it("names an agent commit as the API or an agent, with a stable toast id", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        json(409, {
          error: "conflict",
          sourceHash: "hash-mcp",
          updatedAt: "2026-01-01T00:00:00.000Z",
          lastEditedFrom: "api",
        })
      )
    );
    renderView();
    fireEvent.click(screen.getByRole("button", { name: /save/i }));
    await waitFor(() => expect(toastMock.warning).toHaveBeenCalledTimes(1));
    const options = toastMock.warning.mock.calls[0][1];
    expect(options.description).toContain(
      "A newer version was saved from the API or an agent"
    );
    expect(options.id).toBe("save-conflict-t1");
  });

  it("names the dashboard, not another session, and names no one when the origin is unknown", async () => {
    const conflictFrom = (lastEditedFrom: string | null) =>
      json(409, {
        error: "conflict",
        sourceHash: "h",
        updatedAt: "",
        lastEditedFrom,
      });
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValueOnce(conflictFrom("dashboard"))
        .mockResolvedValueOnce(conflictFrom(null))
    );
    renderView();
    fireEvent.click(screen.getByRole("button", { name: /save/i }));
    await waitFor(() => expect(toastMock.warning).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByRole("button", { name: /save/i }));
    await waitFor(() => expect(toastMock.warning).toHaveBeenCalledTimes(2));

    const [dashboard, unknown] = toastMock.warning.mock.calls.map(
      ([, options]) => options.description as string
    );
    expect(dashboard).toMatch(
      /^A newer version was saved from the dashboard since/
    );
    expect(dashboard).not.toContain("session");
    expect(unknown).toMatch(/^A newer version was saved since you last loaded/);
  });

  it("dismisses the conflict toast when the view unmounts", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        json(409, {
          error: "conflict",
          sourceHash: "x",
          updatedAt: "",
          lastEditedFrom: "cli",
        })
      )
    );
    renderView();
    cleanup();
    expect(toastMock.dismiss).toHaveBeenCalledWith("save-conflict-t1");
  });

  it("a new base prop doesn't re-base a mounted view, even while clean: its text and hash stay", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(
        json(200, { success: true, template: { sourceHash: "hash-saved" } })
      );
    vi.stubGlobal("fetch", fetchMock);
    const { rerender } = render(viewElement({}));

    rerender(
      viewElement({ baseSource: "agent source", ifMatch: "hash-agent" })
    );

    expect((screen.getByLabelText("source") as HTMLTextAreaElement).value).toBe(
      "original source"
    );
    expect(screen.queryByText("Modified")).toBeNull();
    fireEvent.change(screen.getByLabelText("source"), {
      target: { value: "original source, edited" },
    });
    fireEvent.click(screen.getByRole("button", { name: /save/i }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(bodyOf(fetchMock, 0).ifMatch).toBe("hash-loaded");
  });

  it("a template with no source yet: the first save expects it still empty, then sends the saved hash", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        json(200, { success: true, template: { sourceHash: "hash-first" } })
      )
      .mockResolvedValueOnce(
        json(200, { success: true, template: { sourceHash: "hash-second" } })
      );
    vi.stubGlobal("fetch", fetchMock);
    render(viewElement({ baseSource: null, ifMatch: null }));

    fireEvent.change(screen.getByLabelText("source"), {
      target: { value: "first source" },
    });
    fireEvent.click(screen.getByRole("button", { name: /save/i }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(bodyOf(fetchMock, 0).ifMatch).toBe(IF_MATCH_EMPTY);
    await waitFor(() => expect(toastMock.success).toHaveBeenCalled());

    fireEvent.change(screen.getByLabelText("source"), {
      target: { value: "second source" },
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /save/i }));
    });
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    expect(bodyOf(fetchMock, 1).ifMatch).toBe("hash-first");
  });

  it("keeps the person's edits and their hash when the editor moves the base under them", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      json(409, {
        error: "conflict",
        sourceHash: "hash-agent",
        updatedAt: "",
        lastEditedFrom: "api",
      })
    );
    vi.stubGlobal("fetch", fetchMock);
    const { rerender } = render(viewElement({}));
    fireEvent.change(screen.getByLabelText("source"), {
      target: { value: "my edit" },
    });
    rerender(
      viewElement({ baseSource: "agent source", ifMatch: "hash-agent" })
    );
    expect((screen.getByLabelText("source") as HTMLTextAreaElement).value).toBe(
      "my edit"
    );
    expect(screen.getByText("Modified")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: /save/i }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(bodyOf(fetchMock, 0)).toMatchObject({
      source: "my edit",
      ifMatch: "hash-loaded",
    });
    await waitFor(() => expect(toastMock.warning).toHaveBeenCalledTimes(1));
  });

  it("Discard turns autosave back on for the next edit", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        json(409, {
          error: "conflict",
          sourceHash: "x",
          updatedAt: "",
          lastEditedFrom: "cli",
        })
      )
      .mockResolvedValue(
        json(200, { success: true, template: { sourceHash: "h" } })
      );
    vi.stubGlobal("fetch", fetchMock);
    renderView();
    fireEvent.click(screen.getByRole("button", { name: /save/i }));
    await waitFor(() => expect(toastMock.warning).toHaveBeenCalledTimes(1));

    fireEvent.click(screen.getByRole("button", { name: /discard/i }));
    fireEvent.change(screen.getByLabelText("source"), {
      target: { value: "new edit" },
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(61_000);
    });
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
  });
});
