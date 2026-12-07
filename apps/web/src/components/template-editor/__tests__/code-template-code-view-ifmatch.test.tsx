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

function renderView(onSourceSaved = vi.fn(), onLoadLatest = vi.fn()) {
  render(
    <CodeTemplateCodeView
      ifMatch="hash-loaded"
      onLoadLatest={onLoadLatest}
      onPreviewUpdate={vi.fn()}
      onSourceSaved={onSourceSaved}
      orgSlug="acme"
      template={template}
      templateId="t1"
    />
  );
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
      expect(onSourceSaved).toHaveBeenCalledWith({ sourceHash: "hash-saved" })
    );
  });

  it("on 409 keeps the edits, does not save again, and stops autosave", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const fetchMock = vi.fn().mockResolvedValue(
      json(409, {
        error: "conflict",
        sourceHash: "hash-mcp",
        updatedAt: "2026-01-01T00:00:00.000Z",
        lastEditedFrom: "mcp",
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
          lastEditedFrom: "mcp",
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

  it("Load latest asks to confirm before discarding edits", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      json(409, {
        error: "conflict",
        sourceHash: "hash-mcp",
        updatedAt: "2026-01-01T00:00:00.000Z",
        lastEditedFrom: "mcp",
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
    const options = toastMock.warning.mock.calls[0][1];

    options.cancel.onClick();
    expect(onLoadLatest).not.toHaveBeenCalled();
    options.cancel.onClick();
    expect(onLoadLatest).toHaveBeenCalledTimes(1);
  });
});
