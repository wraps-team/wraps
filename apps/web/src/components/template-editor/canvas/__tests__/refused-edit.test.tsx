/**
 * @vitest-environment jsdom
 */

// A commit the engine refuses never loses what the person typed: for each kind of edit the island lets through but
// `setInline` refuses, the real engine refuses it, and the island stays open on the block with the person's text and
// the engine's reason. The island, the editor hook and the engine are real; the API and the frame are stand-ins.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, renderHook } from "@testing-library/react";
import {
  apply,
  bundleHash,
  inlineBlockFor,
  type ModuleSet,
  OpError,
  parse,
  StaleOpError,
} from "@wraps/template-engine";
import { TextSelection } from "prosemirror-state";
import type { EditorView } from "prosemirror-view";
import type { ReactNode } from "react";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import type { FrameCommand } from "../canvas-frame";
import {
  createIsland,
  type IslandApi,
  type IslandMessage,
} from "../island/island";
import { useCanvasEditor } from "../use-canvas-editor";

// Records each EditorView the island makes, so a test can type into it.
const views = vi.hoisted(() => [] as unknown[]);
vi.mock("prosemirror-view", async (orig) => {
  const real = await orig<typeof import("prosemirror-view")>();
  class Recorded extends real.EditorView {
    constructor(...args: ConstructorParameters<typeof real.EditorView>) {
      super(...args);
      views.push(this);
    }
  }
  return { ...real, EditorView: Recorded };
});

beforeAll(() => {
  const rect = () => new DOMRect(0, 0, 0, 0);
  const rects = () =>
    Object.assign([], { item: () => null }) as unknown as DOMRectList;
  Range.prototype.getBoundingClientRect = rect;
  Range.prototype.getClientRects = rects;
  document.elementFromPoint = () => null;
});

const BASE = "/api/acme/emails/templates/tpl_1/editor";
const ENTRY = "templates/t.tsx";
const SITE_KIT = `export function P({ children }: { children: string }) { return <p>{children}</p>; }
export function A({ href, children }: { href: string; children: string }) { return <a href={href}>{children}</a>; }
export function PrimaryButton({ href, children }: { href: string; children: string }) { return <a href={href}>{children}</a>; }
`;

/** A template whose `A` and `PrimaryButton` come from a relative path: string-only elements, and new links are `A`s. */
const siteKit = (body: string): ModuleSet => ({
  entry: ENTRY,
  files: {
    [ENTRY]: `import { P, A, PrimaryButton } from "./_components/site-kit";
export default function T() {
  return (
    <div>
      ${body}
    </div>
  );
}
`,
    "templates/_components/site-kit.tsx": SITE_KIT,
  },
});

/** The API, backed by the real engine: the tree's node ids, the inline read, and ops through `apply`. */
function engineApi(start: ModuleSet) {
  let ms = start;
  let seq = 0;
  const ok = (body: unknown) => ({ status: 200, body });
  const answer = (path: string, body: unknown) => {
    if (path.startsWith("/tree")) {
      const ids = [...parse(ms).nodes.keys()];
      return ok({
        bundleHash: bundleHash(ms),
        entry: ENTRY,
        codeOnly: false,
        codeOnlyReasons: [],
        codeNodes: [],
        issues: [],
        rootId: ids[0] ?? null,
        nodes: ids.map((id) => ({ id, kind: "element", childIds: [] })),
      });
    }
    if (path.startsWith("/inline")) {
      const nodeId = new URLSearchParams(path.split("?")[1]).get("nodeId");
      const b = inlineBlockFor(ms, nodeId ?? "");
      // The route's shape for the read.
      return ok(
        b.ok
          ? {
              bundleHash: bundleHash(ms),
              ok: true,
              blockId: b.blockId,
              runs: b.runs,
              stringOnly: b.stringOnly,
              plainOnly: b.plain,
              stringOnlyKeys: b.stringOnlyKeys,
              newStringOnlyMarks: b.newStringOnlyMarks,
              keyNodeIds: b.keyNodeIds,
              variables: ["plan"],
            }
          : { bundleHash: bundleHash(ms), ...b }
      );
    }
    if (path === "/ops") {
      const b = body as { ops: unknown[]; bundleHash: string; turnId: string };
      try {
        ms = apply(ms, b.ops, { bundleHash: b.bundleHash }).moduleSet;
      } catch (err) {
        if (err instanceof StaleOpError) {
          return { status: 409, body: { error: "conflict" } };
        }
        if (err instanceof OpError) {
          // The route's answer for an op the engine refused.
          return {
            status: 422,
            body: {
              error: "invalid_op",
              message: err.message,
              opIndex: err.opIndex,
            },
          };
        }
        throw err;
      }
      seq += 1;
      return ok({ seq, turnId: b.turnId, bundleHash: bundleHash(ms) });
    }
    if (path === "/render") {
      return ok({ html: "<p>rendered</p>", issues: [] });
    }
    return { status: 500, body: {} };
  };
  const fetchMock = vi.fn(async (url: string, init: RequestInit = {}) => {
    const reply = answer(
      url.slice(BASE.length),
      init.body ? JSON.parse(init.body as string) : undefined
    );
    return new Response(JSON.stringify(reply.body), { status: reply.status });
  });
  return { fetchMock, ms: () => ms };
}

async function tick(ms = 0) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

async function mountEditor() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  const hook = renderHook(
    () => useCanvasEditor({ orgSlug: "acme", templateId: "tpl_1" }),
    { wrapper }
  );
  await tick();
  return hook;
}

type Hook = Awaited<ReturnType<typeof mountEditor>>;

/**
 * The frame: a block element the island mounts on for each `edit` the editor posts, and the island's messages
 * handed back to the editor as the frame would.
 */
function frame(h: Hook) {
  const posted: FrameCommand[] = [];
  const inbox: IslandMessage[] = [];
  let rendered = "";
  let island: IslandApi | null = null;
  const deliver = () =>
    act(() => {
      for (const m of inbox.splice(0)) {
        const edits = h.result.current.frameEdits;
        if (m.type === "wraps-canvas:commit") {
          edits.onCommit(m.id, m.runs, m.seq);
        } else if (m.type === "wraps-canvas:cancelled") {
          edits.onCancelled(m.id);
        } else if (m.type === "wraps-canvas:held") {
          edits.onHeld(m.id);
        } else {
          edits.onEditing(m.id);
        }
      }
    });
  const channel = {
    post: (c: FrameCommand) => {
      posted.push(c);
      if (c.type === "wraps-canvas:edit") {
        // The block as the render shows it: the template's text.
        document.body.innerHTML = `<p data-node-id="${c.id}"></p>`;
        const el = document.body.firstElementChild as HTMLElement;
        el.textContent = c.runs
          .map((run) => ("text" in run ? run.text : ""))
          .join("");
        rendered = el.outerHTML;
        const { type: _t, islandUrl: _u, ...payload } = c;
        island = createIsland();
        island.start(el, payload, (m) => inbox.push(m), null);
      } else if (c.type === "wraps-canvas:finish") {
        island?.finish();
      } else if (c.type === "wraps-canvas:cancel") {
        island?.cancel();
      } else {
        // The frame script hands the answer on with its document's nonce (the channel adds it).
        island?.answer({ ...c, nonce: "n" });
      }
    },
    focus: () => undefined,
    // Each render's document is loaded by the time a test acts on it.
    ready: () => true,
  };
  act(() => h.result.current.frameEdits.bindChannel(channel));
  return {
    edits: () => posted.filter((c) => c.type === "wraps-canvas:edit"),
    answers: () =>
      posted.filter(
        (c) =>
          c.type === "wraps-canvas:saved" || c.type === "wraps-canvas:refused"
      ),
    view: () => views.at(-1) as EditorView,
    deliver,
    /** The block as the frame's document rendered it, before the island mounted. */
    rendered: () => rendered,
  };
}

function select(view: EditorView, from: number, to = from) {
  view.dispatch(
    view.state.tr.setSelection(TextSelection.create(view.state.doc, from, to))
  );
}

function key(view: EditorView, k: string, mods: KeyboardEventInit = {}) {
  view.dom.dispatchEvent(
    new KeyboardEvent("keydown", { key: k, bubbles: true, ...mods })
  );
}

/** The toolbar's controls, in its shadow root. */
function bar() {
  const host = document.querySelector(
    "[data-wraps-island-toolbar]"
  ) as HTMLElement;
  return host.shadowRoot as ShadowRoot;
}

/** Links the selection to `href` through the toolbar's link field, as a person does. */
function linkTo(href: string) {
  const root = bar();
  const button = root.querySelector(
    'button[aria-label="Link"]'
  ) as HTMLButtonElement;
  expect(button.disabled).toBe(false);
  button.click();
  const input = root.querySelector("input") as HTMLInputElement;
  input.value = href;
  input.dispatchEvent(
    new KeyboardEvent("keydown", { key: "Enter", bubbles: true })
  );
}

/** The doc position of the first `text` (these blocks hold text only, so positions are character offsets). */
const at = (view: EditorView, text: string) => {
  const i = view.state.doc.textContent.indexOf(text);
  if (i < 0) {
    throw new Error(`no "${text}" in the block`);
  }
  return i;
};

/**
 * Opens the editor on the template's text block (the string-only one when `stringOnlyBlock`), makes the person's
 * edit in the real island, commits it with Enter, and lets the engine answer and the frame re-render.
 */
async function refusedEdit(
  ms: ModuleSet,
  edit: (view: EditorView) => void,
  stringOnlyBlock = false
) {
  const api = engineApi(ms);
  vi.stubGlobal("fetch", api.fetchMock);
  const h = await mountEditor();
  const f = frame(h);
  const block = [...parse(ms).nodes.keys()]
    .map((id) => inlineBlockFor(ms, id))
    .find((b) => b.ok && b.stringOnly === stringOnlyBlock);
  if (!block?.ok) {
    throw new Error("no text block");
  }
  await act(async () => {
    h.result.current.requestEdit(block.blockId);
  });
  await tick();
  await f.deliver();
  const view = f.view();
  edit(view);
  const typed = view.state.doc.textContent;
  const rendersBefore = renders(api);
  key(view, "Enter");
  await f.deliver();
  await tick();
  await tick();
  return {
    h,
    f,
    api,
    typed,
    block,
    rendersBefore,
    before: ms,
    after: api.ms(),
  };
}

const renders = (api: ReturnType<typeof engineApi>) =>
  api.fetchMock.mock.calls.filter(([u]) => String(u).endsWith("/render"))
    .length;

/**
 * The island stayed open on the block with the person's text and the engine's reason, editable, with the template
 * unchanged and the frame neither re-rendered nor sent a second edit.
 */
function expectKeptOpen(
  r: Awaited<ReturnType<typeof refusedEdit>>,
  reason: string
) {
  const { h, f, typed, block } = r;
  expect(r.after).toBe(r.before);
  expect(f.answers()).toEqual([
    // The answer names the island's commit: its first.
    {
      type: "wraps-canvas:refused",
      id: block.blockId,
      reason,
      retry: true,
      seq: 1,
    },
  ]);
  expect(h.result.current.textEdit).toEqual({
    phase: "refused",
    id: block.blockId,
  });
  expect(f.edits()).toHaveLength(1);
  expect(renders(r.api)).toBe(r.rendersBefore);
  expect(f.view().editable).toBe(true);
  expect(f.view().state.doc.textContent).toBe(typed);
  expect(document.body.querySelector("p")?.textContent).toBe(typed);
  expect(bar().querySelector("[role=alert]")?.textContent).toContain(reason);
}

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  document.body.innerHTML = "";
});

it("typed braces inside a string-only link: the engine reads a variable the <A> refuses, and the island stays open", async () => {
  const r = await refusedEdit(
    siteKit(`<P>Read the <A href="https://wraps.dev">guide</A> now.</P>`),
    (view) => {
      view.dispatch(
        view.state.tr.insertText("{{plan}}", at(view, "guide") + 2)
      );
    }
  );
  expect(r.typed).toBe("Read the gu{{plan}}ide now.");
  expectKeptOpen(r, "<A> only takes plain text");
  // The person takes the braces out and presses Enter: the retry lands.
  const view = r.f.view();
  const from = at(view, "{{plan}}");
  view.dispatch(view.state.tr.insertText("!", from, from + 8));
  key(view, "Enter");
  await r.f.deliver();
  await tick();
  expect(r.h.result.current.textEdit).toBeNull();
  expect(r.api.ms().files[ENTRY]).toContain(
    '<A href="https://wraps.dev">gu!ide</A>'
  );
});

it("a variable typed into a string-only block stays text, which the engine refuses, and the island stays open", async () => {
  const r = await refusedEdit(
    siteKit(
      `<PrimaryButton href="https://wraps.dev">Get started</PrimaryButton>`
    ),
    (view) => {
      view.dispatch(view.state.tr.insertText("{{plan}} ", 0));
    },
    true
  );
  expect(r.typed).toBe("{{plan}} Get started");
  expectKeptOpen(r, "<PrimaryButton> only takes plain text");
});

it("a pasted bold link where new links are <A>: the engine refuses bold inside the <A>, and the island stays open", async () => {
  const r = await refusedEdit(siteKit("<P>Read the guide now.</P>"), (view) => {
    select(view, at(view, "the"));
    view.pasteHTML(
      '<a href="https://wraps.dev/x"><b>x</b></a>',
      new Event("paste") as ClipboardEvent
    );
  });
  expect(r.typed).toBe("Read xthe guide now.");
  expectKeptOpen(r, "<A> only takes plain text");
});

it("deleting the text a bold reached past a new link leaves them the same reach: refused, and the island stays open", async () => {
  const r = await refusedEdit(
    siteKit("<P>Read the docs today.</P>"),
    (view) => {
      const docs = at(view, "docs");
      select(view, 0, docs + 4);
      key(view, "b", { ctrlKey: true });
      // The bold reaches past the new link on the left: allowed.
      select(view, docs, docs + 4);
      linkTo("https://wraps.dev/docs");
      view.dispatch(view.state.tr.delete(0, docs));
    }
  );
  expect(r.typed).toBe("docs today.");
  expectKeptOpen(r, "<A> only takes plain text");
});

it("two new links to one URL side by side merge into one the same reach as the bold: refused, and the island stays open", async () => {
  const r = await refusedEdit(
    siteKit("<P>Read the docs today.</P>"),
    (view) => {
      const docs = at(view, "docs");
      select(view, docs, docs + 4);
      key(view, "b", { ctrlKey: true });
      // Each link is inside the bold, which reaches past it on one side: allowed.
      select(view, docs, docs + 2);
      linkTo("https://wraps.dev/docs");
      select(view, docs + 2, docs + 4);
      linkTo("https://wraps.dev/docs");
    }
  );
  expect(r.typed).toBe("Read the docs today.");
  expectKeptOpen(r, "<A> only takes plain text");
});

it("Escape after a refusal puts the template's text back in the block, with no render and no new document", async () => {
  const r = await refusedEdit(
    siteKit(
      `<PrimaryButton href="https://wraps.dev">Get started</PrimaryButton>`
    ),
    (view) => {
      view.dispatch(view.state.tr.insertText("{{plan}} ", 0));
    },
    true
  );
  expectKeptOpen(r, "<PrimaryButton> only takes plain text");
  key(r.f.view(), "Escape");
  await r.f.deliver();
  await tick(1000);
  expect(r.h.result.current.textEdit).toBeNull();
  const p = document.body.querySelector("p");
  expect(p?.outerHTML).toBe(r.f.rendered());
  expect(p?.textContent).toBe("Get started");
  // The frame was never re-rendered or sent another document: the island's own copy is what came back.
  expect(renders(r.api)).toBe(r.rendersBefore);
  expect(r.f.edits()).toHaveLength(1);
  expect(r.api.ms()).toBe(r.before);
});
