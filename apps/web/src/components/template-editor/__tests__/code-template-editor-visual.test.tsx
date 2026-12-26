// @vitest-environment jsdom
/**
 * The Visual view in the rollout editor: which view opens first, what Visual
 * shows for a template it can't edit, and that a Visual keep moves the base
 * the Code view mounts from. Mounts the real editor, canvas view, canvas hook,
 * inspector and code view; the API is a fake behind `fetch`.
 */

import {
  QueryClient,
  QueryClientProvider,
  useQuery,
} from "@tanstack/react-query";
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
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

vi.mock("sonner", () => ({
  toast: {
    success: vi.fn(),
    error: vi.fn(),
    warning: vi.fn(),
    info: vi.fn(),
    dismiss: vi.fn(),
  },
}));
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
  TooltipTrigger: ({ render }: { render?: React.ReactNode }) => <>{render}</>,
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
vi.mock("../code-template-ai-panel", () => ({
  CodeTemplateAIPanel: ({
    currentHash,
    onApply,
  }: {
    currentHash: string | null;
    onApply: (s: string, c: unknown, ifMatch: string | null) => unknown;
  }) => (
    <div>
      AI panel
      <button
        onClick={() =>
          onApply(
            "ai source",
            {
              compiledHtml: "<p>ai</p>",
              compiledText: "ai",
              variables: [],
              testData: {},
            },
            currentHash
          )
        }
        type="button"
      >
        apply proposal
      </button>
    </div>
  ),
}));
vi.mock("../send-test-modal", () => ({
  SendTestModal: ({ isOpen }: { isOpen: boolean }) =>
    isOpen ? <div>send test modal</div> : null,
}));
vi.mock("../success-celebration", () => ({ SuccessCelebration: () => null }));
vi.mock("../code-template-preview", () => ({
  CodeTemplatePreview: () => <div>preview panel</div>,
}));
vi.mock("../version-history-panel", () => ({
  VersionHistoryPanel: ({
    onRestored,
  }: {
    onRestored: (t: unknown) => void;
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
// Shows the current view and save status, one button per tab the editor
// asks for, and Publish, Send test and Duplicate.
vi.mock("../code-template-toolbar", () => ({
  CodeTemplateToolbar: ({
    view,
    views,
    saveStatus,
    lastSavedAt,
    onViewChange,
    onPublish,
    onSendTest,
    onDuplicate,
    onToggleVersionHistory,
  }: {
    view: string;
    views?: string[];
    saveStatus: string;
    lastSavedAt?: Date;
    onViewChange: (v: string) => void;
    onPublish: () => void;
    onSendTest: () => void;
    onDuplicate: () => void;
    onToggleVersionHistory: () => void;
  }) => (
    <div>
      <output aria-label="current view">{view}</output>
      <output aria-label="save status">{saveStatus}</output>
      <output aria-label="last saved">{lastSavedAt ? "set" : ""}</output>
      <button onClick={onPublish} type="button">
        publish
      </button>
      <button onClick={onSendTest} type="button">
        send test
      </button>
      <button onClick={onDuplicate} type="button">
        duplicate
      </button>
      <button onClick={onToggleVersionHistory} type="button">
        history
      </button>
      {(views ?? ["design", "code"]).map((v) => (
        <button key={v} onClick={() => onViewChange(v)} type="button">
          tab {v}
        </button>
      ))}
    </div>
  ),
}));

import { toast } from "sonner";
import {
  useDuplicateTemplate,
  usePublishTemplate,
} from "@/hooks/use-template-queries";
import { BLANK_EMAIL_SOURCE } from "@/lib/starter-templates";
import { canvasKeys, EDITOR_TIMEOUT_MS } from "../canvas/canvas-api";
import {
  COULDNT_SAVE,
  IDLE_KEEP_MS,
  KEEP_RETRY_MS,
  NOTICES,
} from "../canvas/use-canvas-editor";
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
const keptTemplate = {
  ...template,
  source: "kept source",
  sourceHash: "hash-kept",
} as Template;

const editableTree = {
  bundleHash: "bh-1",
  entry: "templates/t.tsx",
  codeOnly: false,
  codeOnlyReasons: [],
  codeNodes: [],
  issues: [],
  rootId: "0#r",
  nodes: [
    { id: "0#r", kind: "element", tag: "Html", childIds: ["0.0#h"] },
    {
      id: "0.0#h",
      kind: "element",
      tag: "Heading",
      childIds: ["0.0.0#x"],
    },
    { id: "0.0.0#x", kind: "text", value: "Welcome", childIds: [] },
  ],
};

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status });

type Route = { method: string; url: string; body: unknown };

function stubApi(
  tree: unknown | (() => Promise<Response>),
  keep: () => Promise<Response> = async () =>
    json(200, { turnId: "t", bundleHash: "bh-kept" }),
  ops?: () => Promise<Response>,
  save: () => Promise<Response> = async () =>
    json(200, { success: true, template: { sourceHash: "hash-3" } }),
  row: () => unknown = () => keptTemplate
) {
  const calls: Route[] = [];
  let renders = 0;
  let bundleHash = "bh-1";
  const fetchMock = vi.fn(async (url: string, init: RequestInit = {}) => {
    const method = init.method ?? "GET";
    calls.push({
      method,
      url,
      body: init.body ? JSON.parse(init.body as string) : undefined,
    });
    if (url.includes("/editor/tree")) {
      return typeof tree === "function"
        ? (tree as () => Promise<Response>)()
        : json(200, tree);
    }
    if (url.endsWith("/editor/render")) {
      renders += 1;
      return json(200, {
        // Each render is a new document, as a real one after an edit would be.
        html: `<html><body><h1 data-node-id="0.0#h">Welcome</h1><!-- ${renders} --></body></html>`,
        issues: [],
      });
    }
    if (url.endsWith("/editor/ops") && ops) {
      return ops();
    }
    if (url.endsWith("/editor/ops")) {
      bundleHash = "bh-2";
      return json(200, { seq: 1, turnId: "t", bundleHash });
    }
    if (url.includes("/editor/inline?")) {
      return json(200, {
        ok: true,
        bundleHash,
        blockId: "0.0#h",
        runs: [{ type: "text", text: "Welcome", marks: [] }],
        variables: [],
        stringOnly: false,
        plainOnly: false,
        stringOnlyKeys: [],
        keyNodeIds: {},
      });
    }
    if (url.endsWith("/keep")) {
      return keep();
    }
    if (url.endsWith("/save-source")) {
      return save();
    }
    return json(200, row());
  });
  vi.stubGlobal("fetch", fetchMock);
  return {
    calls,
    of: (pred: (c: Route) => boolean) => calls.filter(pred),
  };
}

function renderEditor(
  loaded: Template = template,
  queryClient = new QueryClient()
) {
  queryClient.setQueryData(["templates", "detail", "acme", "t1"], loaded);
  return render(
    <QueryClientProvider client={queryClient}>
      <CodeTemplateEditor orgSlug="acme" template={loaded} templateId="t1" />
    </QueryClientProvider>
  );
}

const currentView = () => screen.getByLabelText("current view").textContent;
const saveStatus = () => screen.getByLabelText("save status").textContent;
const keepsOf = (api: ReturnType<typeof stubApi>) =>
  api.of((c) => c.url.endsWith("/keep"));

/** Keep answers: 429 for the first `limited` calls, then 200. */
function keepLimited(limited: number) {
  let n = 0;
  return async () => {
    n += 1;
    return n <= limited
      ? json(429, { error: "rate" })
      : json(200, { turnId: "t", bundleHash: "bh-kept" });
  };
}

/** The nonce the canvas script in the frame's current document puts in its messages. */
const frameNonce = (frame: HTMLIFrameElement) =>
  /var NONCE = "([^"]+)"/.exec(frame.getAttribute("srcdoc") ?? "")?.[1];

/** A message from the frame's current document. */
function fromFrame(frame: HTMLIFrameElement, data: Record<string, unknown>) {
  act(() => {
    window.dispatchEvent(
      new MessageEvent("message", {
        data: { ...data, nonce: frameNonce(frame) },
        source: frame.contentWindow,
      })
    );
  });
}

/** Select the heading in the canvas and centre it; resolves once the op is sent. */
async function centreHeading(api: ReturnType<typeof stubApi>) {
  const frame = (await screen.findByTitle(
    "Template canvas"
  )) as HTMLIFrameElement;
  act(() => {
    window.dispatchEvent(
      new MessageEvent("message", {
        data: {
          type: "wraps-canvas:select",
          id: "0.0#h",
          nonce: frameNonce(frame),
        },
        source: frame.contentWindow,
      })
    );
  });
  fireEvent.click(await screen.findByRole("button", { name: "Align center" }));
  await waitFor(() =>
    expect(api.of((c) => c.url.endsWith("/editor/ops"))).toHaveLength(1)
  );
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

// The editor loads CanvasView with a dynamic import, so the first test that shows
// the canvas would pay for its whole module graph (a cold transform, tens of
// seconds under load) inside findByTitle's 1 s. Load it once here, with its own
// allowance: the 30 s hook timeout would fail every test in the file if the
// import took longer, and a transform costs CPU, not a number of seconds.
const COLD_IMPORT_ALLOWANCE_MS = 300_000;
beforeAll(async () => {
  await import("../canvas/canvas-view");
}, COLD_IMPORT_ALLOWANCE_MS);

beforeEach(() => {
  vi.clearAllMocks();
});

describe("CodeTemplateEditor: the Visual view", () => {
  it("asks the toolbar for Visual, Design and Code tabs", async () => {
    stubApi(editableTree);
    renderEditor();
    expect(screen.getByText("tab visual")).toBeTruthy();
    expect(screen.getByText("tab design")).toBeTruthy();
    expect(screen.getByText("tab code")).toBeTruthy();
    await waitFor(() => expect(currentView()).toBe("visual"));
  });

  it("opens on Visual when the tree is visually editable, with the canvas in place of the preview", async () => {
    stubApi(editableTree);
    renderEditor();
    await waitFor(() => expect(currentView()).toBe("visual"));
    expect(await screen.findByTitle("Template canvas")).toBeTruthy();
    expect(screen.queryByText("preview panel")).toBeNull();
    expect(screen.queryByText("AI panel")).toBeNull();
  });

  it("toggles the frame between 600 px desktop and 375 px mobile", async () => {
    stubApi(editableTree);
    renderEditor();
    const frame = await screen.findByTitle("Template canvas");
    const width = () =>
      frame.parentElement?.style.getPropertyValue("--canvas-w");
    expect(width()).toBe("600px");
    fireEvent.click(screen.getByRole("button", { name: "Mobile" }));
    expect(width()).toBe("375px");
    fireEvent.click(screen.getByRole("button", { name: "Desktop" }));
    expect(width()).toBe("600px");
  });

  it("opens on Design for a code-only tree; Visual shows why and offers Code", async () => {
    stubApi({
      ...editableTree,
      codeOnly: true,
      codeOnlyReasons: ['imports "lodash", which is outside the allowlist'],
    });
    renderEditor();
    await screen.findByText("AI panel");
    await waitFor(() => expect(currentView()).toBe("design"));

    fireEvent.click(screen.getByText("tab visual"));
    expect(
      await screen.findByText(
        'imports "lodash", which is outside the allowlist'
      )
    ).toBeTruthy();
    expect(screen.queryByTitle("Template canvas")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Open in Code" }));
    expect(await screen.findByLabelText("source")).toBeTruthy();
    expect(currentView()).toBe("code");
  });

  it("opens on Design when the tree has no root; Visual shows the tree's issues", async () => {
    stubApi({
      ...editableTree,
      bundleHash: null,
      rootId: null,
      nodes: [],
      issues: [{ at: "module", message: "Unexpected token (3:4)" }],
    });
    renderEditor();
    await waitFor(() => expect(currentView()).toBe("design"));
    fireEvent.click(screen.getByText("tab visual"));
    expect(await screen.findByText("Unexpected token (3:4)")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Open in Code" })).toBeTruthy();
  });

  it.each<[number, string]>([
    [422, "unsupported_template"],
    [404, "not_found"],
  ])(
    "opens on Design after one read when the API says it can't be read (%i)",
    async (status, error) => {
      const api = stubApi(() => Promise.resolve(json(status, { error })));
      renderEditor();
      await screen.findByText("AI panel");
      await waitFor(() => expect(currentView()).toBe("design"));
      // Past the wait before a second read.
      await act(() => new Promise((resolve) => setTimeout(resolve, 700)));
      expect(api.of((c) => c.url.includes("/editor/tree"))).toHaveLength(1);
      expect(toast.error).not.toHaveBeenCalled();
    }
  );

  /** A tree route that fails `failures` reads with `failed`, then answers. */
  function treeFailing(failures: number, failed: () => Promise<Response>) {
    let reads = 0;
    return () => {
      reads += 1;
      return reads <= failures
        ? failed()
        : Promise.resolve(json(200, editableTree));
    };
  }

  const NO_ANSWER: [string, () => Promise<Response>][] = [
    [
      "a dropped connection",
      () => Promise.reject(new TypeError("Load failed")),
    ],
    ["a 502", async () => json(502, { error: "Failed to reach the API" })],
    ["a 429", async () => json(429, { error: "rate_limited" })],
    ["a 200 that doesn't parse", async () => json(200, {})],
  ];

  it.each(NO_ANSWER)(
    "reads the tree again after %s, and opens on Visual",
    async (_, failed) => {
      stubApi(treeFailing(1, failed));
      renderEditor();
      await waitFor(() => expect(currentView()).toBe("visual"), {
        timeout: 3000,
      });
      expect(await screen.findByTitle("Template canvas")).toBeTruthy();
      expect(toast.error).not.toHaveBeenCalled();
    }
  );

  it("opens on Visual when the first read is never answered and the second is", async () => {
    vi.useFakeTimers();
    try {
      stubApi(treeFailing(1, () => new Promise<Response>(() => undefined)));
      renderEditor();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(EDITOR_TIMEOUT_MS + 1000);
      });
      expect(currentView()).toBe("visual");
    } finally {
      vi.useRealTimers();
    }
  });

  it("opens on Design and says why when neither read is answered; Visual reads again", async () => {
    const api = stubApi(
      treeFailing(2, async () => json(502, { error: "Failed to reach" }))
    );
    renderEditor();
    await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(1), {
      timeout: 3000,
    });
    expect(vi.mocked(toast.error).mock.calls[0]?.[0]).toBe(
      "Couldn't open the visual editor"
    );
    expect(currentView()).toBe("design");
    expect(api.of((c) => c.url.includes("/editor/tree"))).toHaveLength(2);

    fireEvent.click(screen.getByText("tab visual"));
    expect(await screen.findByTitle("Template canvas")).toBeTruthy();
  });

  // The query client outlives the editor, and its cache with it.
  it("opened again after both reads failed, waits for the new read before choosing", async () => {
    let down = true;
    stubApi(() =>
      Promise.resolve(down ? json(502, {}) : json(200, editableTree))
    );
    const client = new QueryClient();
    const first = renderEditor(template, client);
    await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(1), {
      timeout: 3000,
    });
    first.unmount();
    vi.mocked(toast.error).mockClear();

    down = false;
    renderEditor(template, client);
    await waitFor(() => expect(currentView()).toBe("visual"), {
      timeout: 3000,
    });
    expect(toast.error).not.toHaveBeenCalled();
  });

  it("opened again after a later read failed, opens on Visual without saying it couldn't", async () => {
    let down = false;
    stubApi(() =>
      Promise.resolve(down ? json(502, {}) : json(200, editableTree))
    );
    const client = new QueryClient();
    const first = renderEditor(template, client);
    expect(await screen.findByTitle("Template canvas")).toBeTruthy();
    down = true;
    // The tab-return read.
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    const key = canvasKeys.tree("acme", "t1", null);
    await waitFor(() =>
      expect(client.getQueryState(key)?.status).toBe("error")
    );
    first.unmount();

    renderEditor(template, client);
    await waitFor(() => expect(currentView()).toBe("visual"));
    expect(toast.error).not.toHaveBeenCalled();
  });

  it.each<[string, () => void]>([
    [
      "a press in the Design panel",
      () => fireEvent.pointerDown(screen.getByText("AI panel")),
    ],
    [
      "a key in the Design panel",
      () => fireEvent.keyDown(screen.getByText("apply proposal"), { key: "a" }),
    ],
    [
      "a click on the Design tab",
      () => fireEvent.click(screen.getByText("tab design")),
    ],
  ])(
    "%s before the tree arrives picks Design, and the panel stays",
    async (_, pick) => {
      let answer: (r: Response) => void = () => undefined;
      stubApi(
        () =>
          new Promise<Response>((resolve) => {
            answer = resolve;
          })
      );
      const client = new QueryClient();
      renderEditor(template, client);
      const panel = screen.getByText("AI panel");
      await act(async () => pick());
      await act(async () => answer(json(200, editableTree)));
      const key = canvasKeys.tree("acme", "t1", null);
      await waitFor(() =>
        expect(client.getQueryState(key)?.status).toBe("success")
      );
      await act(async () => {});
      expect(currentView()).toBe("design");
      expect(screen.getByText("AI panel")).toBe(panel);
    }
  );

  it("keeps a tab picked while the tree is being read again", async () => {
    let answer: (r: Response) => void = () => undefined;
    let reads = 0;
    stubApi(() => {
      reads += 1;
      return reads === 1
        ? Promise.resolve(json(502, {}))
        : new Promise<Response>((resolve) => {
            answer = resolve;
          });
    });
    renderEditor();
    await waitFor(() => expect(reads).toBe(2), { timeout: 3000 });
    fireEvent.click(screen.getByText("tab code"));
    await act(async () => answer(json(200, editableTree)));
    expect(currentView()).toBe("code");
    expect(toast.error).not.toHaveBeenCalled();
  });

  it("keeps a tab picked before the tree arrives", async () => {
    let answer: (r: Response) => void = () => undefined;
    stubApi(
      () =>
        new Promise<Response>((resolve) => {
          answer = resolve;
        })
    );
    renderEditor();
    fireEvent.click(screen.getByText("tab code"));
    await act(async () => answer(json(200, editableTree)));
    expect(currentView()).toBe("code");
  });

  it("after a Visual keep, switching to Code mounts the code view with the kept source and hash", async () => {
    const api = stubApi(editableTree);
    renderEditor();
    await centreHeading(api);

    // Leaving Visual keeps the draft first, then reloads the template.
    fireEvent.click(screen.getByText("tab code"));
    const source = (await screen.findByLabelText(
      "source"
    )) as HTMLTextAreaElement;
    expect(source.value).toBe("kept source");
    const keepAt = api.calls.findIndex((c) => c.url.endsWith("/keep"));
    const reloadAt = api.calls.findIndex(
      (c, i) => i > keepAt && c.url === "/api/acme/emails/templates/t1"
    );
    expect(keepAt).toBeGreaterThan(-1);
    expect(reloadAt).toBeGreaterThan(keepAt);

    // The next save goes out against the kept hash, not the one before it.
    fireEvent.change(source, { target: { value: "kept source, edited" } });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /^save$/i }));
    });
    await waitFor(() =>
      expect(api.of((c) => c.url.endsWith("/save-source"))).toHaveLength(1)
    );
    expect(
      api.of((c) => c.url.endsWith("/save-source"))[0]?.body
    ).toMatchObject({ source: "kept source, edited", ifMatch: "hash-kept" });
  });

  it("a switch away from Visual waits for the keep before the next view mounts", async () => {
    let releaseKeep: () => void = () => undefined;
    const api = stubApi(
      editableTree,
      () =>
        new Promise<Response>((resolve) => {
          releaseKeep = () =>
            resolve(json(200, { turnId: "t", bundleHash: "bh-kept" }));
        })
    );
    renderEditor();
    await centreHeading(api);

    fireEvent.click(screen.getByText("tab code"));
    await waitFor(() =>
      expect(api.of((c) => c.url.endsWith("/keep"))).toHaveLength(1)
    );
    expect(currentView()).toBe("visual");
    expect(screen.queryByLabelText("source")).toBeNull();

    await act(async () => releaseKeep());
    const source = (await screen.findByLabelText(
      "source"
    )) as HTMLTextAreaElement;
    expect(currentView()).toBe("code");
    expect(source.value).toBe("kept source");
  });

  it("a switch whose keep gets a 429 stays on Visual with an error, and retries once after 10 s", async () => {
    const api = stubApi(editableTree, keepLimited(1));
    renderEditor();
    await centreHeading(api);
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      fireEvent.click(screen.getByText("tab code"));
      await waitFor(() => expect(saveStatus()).toBe("error"));
      expect(keepsOf(api)).toHaveLength(1);
      expect(currentView()).toBe("visual");
      expect(screen.queryByLabelText("source")).toBeNull();
      expect(screen.getByText(NOTICES.retrying)).toBeTruthy();

      await act(async () => {
        await vi.advanceTimersByTimeAsync(KEEP_RETRY_MS);
      });
      await waitFor(() => expect(keepsOf(api)).toHaveLength(2));
      expect(currentView()).toBe("visual");
      await act(async () => {
        await vi.advanceTimersByTimeAsync(KEEP_RETRY_MS * 3);
      });
      expect(keepsOf(api)).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("a switch whose keep gets a 409 stays on Visual with the dropped-edits notice; the next click switches", async () => {
    const api = stubApi(editableTree, async () =>
      json(409, { error: "conflict", reason: "bundleHash" })
    );
    renderEditor();
    await centreHeading(api);

    fireEvent.click(screen.getByText("tab code"));
    await waitFor(() => expect(saveStatus()).toBe("error"));
    expect(currentView()).toBe("visual");
    expect(screen.queryByLabelText("source")).toBeNull();
    expect(await screen.findByText(NOTICES.droppedElsewhere)).toBeTruthy();

    // The draft is gone, so nothing is left to lose: the next click switches.
    fireEvent.click(screen.getByText("tab code"));
    await waitFor(() => expect(currentView()).toBe("code"));
    expect(keepsOf(api)).toHaveLength(1);
  });

  it("a switch made while a first edit's reply is out, and lost, stays on Visual; the next good save clears the error", async () => {
    let drop: () => void = () => undefined;
    let sent = 0;
    const api = stubApi(editableTree, undefined, () => {
      sent += 1;
      return sent === 1
        ? new Promise<Response>((_, reject) => {
            drop = () => reject(new TypeError("Load failed"));
          })
        : Promise.resolve(json(200, { seq: 2, turnId: "t", bundleHash: "b2" }));
    });
    renderEditor();
    await centreHeading(api);
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      fireEvent.click(screen.getByText("tab code"));
      await waitFor(() => expect(saveStatus()).toBe("saving"));
      await act(async () => drop());

      await waitFor(() => expect(saveStatus()).toBe("error"));
      expect(currentView()).toBe("visual");
      expect(screen.queryByLabelText("source")).toBeNull();
      expect(screen.getByText("Couldn't apply the change")).toBeTruthy();

      fireEvent.click(screen.getByRole("button", { name: "Align right" }));
      await waitFor(() => expect(sent).toBe(2));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(IDLE_KEEP_MS);
      });
      await waitFor(() => expect(saveStatus()).toBe("saved"));
      fireEvent.click(screen.getByText("tab code"));
      await waitFor(() => expect(currentView()).toBe("code"));
    } finally {
      vi.useRealTimers();
    }
  });

  /** `stubApi`, with an undo that takes back the draft's only change. */
  function withUndo() {
    const answered = globalThis.fetch;
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) =>
      url.endsWith("/undo")
        ? json(200, { seq: 2, bundleHash: "bh-1", lastSeq: null })
        : answered(url, init)
    );
  }

  /** The canvas's next edit, undone, and the idle keep that drops its draft. */
  async function editUndoAndIdle(sent: () => number) {
    const before = sent();
    fireEvent.click(screen.getByRole("button", { name: "Align right" }));
    await waitFor(() => expect(sent()).toBe(before + 1));
    const undo = screen.getByRole("button", { name: "Undo" });
    await waitFor(() =>
      expect((undo as HTMLButtonElement).disabled).toBe(false)
    );
    fireEvent.click(undo);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(IDLE_KEEP_MS);
    });
  }

  it("the Save failed of a switch clears once every change after it is undone", async () => {
    let drop: () => void = () => undefined;
    let sent = 0;
    const api = stubApi(editableTree, undefined, () => {
      sent += 1;
      return sent === 1
        ? new Promise<Response>((_, reject) => {
            drop = () => reject(new TypeError("Load failed"));
          })
        : Promise.resolve(json(200, { seq: 2, turnId: "t", bundleHash: "b2" }));
    });
    withUndo();
    renderEditor();
    await centreHeading(api);
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      fireEvent.click(screen.getByText("tab code"));
      await waitFor(() => expect(saveStatus()).toBe("saving"));
      await act(async () => drop());
      await waitFor(() => expect(saveStatus()).toBe("error"));

      await editUndoAndIdle(() => sent);
      await waitFor(() => expect(saveStatus()).toBe("saved"));
      expect(api.of((c) => c.method === "DELETE").length).toBeGreaterThan(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("another save's Save failed stays when the canvas drops an undone draft", async () => {
    let sent = 0;
    stubApi(
      editableTree,
      undefined,
      () => {
        sent += 1;
        return Promise.resolve(
          json(200, { seq: 2, turnId: "t", bundleHash: "b2" })
        );
      },
      async () => json(500, { error: "nope" })
    );
    withUndo();
    renderEditor();
    expect(await screen.findByTitle("Template canvas")).toBeTruthy();
    fireEvent.click(screen.getByText("tab design"));
    fireEvent.click(await screen.findByText("apply proposal"));
    await waitFor(() => expect(saveStatus()).toBe("error"));
    fireEvent.click(screen.getByText("tab visual"));
    const frame = (await screen.findByTitle(
      "Template canvas"
    )) as HTMLIFrameElement;
    fromFrame(frame, { type: "wraps-canvas:select", id: "0.0#h" });
    await screen.findByRole("button", { name: "Align right" });
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      await editUndoAndIdle(() => sent);
      expect(saveStatus()).toBe("error");
    } finally {
      vi.useRealTimers();
    }
  });

  it("a switch made with a second edit queued behind a lost first one says why it stays on Visual", async () => {
    let drop: () => void = () => undefined;
    let sent = 0;
    stubApi(editableTree, undefined, () => {
      sent += 1;
      return sent === 1
        ? new Promise<Response>((_, reject) => {
            drop = () => reject(new TypeError("Load failed"));
          })
        : Promise.resolve(json(200, { seq: 2, turnId: "t", bundleHash: "b2" }));
    });
    renderEditor();
    const frame = (await screen.findByTitle(
      "Template canvas"
    )) as HTMLIFrameElement;
    fromFrame(frame, { type: "wraps-canvas:select", id: "0.0#h" });
    fireEvent.click(
      await screen.findByRole("button", { name: "Align center" })
    );
    await waitFor(() => expect(sent).toBe(1));
    fireEvent.click(screen.getByRole("button", { name: "Align right" }));
    fireEvent.click(screen.getByText("tab code"));
    await waitFor(() => expect(saveStatus()).toBe("saving"));
    await act(async () => drop());

    await waitFor(() => expect(saveStatus()).toBe("error"));
    expect(sent).toBe(2);
    expect(currentView()).toBe("visual");
    expect(screen.getByText("Couldn't apply the change")).toBeTruthy();
  });

  it("Publish and Send test keep the canvas draft first, and stop when it didn't land", async () => {
    const publish = usePublishTemplate("acme", "t1").mutateAsync as ReturnType<
      typeof vi.fn
    >;
    const api = stubApi(editableTree, keepLimited(2));
    renderEditor();
    await centreHeading(api);

    fireEvent.click(screen.getByText("publish"));
    await waitFor(() => expect(saveStatus()).toBe("error"));
    expect(keepsOf(api)).toHaveLength(1);
    expect(publish).not.toHaveBeenCalled();

    fireEvent.click(screen.getByText("send test"));
    await waitFor(() => expect(keepsOf(api)).toHaveLength(2));
    await waitFor(() => expect(saveStatus()).toBe("error"));
    expect(screen.queryByText("send test modal")).toBeNull();

    // The third keep lands: Publish goes ahead once it has.
    fireEvent.click(screen.getByText("publish"));
    await waitFor(() => expect(publish).toHaveBeenCalledTimes(1));
    expect(keepsOf(api)).toHaveLength(3);
  });
  it("a text edit can't start in a new render until its document has loaded", async () => {
    const api = stubApi(editableTree);
    renderEditor();
    const frame = (await screen.findByTitle(
      "Template canvas"
    )) as HTMLIFrameElement;
    await waitFor(() => expect(frameNonce(frame)).toBeTruthy());
    act(() => {
      frame.dispatchEvent(new Event("load"));
    });
    const first = frameNonce(frame);
    await centreHeading(api);
    // The edit's render replaces the frame's document.
    await waitFor(() => expect(frameNonce(frame)).not.toBe(first));
    const inlines = () => api.of((c) => c.url.includes("/editor/inline?"));

    // A double-click in the new document before its load: refused, no read.
    fromFrame(frame, { type: "wraps-canvas:edit-request", id: "0.0#h" });
    expect(
      await screen.findByText("Wait for the preview to update")
    ).toBeTruthy();
    expect(inlines()).toHaveLength(0);

    // After its load the same request opens the edit.
    const posted = vi.spyOn(frame.contentWindow as Window, "postMessage");
    act(() => {
      frame.dispatchEvent(new Event("load"));
    });
    fromFrame(frame, { type: "wraps-canvas:edit-request", id: "0.0#h" });
    await waitFor(() =>
      expect(posted).toHaveBeenCalledWith(
        expect.objectContaining({ type: "wraps-canvas:edit", id: "0.0#h" }),
        "*"
      )
    );
    expect(inlines()).toHaveLength(1);
  });

  it("Publish during a text edit the frame never finishes: refused with Couldn't save, the island keeps the text, and Publish stops", async () => {
    const publish = usePublishTemplate("acme", "t1").mutateAsync as ReturnType<
      typeof vi.fn
    >;
    const api = stubApi(editableTree);
    renderEditor();
    const frame = (await screen.findByTitle(
      "Template canvas"
    )) as HTMLIFrameElement;
    await waitFor(() => expect(frameNonce(frame)).toBeTruthy());
    const first = frameNonce(frame);
    await centreHeading(api);
    await waitFor(() => expect(frameNonce(frame)).not.toBe(first));
    act(() => {
      frame.dispatchEvent(new Event("load"));
    });
    const posted = vi.spyOn(frame.contentWindow as Window, "postMessage");
    const commands = (type: string) =>
      posted.mock.calls.filter(([m]) => (m as { type?: string }).type === type);
    fromFrame(frame, { type: "wraps-canvas:edit-request", id: "0.0#h" });
    await waitFor(() => expect(commands("wraps-canvas:edit")).toHaveLength(1));

    // A real press: pointerdown reaches the editor before the click reaches Publish.
    const button = screen.getByText("publish");
    fireEvent.pointerDown(button);
    fireEvent.click(button);
    expect(
      await screen.findByText(NOTICES.fixText, undefined, { timeout: 4000 })
    ).toBeTruthy();
    expect(commands("wraps-canvas:refused")).toEqual([
      [
        expect.objectContaining({
          id: "0.0#h",
          reason: COULDNT_SAVE,
          retry: true,
        }),
        "*",
      ],
    ]);
    // The shell hears of the refusal a step after the notice renders.
    await waitFor(() => expect(saveStatus()).toBe("error"));
    expect(publish).not.toHaveBeenCalled();
    expect(commands("wraps-canvas:finish")).toHaveLength(1);
    expect(commands("wraps-canvas:cancel")).toHaveLength(0);
    expect(keepsOf(api)).toHaveLength(0);
  });

  describe("a text edit the engine refused stops every exit, and the island keeps the text", () => {
    const REFUSAL = () =>
      Promise.resolve(
        json(422, {
          error: "invalid_op",
          message: "op 0 (setInline): <Heading> only takes plain text",
          opIndex: 0,
        })
      );

    /** The exit's flush answered: the save status left "saving" (the click set it). */
    const settled = () =>
      waitFor(() => expect(saveStatus()).not.toBe("saving"));

    /** Opens a text edit on the heading, whose commit the engine refuses (or `ops` answers). */
    async function refusedSession(
      ops = REFUSAL,
      tree: Parameters<typeof stubApi>[0] = editableTree
    ) {
      const api = stubApi(tree, undefined, ops);
      renderEditor();
      const frame = (await screen.findByTitle(
        "Template canvas"
      )) as HTMLIFrameElement;
      await waitFor(() => expect(frameNonce(frame)).toBeTruthy());
      act(() => {
        frame.dispatchEvent(new Event("load"));
      });
      const posted = vi.spyOn(frame.contentWindow as Window, "postMessage");
      const commands = (type: string) =>
        posted.mock.calls.filter(
          ([m]) => (m as { type?: string }).type === type
        );
      fromFrame(frame, { type: "wraps-canvas:edit-request", id: "0.0#h" });
      await waitFor(() =>
        expect(commands("wraps-canvas:edit")).toHaveLength(1)
      );
      fromFrame(frame, { type: "wraps-canvas:editing", id: "0.0#h" });
      fromFrame(frame, {
        type: "wraps-canvas:commit",
        id: "0.0#h",
        seq: 1,
        runs: [{ type: "text", text: "Welcome {{x}}", marks: [] }],
      });
      await waitFor(() =>
        expect(api.of((c) => c.url.endsWith("/editor/ops"))).toHaveLength(1)
      );
      const nonce = frameNonce(frame);
      // Each exit's finish: the island answers that it holds the unchanged text.
      posted.mockImplementation((m) => {
        if ((m as { type?: string }).type === "wraps-canvas:finish") {
          queueMicrotask(() =>
            fromFrame(frame, { type: "wraps-canvas:held", id: "0.0#h" })
          );
        }
      });
      return {
        api,
        /** Escape in the island: it tells the dashboard the edit was discarded. */
        escape: () =>
          fromFrame(frame, { type: "wraps-canvas:cancelled", id: "0.0#h" }),
        /** Nothing told the island to drop the text, and the frame kept its document. */
        expectTextKept: () => {
          expect(commands("wraps-canvas:cancel")).toHaveLength(0);
          expect(commands("wraps-canvas:saved")).toHaveLength(0);
          expect(frameNonce(frame)).toBe(nonce);
          expect(api.of((c) => c.url.endsWith("/editor/ops"))).toHaveLength(1);
          expect(keepsOf(api)).toHaveLength(0);
        },
      };
    }

    it("the Code tab stays on Visual", async () => {
      const s = await refusedSession();
      fireEvent.click(screen.getByText("tab code"));
      await settled();
      expect(currentView()).toBe("visual");
      expect(screen.getByText(NOTICES.fixText)).toBeTruthy();
      s.expectTextKept();
    });

    it("Publish doesn't publish", async () => {
      const publish = usePublishTemplate("acme", "t1")
        .mutateAsync as ReturnType<typeof vi.fn>;
      const s = await refusedSession();
      fireEvent.click(screen.getByText("publish"));
      await settled();
      expect(publish).not.toHaveBeenCalled();
      expect(screen.getByText(NOTICES.fixText)).toBeTruthy();
      s.expectTextKept();
    });

    it("Duplicate doesn't duplicate", async () => {
      const duplicate = useDuplicateTemplate("acme").mutateAsync as ReturnType<
        typeof vi.fn
      >;
      const s = await refusedSession();
      fireEvent.click(screen.getByText("duplicate"));
      await settled();
      expect(duplicate).not.toHaveBeenCalled();
      expect(screen.getByText(NOTICES.fixText)).toBeTruthy();
      s.expectTextKept();
    });

    it("unless its frame went away: a 409 that leaves the template code-only shows the loss there, and Open in Code reaches Code", async () => {
      let changed = false;
      await refusedSession(
        () => {
          changed = true;
          return Promise.resolve(
            json(409, { error: "conflict", reason: "bundleHash" })
          );
        },
        () =>
          Promise.resolve(
            json(
              200,
              changed
                ? {
                    ...editableTree,
                    bundleHash: "bh-elsewhere",
                    codeOnly: true,
                    codeOnlyReasons: ["uses .map"],
                  }
                : editableTree
            )
          )
      );
      expect(await screen.findByText("uses .map")).toBeTruthy();
      expect(screen.queryByTitle("Template canvas")).toBeNull();
      expect(screen.getByText(NOTICES.editLost)).toBeTruthy();
      fireEvent.click(screen.getByRole("button", { name: "Open in Code" }));
      expect(await screen.findByLabelText("source")).toBeTruthy();
      expect(currentView()).toBe("code");
    });

    it("the Save failed an exit showed clears once Escape discards the refused text", async () => {
      const s = await refusedSession();
      fireEvent.click(screen.getByText("publish"));
      await settled();
      expect(saveStatus()).toBe("error");
      s.escape();
      await waitFor(() => expect(saveStatus()).toBe("saved"));
    });

    it("the Save failed an exit showed stays when the refused text is lost with its frame", async () => {
      await refusedSession();
      fireEvent.click(screen.getByText("publish"));
      await settled();
      expect(saveStatus()).toBe("error");
      // A new document in the frame: the island and the text in it are gone.
      act(() => {
        screen.getByTitle("Template canvas").dispatchEvent(new Event("load"));
      });
      expect(await screen.findByText(NOTICES.editLost)).toBeTruthy();
      expect(saveStatus()).toBe("error");
    });

    /**
     * A refused text edit that an exit stopped on ("Save failed"), then the
     * tab goes hidden: the draft is kept (keepalive) and the editor reloads
     * the kept template, which fails when `reloadFails`.
     */
    async function keepWhileTextHeld(reloadFails: boolean) {
      let opCalls = 0;
      const api = stubApi(editableTree, undefined, () => {
        opCalls += 1;
        return opCalls === 1
          ? Promise.resolve(
              json(200, { seq: 1, turnId: "t", bundleHash: "bh-1" })
            )
          : REFUSAL();
      });
      const reloads = () =>
        api.of((c) => c.url === "/api/acme/emails/templates/t1");
      if (reloadFails) {
        const stubbed = globalThis.fetch;
        vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
          const response = await stubbed(url, init);
          return url === "/api/acme/emails/templates/t1"
            ? json(500, { error: "db timeout" })
            : response;
        });
      }
      renderEditor();
      const frame = (await screen.findByTitle(
        "Template canvas"
      )) as HTMLIFrameElement;
      await waitFor(() => expect(frameNonce(frame)).toBeTruthy());
      const first = frameNonce(frame);
      // An op lands first, so a draft is open for the keep.
      await centreHeading(api);
      await waitFor(() => expect(frameNonce(frame)).not.toBe(first));
      act(() => {
        frame.dispatchEvent(new Event("load"));
      });
      const posted = vi.spyOn(frame.contentWindow as Window, "postMessage");
      posted.mockImplementation((m) => {
        if ((m as { type?: string }).type === "wraps-canvas:finish") {
          queueMicrotask(() =>
            fromFrame(frame, { type: "wraps-canvas:held", id: "0.0#h" })
          );
        }
      });
      fromFrame(frame, { type: "wraps-canvas:edit-request", id: "0.0#h" });
      await waitFor(() =>
        expect(
          posted.mock.calls.filter(
            ([m]) => (m as { type?: string }).type === "wraps-canvas:edit"
          )
        ).toHaveLength(1)
      );
      fromFrame(frame, { type: "wraps-canvas:editing", id: "0.0#h" });
      fromFrame(frame, {
        type: "wraps-canvas:commit",
        id: "0.0#h",
        seq: 1,
        runs: [{ type: "text", text: "Welcome {{x}}", marks: [] }],
      });
      await waitFor(() => expect(opCalls).toBe(2));
      fireEvent.click(screen.getByText("tab code"));
      await settled();
      expect(saveStatus()).toBe("error");
      expect(currentView()).toBe("visual");

      Object.defineProperty(document, "visibilityState", {
        configurable: true,
        get: () => "hidden",
      });
      try {
        act(() => {
          document.dispatchEvent(new Event("visibilitychange"));
        });
        await waitFor(() => expect(keepsOf(api)).toHaveLength(1));
        await waitFor(() => expect(reloads()).toHaveLength(1));
      } finally {
        Object.defineProperty(document, "visibilityState", {
          configurable: true,
          get: () => "visible",
        });
      }
      return { api, frame, reloads };
    }

    it("the Save failed an exit showed stays through a keep made while the island still holds the refused text", async () => {
      await keepWhileTextHeld(false);
      // The keep's reload landed (it marks the last save), and still no "saved".
      await waitFor(() =>
        expect(screen.getByLabelText("last saved").textContent).toBe("set")
      );
      expect(saveStatus()).toBe("error");
    });

    it("a kept template that couldn't be reloaded keeps Save failed after the refused text edit is discarded", async () => {
      const { frame, reloads } = await keepWhileTextHeld(true);
      // The next exit tries the reload again, so the first one was recorded as failed.
      fireEvent.click(screen.getByText("tab code"));
      await waitFor(() => expect(reloads()).toHaveLength(2));
      await waitFor(() =>
        expect(toast.error).toHaveBeenCalledWith(
          "Saved, but couldn't load the saved version",
          expect.anything()
        )
      );
      expect(currentView()).toBe("visual");
      // Escape in the island: the refused text is discarded, but the kept source still isn't loaded.
      fromFrame(frame, { type: "wraps-canvas:cancelled", id: "0.0#h" });
      await act(async () => {});
      expect(saveStatus()).toBe("error");
    });

    it("Send test doesn't open the modal", async () => {
      const s = await refusedSession();
      fireEvent.click(screen.getByText("send test"));
      await settled();
      expect(screen.queryByText("send test modal")).toBeNull();
      expect(screen.getByText(NOTICES.fixText)).toBeTruthy();
      s.expectTextKept();
    });
  });

  it("Duplicate keeps the canvas draft first, and stops when it didn't land", async () => {
    const duplicate = useDuplicateTemplate("acme").mutateAsync as ReturnType<
      typeof vi.fn
    >;
    const api = stubApi(editableTree, keepLimited(1));
    renderEditor();
    await centreHeading(api);

    fireEvent.click(screen.getByText("duplicate"));
    await waitFor(() => expect(saveStatus()).toBe("error"));
    expect(keepsOf(api)).toHaveLength(1);
    expect(duplicate).not.toHaveBeenCalled();

    fireEvent.click(screen.getByText("duplicate"));
    await waitFor(() => expect(duplicate).toHaveBeenCalledTimes(1));
    expect(keepsOf(api)).toHaveLength(2);
  });

  it("a keep whose template reload fails stays on Visual", async () => {
    const api = stubApi(editableTree);
    const inner = globalThis.fetch;
    vi.stubGlobal("fetch", (url: string, init?: RequestInit) =>
      url === "/api/acme/emails/templates/t1"
        ? Promise.resolve(json(500, { error: "boom" }))
        : inner(url, init)
    );
    renderEditor();
    await centreHeading(api);

    fireEvent.click(screen.getByText("tab code"));
    await waitFor(() => expect(saveStatus()).toBe("error"));
    expect(keepsOf(api)).toHaveLength(1);
    expect(currentView()).toBe("visual");
    expect(screen.queryByLabelText("source")).toBeNull();
  });

  it("a keep whose saved version never loads stops the switch after the editor's timeout, not never", async () => {
    const api = stubApi(editableTree);
    const inner = globalThis.fetch;
    vi.stubGlobal("fetch", (url: string, init?: RequestInit) =>
      url === "/api/acme/emails/templates/t1"
        ? new Promise<Response>(() => undefined)
        : inner(url, init)
    );
    renderEditor();
    await centreHeading(api);
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      fireEvent.click(screen.getByText("tab code"));
      await waitFor(() => expect(keepsOf(api)).toHaveLength(1));
      expect(saveStatus()).toBe("saving");
      await act(async () => {
        await vi.advanceTimersByTimeAsync(EDITOR_TIMEOUT_MS);
      });
      await waitFor(() => expect(saveStatus()).toBe("error"));
      expect(currentView()).toBe("visual");
    } finally {
      vi.useRealTimers();
    }
  });

  it("a template reload that timed out is aborted, so the next try sends a new request instead of waiting on the hung one", async () => {
    const api = stubApi(editableTree);
    const inner = globalThis.fetch;
    const reloads: Array<AbortSignal | undefined> = [];
    let hang = true;
    vi.stubGlobal("fetch", (url: string, init?: RequestInit) => {
      if (url !== "/api/acme/emails/templates/t1") {
        return inner(url, init);
      }
      const signal = init?.signal ?? undefined;
      reloads.push(signal);
      if (!hang) {
        return inner(url, init);
      }
      // Hangs until aborted, as a real request would.
      return new Promise<Response>((_, reject) => {
        signal?.addEventListener("abort", () =>
          reject(new DOMException("aborted", "AbortError"))
        );
      });
    });
    renderEditor();
    await centreHeading(api);
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      fireEvent.click(screen.getByText("tab code"));
      await waitFor(() => expect(keepsOf(api)).toHaveLength(1));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(EDITOR_TIMEOUT_MS);
      });
      await waitFor(() => expect(saveStatus()).toBe("error"));
      expect(reloads).toHaveLength(1);
      expect(reloads[0]?.aborted).toBe(true);

      hang = false;
      fireEvent.click(screen.getByText("tab code"));
      const source = (await screen.findByLabelText(
        "source"
      )) as HTMLTextAreaElement;
      expect(reloads).toHaveLength(2);
      expect(source.value).toBe("kept source");
      expect(currentView()).toBe("code");
    } finally {
      vi.useRealTimers();
    }
  });

  it("a text save whose draft_limit keep can't load the saved version ends refused with retry, not stuck saving", async () => {
    let opCalls = 0;
    const api = stubApi(editableTree, undefined, () => {
      opCalls += 1;
      return Promise.resolve(
        opCalls === 1
          ? json(200, { seq: 1, turnId: "t", bundleHash: "bh-1" })
          : json(422, { error: "draft_limit", message: "Too many drafts" })
      );
    });
    const inner = globalThis.fetch;
    vi.stubGlobal("fetch", (url: string, init?: RequestInit) =>
      url === "/api/acme/emails/templates/t1"
        ? new Promise<Response>(() => undefined)
        : inner(url, init)
    );
    renderEditor();
    const frame = (await screen.findByTitle(
      "Template canvas"
    )) as HTMLIFrameElement;
    await waitFor(() => expect(frameNonce(frame)).toBeTruthy());
    const first = frameNonce(frame);
    // An op lands first, so a draft is open when the text save hits the limit.
    await centreHeading(api);
    await waitFor(() => expect(frameNonce(frame)).not.toBe(first));
    act(() => {
      frame.dispatchEvent(new Event("load"));
    });
    const posted = vi.spyOn(frame.contentWindow as Window, "postMessage");
    const refused = () =>
      posted.mock.calls.filter(
        ([m]) => (m as { type?: string }).type === "wraps-canvas:refused"
      );
    fromFrame(frame, { type: "wraps-canvas:edit-request", id: "0.0#h" });
    await waitFor(() =>
      expect(
        posted.mock.calls.filter(
          ([m]) => (m as { type?: string }).type === "wraps-canvas:edit"
        )
      ).toHaveLength(1)
    );
    fromFrame(frame, { type: "wraps-canvas:editing", id: "0.0#h" });
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      fromFrame(frame, {
        type: "wraps-canvas:commit",
        id: "0.0#h",
        seq: 1,
        runs: [{ type: "text", text: "Welcome back", marks: [] }],
      });
      await waitFor(() => expect(keepsOf(api)).toHaveLength(1));
      expect(refused()).toHaveLength(0);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(EDITOR_TIMEOUT_MS);
      });
      await waitFor(() =>
        expect(refused()).toEqual([
          [expect.objectContaining({ id: "0.0#h", retry: true }), "*"],
        ])
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("while the kept source isn't loaded, every Code click stays on Visual; once the reload works the next click switches with it", async () => {
    const api = stubApi(editableTree);
    const inner = globalThis.fetch;
    let reloadFails = true;
    let failedReloads = 0;
    vi.stubGlobal("fetch", (url: string, init?: RequestInit) => {
      if (url === "/api/acme/emails/templates/t1" && reloadFails) {
        failedReloads += 1;
        return Promise.resolve(json(500, { error: "boom" }));
      }
      return inner(url, init);
    });
    renderEditor();
    await centreHeading(api);

    fireEvent.click(screen.getByText("tab code"));
    await waitFor(() => expect(saveStatus()).toBe("error"));
    expect(keepsOf(api)).toHaveLength(1);
    expect(currentView()).toBe("visual");

    // The keep already landed, so there is no draft left: the second click
    // must still not open Code on the source from before it.
    const reloadsBefore = failedReloads;
    fireEvent.click(screen.getByText("tab code"));
    await waitFor(() => expect(failedReloads).toBeGreaterThan(reloadsBefore));
    await waitFor(() => expect(saveStatus()).toBe("error"));
    expect(currentView()).toBe("visual");
    expect(screen.queryByLabelText("source")).toBeNull();
    // The click isn't silent: the person is told why and to try again.
    expect(toast.error).toHaveBeenCalledWith(
      "Saved, but couldn't load the saved version",
      { description: "Try again." }
    );

    reloadFails = false;
    fireEvent.click(screen.getByText("tab code"));
    const source = (await screen.findByLabelText(
      "source"
    )) as HTMLTextAreaElement;
    expect(currentView()).toBe("code");
    expect(source.value).toBe("kept source");
    expect(keepsOf(api)).toHaveLength(1);
  });

  it("a restore from version history moves the base, so a failed reload no longer blocks the Code click", async () => {
    const api = stubApi(editableTree);
    const inner = globalThis.fetch;
    let failedReloads = 0;
    vi.stubGlobal("fetch", (url: string, init?: RequestInit) => {
      if (url === "/api/acme/emails/templates/t1") {
        failedReloads += 1;
        return Promise.resolve(json(500, { error: "boom" }));
      }
      return inner(url, init);
    });
    renderEditor();
    await centreHeading(api);

    fireEvent.click(screen.getByText("tab code"));
    await waitFor(() => expect(saveStatus()).toBe("error"));
    expect(currentView()).toBe("visual");

    fireEvent.click(screen.getByText("history"));
    fireEvent.click(await screen.findByText("restore version"));
    const reloadsBefore = failedReloads;
    fireEvent.click(screen.getByText("tab code"));
    const source = (await screen.findByLabelText(
      "source"
    )) as HTMLTextAreaElement;
    expect(source.value).toBe("restored source");
    // The base is the restored source: nothing is behind it, so no reload.
    expect(failedReloads).toBe(reloadsBefore);
  });

  it("Undo is disabled while a structural change is applying", async () => {
    const api = stubApi(editableTree);
    renderEditor();
    await centreHeading(api);
    const undo = screen.getByRole("button", { name: "Undo" });
    await waitFor(() =>
      expect((undo as HTMLButtonElement).disabled).toBe(false)
    );

    const inner = globalThis.fetch;
    let releaseOps: (() => void) | undefined;
    vi.stubGlobal("fetch", (url: string, init?: RequestInit) =>
      url.endsWith("/editor/ops") && !releaseOps
        ? new Promise<Response>((resolve) => {
            releaseOps = () => resolve(inner(url, init));
          })
        : inner(url, init)
    );
    fireEvent.click(screen.getByRole("button", { name: "Delete" }));
    await waitFor(() => expect(releaseOps).toBeDefined());
    expect((undo as HTMLButtonElement).disabled).toBe(true);

    await act(async () => releaseOps?.());
    await waitFor(() =>
      expect((undo as HTMLButtonElement).disabled).toBe(false)
    );
  });
  it("a render that fails after a Delete moved blocks is retried, and frame clicks work once it lands", async () => {
    // Before the Delete the tree also has a Text block at 0.1; after it, not.
    const withText = {
      ...editableTree,
      nodes: [
        {
          id: "0#r",
          kind: "element",
          tag: "Html",
          childIds: ["0.0#h", "0.1#t"],
        },
        ...editableTree.nodes.slice(1),
        { id: "0.1#t", kind: "element", tag: "Text", childIds: [] },
      ],
    };
    const api = stubApi(editableTree);
    const inner = globalThis.fetch;
    const deleted = () =>
      api.of((c) => c.url.endsWith("/editor/ops")).length > 0;
    let renderFailed = false;
    vi.stubGlobal("fetch", (url: string, init?: RequestInit) => {
      if (url.includes("/editor/tree") && !deleted()) {
        return inner(url, init).then(() => json(200, withText));
      }
      if (url.endsWith("/editor/render") && deleted() && !renderFailed) {
        renderFailed = true;
        return inner(url, init).then(() =>
          json(500, { message: "renderer down" })
        );
      }
      return inner(url, init);
    });
    renderEditor();
    const frame = (await screen.findByTitle(
      "Template canvas"
    )) as HTMLIFrameElement;
    const clickFrame = (id: string) =>
      act(() => {
        window.dispatchEvent(
          new MessageEvent("message", {
            data: { type: "wraps-canvas:select", id, nonce: frameNonce(frame) },
            source: frame.contentWindow,
          })
        );
      });
    clickFrame("0.1#t");
    fireEvent.click(await screen.findByRole("button", { name: "Delete" }));
    expect(await screen.findByText("renderer down")).toBeTruthy();

    // Blocks moved and the frame is the old one: a click is dropped.
    clickFrame("0.0#h");
    expect(
      screen.getByText("Select a block in the canvas to edit it.")
    ).toBeTruthy();

    // The retry lands after 1 s; then the same click selects the heading.
    await waitFor(
      () => expect(screen.queryByText("renderer down")).toBeNull(),
      {
        timeout: 3000,
      }
    );
    clickFrame("0.0#h");
    expect(
      ((await screen.findByLabelText("Text")) as HTMLTextAreaElement).value
    ).toBe("Welcome");
  });
});

/** A template created with only a name: no source, so no tree. */
const emptyTemplate = {
  ...template,
  source: null,
  sourceHash: null,
  compiledHtml: null,
} as unknown as Template;

/**
 * The API for a source-less template: the tree is refused as the real route
 * refuses it, and the row is the empty one, until a save lands or `write()`
 * says a source was written elsewhere.
 */
function stubEmptyApi(
  save: () => Promise<Response> = async () =>
    json(200, { success: true, template: { sourceHash: "hash-3" } }),
  row: () => unknown = () => emptyTemplate
) {
  let written = false;
  const api = stubApi(
    async () =>
      written
        ? json(200, editableTree)
        : json(422, {
            error: "unsupported_template",
            message: "This template has no source",
          }),
    undefined,
    undefined,
    async () => {
      const response = await save();
      written = response.ok || response.status === 409;
      return response;
    },
    () => (written ? keptTemplate : row())
  );
  return {
    ...api,
    write: () => {
      written = true;
    },
  };
}

const emptyTitle = () => screen.queryByText("This template is empty");
const startButton = () =>
  screen.getByRole("button", { name: "Start with a blank email" });
const savesOf = (api: ReturnType<typeof stubApi>) =>
  api.of((c) => c.url.endsWith("/save-source"));

async function openEmptyVisual(loaded: Template = emptyTemplate) {
  renderEditor(loaded);
  await screen.findByText("AI panel");
  fireEvent.click(screen.getByText("tab visual"));
}

describe("CodeTemplateEditor: a template with no source", () => {
  it("shows an empty state in Visual in place of the tree error, and offers Code", async () => {
    stubEmptyApi();
    await openEmptyVisual();

    expect(await screen.findByText("This template is empty")).toBeTruthy();
    expect(startButton()).toBeTruthy();
    expect(
      screen.queryByText("This template can't be loaded in the visual editor")
    ).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Open in Code" }));
    expect(await screen.findByLabelText("source")).toBeTruthy();
    expect(currentView()).toBe("code");
  });

  it("Start with a blank email saves it as the first source, and the canvas loads", async () => {
    const api = stubEmptyApi();
    await openEmptyVisual();
    await screen.findByText("This template is empty");

    fireEvent.click(startButton());

    expect(await screen.findByTitle("Template canvas")).toBeTruthy();
    expect(emptyTitle()).toBeNull();
    expect(savesOf(api)).toHaveLength(1);
    expect(savesOf(api)[0]?.body).toMatchObject({
      source: BLANK_EMAIL_SOURCE,
      compiledHtml: "<p>compiled</p>",
      ifMatch: "empty",
    });
    expect(saveStatus()).toBe("saved");

    // The base moved with the save: Code starts from the blank source.
    fireEvent.click(screen.getByText("tab code"));
    const source = (await screen.findByLabelText(
      "source"
    )) as HTMLTextAreaElement;
    expect(source.value).toBe(BLANK_EMAIL_SOURCE);
  });

  it("sends one save for a double click", async () => {
    let answer: (r: Response) => void = () => undefined;
    const api = stubEmptyApi(
      () =>
        new Promise<Response>((resolve) => {
          answer = resolve;
        })
    );
    await openEmptyVisual();
    await screen.findByText("This template is empty");

    fireEvent.click(startButton());
    fireEvent.click(startButton());
    await waitFor(() => expect(savesOf(api)).toHaveLength(1));
    await act(async () =>
      answer(json(200, { success: true, template: { sourceHash: "h" } }))
    );
    await screen.findByTitle("Template canvas");
    expect(savesOf(api)).toHaveLength(1);
  });

  it("a failed save shows the error and leaves the template empty", async () => {
    stubEmptyApi(async () => json(500, { error: "Failed to save" }));
    await openEmptyVisual();
    await screen.findByText("This template is empty");

    fireEvent.click(startButton());

    await waitFor(() => expect(toast.error).toHaveBeenCalled());
    expect(saveStatus()).toBe("error");
    expect(emptyTitle()).toBeTruthy();
    expect((startButton() as HTMLButtonElement).disabled).toBe(false);
    expect(screen.queryByTitle("Template canvas")).toBeNull();
  });

  it("a 409 warns without offering Overwrite, and Load latest shows the newer template", async () => {
    stubEmptyApi(async () =>
      json(409, {
        error: "conflict",
        sourceHash: "hash-elsewhere",
        updatedAt: "2026-12-01T00:00:00.000Z",
        lastEditedFrom: "api",
      })
    );
    await openEmptyVisual();
    await screen.findByText("This template is empty");

    fireEvent.click(startButton());

    await waitFor(() => expect(toast.warning).toHaveBeenCalled());
    expect(emptyTitle()).toBeTruthy();
    const [title, options] = vi.mocked(toast.warning).mock.calls[0] as [
      string,
      {
        description: string;
        action?: unknown;
        cancel: { label: string; onClick: () => void };
      },
    ];
    expect(title).toBe("This template changed elsewhere");
    expect(options.description).toContain("the API or an agent");
    expect(options.description).not.toContain("Overwrite");
    // A blank email must not be one click from replacing what was written.
    expect(options.action).toBeUndefined();

    expect(options.cancel.label).toBe("Load latest");
    await act(async () => options.cancel.onClick());
    expect(await screen.findByTitle("Template canvas")).toBeTruthy();
    expect(emptyTitle()).toBeNull();
  });

  it("after an AI apply, Visual shows the canvas, not the empty state", async () => {
    stubEmptyApi();
    await openEmptyVisual();
    await screen.findByText("This template is empty");

    fireEvent.click(screen.getByText("tab design"));
    const apply = await screen.findByText("apply proposal");
    await act(async () => {
      fireEvent.click(apply);
    });
    fireEvent.click(screen.getByText("tab visual"));

    expect(await screen.findByTitle("Template canvas")).toBeTruthy();
    expect(emptyTitle()).toBeNull();
  });

  it("after a first Code save, Visual shows the canvas", async () => {
    const api = stubEmptyApi();
    await openEmptyVisual();
    await screen.findByText("This template is empty");

    fireEvent.click(screen.getByRole("button", { name: "Open in Code" }));
    fireEvent.change(await screen.findByLabelText("source"), {
      target: { value: "typed source" },
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /^save$/i }));
    });
    await waitFor(() => expect(savesOf(api)).toHaveLength(1));
    fireEvent.click(screen.getByText("tab visual"));

    expect(await screen.findByTitle("Template canvas")).toBeTruthy();
    expect(emptyTitle()).toBeNull();
  });

  it.each([
    {
      name: "a template with a source whose tree fails",
      loaded: template,
    },
    {
      name: "an HTML-only template, whose HTML a blank email would replace",
      loaded: {
        ...emptyTemplate,
        compiledHtml: "<p>from the API</p>",
      } as unknown as Template,
    },
    {
      name: "a tiptap template, which save-source refuses",
      loaded: {
        ...emptyTemplate,
        sourceFormat: "tiptap",
      } as unknown as Template,
    },
  ])("keeps the tree error screen for $name", async ({ loaded }) => {
    stubApi(() =>
      Promise.resolve(json(500, { message: "The renderer is down" }))
    );
    await openEmptyVisual(loaded);

    expect(
      await screen.findByText(
        "This template can't be loaded in the visual editor"
      )
    ).toBeTruthy();
    expect(screen.getByText("The renderer is down")).toBeTruthy();
    expect(emptyTitle()).toBeNull();
  });

  /** The editor over the cached detail row, as the page mounts it. */
  function renderLiveEditor(loaded: Template) {
    const queryClient = new QueryClient();
    const queryKey = ["templates", "detail", "acme", "t1"];
    queryClient.setQueryData(queryKey, loaded);
    function Page() {
      const { data } = useQuery({
        queryKey,
        queryFn: () => Promise.resolve(loaded),
        staleTime: Number.POSITIVE_INFINITY,
      });
      return data ? (
        <CodeTemplateEditor orgSlug="acme" template={data} templateId="t1" />
      ) : null;
    }
    return render(
      <QueryClientProvider client={queryClient}>
        <Page />
      </QueryClientProvider>
    );
  }

  it("HTML written since the editor opened is not replaced by the blank email", async () => {
    const api = stubEmptyApi(undefined, () => ({
      ...emptyTemplate,
      compiledHtml: "<p>written by an agent</p>",
    }));
    renderLiveEditor(emptyTemplate);
    await screen.findByText("AI panel");
    fireEvent.click(screen.getByText("tab visual"));
    await screen.findByText("This template is empty");

    fireEvent.click(startButton());

    expect(
      await screen.findByText(
        "This template can't be loaded in the visual editor"
      )
    ).toBeTruthy();
    expect(emptyTitle()).toBeNull();
    expect(savesOf(api)).toHaveLength(0);
  });

  it("opens the canvas when the loaded row has no source but the tree is readable", async () => {
    stubApi(editableTree);
    renderEditor(emptyTemplate);

    expect(await screen.findByTitle("Template canvas")).toBeTruthy();
    expect(currentView()).toBe("visual");
    expect(emptyTitle()).toBeNull();
  });

  it("shows the canvas for a source written elsewhere after the editor opened", async () => {
    const api = stubEmptyApi();
    renderEditor(emptyTemplate);
    await screen.findByText("AI panel");

    api.write();
    fireEvent.click(screen.getByText("tab visual"));

    expect(await screen.findByTitle("Template canvas")).toBeTruthy();
    expect(emptyTitle()).toBeNull();
  });

  it("shows a source written elsewhere while the empty state is up, on tab return", async () => {
    const api = stubEmptyApi();
    await openEmptyVisual();
    await screen.findByText("This template is empty");

    api.write();
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });

    expect(await screen.findByTitle("Template canvas")).toBeTruthy();
    expect(emptyTitle()).toBeNull();
  });

  it("a keep that gives a source-less row its source doesn't remount the canvas", async () => {
    const api = stubApi(editableTree);
    renderEditor(emptyTemplate);
    await centreHeading(api);
    const frame = screen.getByTitle("Template canvas");

    fireEvent.click(screen.getByText("publish"));
    await waitFor(() => expect(keepsOf(api)).toHaveLength(1));
    await waitFor(() => expect(saveStatus()).toBe("saved"));

    expect(screen.getByTitle("Template canvas")).toBe(frame);
  });

  it("stays on Visual while the blank save is in flight, so Code can't mount on the empty text", async () => {
    let answer: (r: Response) => void = () => undefined;
    stubEmptyApi(
      () =>
        new Promise<Response>((resolve) => {
          answer = resolve;
        })
    );
    await openEmptyVisual();
    await screen.findByText("This template is empty");
    fireEvent.click(startButton());

    const openInCode = screen.getByRole("button", {
      name: "Open in Code",
    }) as HTMLButtonElement;
    expect(openInCode.disabled).toBe(true);
    await act(async () => {
      fireEvent.click(screen.getByText("tab code"));
    });
    await act(async () => {
      fireEvent.click(screen.getByText("tab design"));
    });
    expect(currentView()).toBe("visual");
    expect(screen.queryByLabelText("source")).toBeNull();

    await act(async () =>
      answer(json(200, { success: true, template: { sourceHash: "h" } }))
    );
    await screen.findByTitle("Template canvas");
    // Once it has landed the tabs work again, from the saved text.
    fireEvent.click(screen.getByText("tab code"));
    const source = (await screen.findByLabelText(
      "source"
    )) as HTMLTextAreaElement;
    expect(source.value).toBe(BLANK_EMAIL_SOURCE);
  });

  it("a tab click still waiting on a tree read doesn't mount Code during the blank save", async () => {
    const refused = () => json(422, { error: "unsupported_template" });
    let holdRead = false;
    let answerRead: ((r: Response) => void) | undefined;
    const api = stubApi(
      () =>
        holdRead
          ? new Promise<Response>((resolve) => {
              answerRead = resolve;
            })
          : Promise.resolve(refused()),
      undefined,
      undefined,
      () => new Promise<Response>(() => undefined),
      () => emptyTemplate
    );
    await openEmptyVisual();
    await screen.findByText("This template is empty");

    // A tab return reads the tree again; the Code click waits behind it.
    holdRead = true;
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await waitFor(() => expect(answerRead).toBeDefined());
    fireEvent.click(screen.getByText("tab code"));
    fireEvent.click(startButton());
    await waitFor(() => expect(savesOf(api)).toHaveLength(1));
    await act(async () => answerRead?.(refused()));

    expect(currentView()).toBe("visual");
    expect(screen.queryByLabelText("source")).toBeNull();
  });
});
