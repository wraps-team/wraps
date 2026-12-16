/**
 * @vitest-environment jsdom
 */

// The canvas island: its schema and run mapping, paste cleaning, which marks a block can take, and the session's
// messages. jsdom draws no layout, so ranges get empty rects; nothing here asserts a position.
import type { InlineRun } from "@wraps/template-engine/inline-schema";
import { EditorState, TextSelection } from "prosemirror-state";
import { EditorView } from "prosemirror-view";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { ISLAND_GLOBAL } from "../island/global";
import {
  createIsland,
  type EditPayload,
  type IslandMessage,
  SAVE_DEADLINE_MS,
} from "../island/island";
import { cleanPastedHTML } from "../island/paste";
import { docToRuns, makeSchema, runsToDoc } from "../island/schema";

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

// Google Docs clipboard shape (the spike's fixture)
const GDOCS = `<meta charset="utf-8"><b style="font-weight:normal;" id="docs-internal-guid-1a2b3c4d"><p dir="ltr" style="line-height:1.38;margin-top:0pt;margin-bottom:0pt;"><span style="font-size:11pt;font-family:Arial,sans-serif;color:#000000;font-weight:400;">Pasted from Docs: </span><span style="font-size:11pt;font-family:Arial,sans-serif;color:#000000;font-weight:700;">bold words</span><span style="font-size:11pt;font-weight:400;">, </span><span style="font-size:11pt;font-weight:400;font-style:italic;">italic</span><span style="font-size:11pt;color:#cc0000;background-color:#ffff00;font-weight:400;"> and red highlighted text, and a </span><a href="https://docs.example.com/guide" style="text-decoration:none;"><span style="font-size:11pt;color:#1155cc;font-weight:400;text-decoration:underline;">link</span></a><span style="font-size:11pt;font-weight:400;">.</span></p><p dir="ltr" style="line-height:1.38;margin-top:0pt;margin-bottom:0pt;"><span style="font-size:11pt;font-weight:400;text-decoration:underline;">Second paragraph</span><span style="font-size:11pt;font-weight:400;"> with an image </span><span style="font-size:11pt;"><img src="https://lh7-us.googleusercontent.com/x.png" width="20" height="20"></span></p></b>`;

const show = (runs: InlineRun[]) =>
  runs
    .map(
      (r) =>
        (r.type === "text" ? r.text : `[${r.type}]`) +
        (r.marks.length
          ? `{${r.marks.map((m) => m.type + (m.href ? `=${m.href}` : "")).join(",")}}`
          : "")
    )
    .join("");

/** ProseMirror's own paste path (parse in context, fit the slice into the inline-only doc). */
function paste(html: string): InlineRun[] {
  const schema = makeSchema();
  const view = new EditorView(document.createElement("div"), {
    state: EditorState.create({ doc: runsToDoc(schema, []) }),
    transformPastedHTML: (h) => cleanPastedHTML(h),
  });
  // jsdom has no ClipboardEvent; pasteHTML only needs an event to hand to paste handlers
  view.pasteHTML(html, new Event("paste") as ClipboardEvent);
  const runs = docToRuns(view.state.doc);
  view.destroy();
  return runs;
}

describe("island schema", () => {
  it("runs -> doc -> runs keeps marks, keys, links and atoms", () => {
    const runs: InlineRun[] = [
      { type: "text", text: "Hi ", marks: [] },
      { type: "var", src: "{{firstName}}", marks: [] },
      { type: "text", text: ", read ", marks: [] },
      {
        type: "text",
        text: "docs",
        marks: [
          { type: "link", key: "e10", href: "https://x.dev" },
          { type: "bold", key: "e20" },
        ],
      },
      { type: "br", marks: [] },
      { type: "hb", src: "{{#if a}}A{{else}}B{{/if}}", marks: [] },
      { type: "ref", src: "props.name", marks: [{ type: "span", key: "e30" }] },
      { type: "code", src: "fmt(x)", marks: [{ type: "code", key: "e40" }] },
      {
        type: "text",
        text: "expr",
        marks: [{ type: "link", key: "e50", hrefExpr: "props.url" }],
      },
    ];
    expect(docToRuns(runsToDoc(makeSchema(), runs))).toEqual(runs);
  });
});

describe("paste", () => {
  it("Google Docs HTML: keeps bold, italic, underline and the link, drops colours, the image and the wrapper, and turns the paragraph break into a line break", () => {
    expect(show(paste(GDOCS))).toBe(
      "Pasted from Docs: bold words{bold}, italic{italic} and red highlighted text, and a link{link=https://docs.example.com/guide}.[br]Second paragraph{underline} with an image"
    );
  });

  it("two pasted paragraphs become one block with a <br> between them", () => {
    expect(show(paste("<p>One</p><p>Two</p>"))).toBe("One[br]Two");
  });

  it("a link that isn't http, https or mailto loses its link mark", () => {
    expect(
      show(
        paste(
          '<a href="javascript:alert(1)">bad</a> <a href="data:text/html,x">data</a> <a href="mailto:a@b.co">mail</a>'
        )
      )
    ).toBe("bad data mail{link=mailto:a@b.co}");
  });
});

const BLOCK = `<p data-node-id="0.1#aaaaaa">Read the <a data-node-id="0.1.1#bbbbbb" href="https://wraps.dev" style="color:red">guide</a> now.</p>`;

function payload(over: Partial<EditPayload> = {}): EditPayload {
  return {
    id: "0.1#aaaaaa",
    runs: [
      { type: "text", text: "Read the ", marks: [] },
      {
        type: "text",
        text: "guide",
        marks: [{ type: "link", key: "e9", href: "https://wraps.dev" }],
      },
      { type: "text", text: " now.", marks: [] },
    ],
    variables: ["firstName", "plan"],
    stringOnly: false,
    plainOnly: false,
    stringOnlyKeys: [],
    keyNodeIds: { e9: "0.1.1#bbbbbb" },
    ...over,
  };
}

function mount(over: Partial<EditPayload> = {}) {
  document.body.innerHTML = BLOCK;
  const el = document.querySelector("p") as HTMLElement;
  const island = createIsland();
  const sent: IslandMessage[] = [];
  island.start(el, payload(over), (m) => sent.push(m), null);
  const view = views.at(-1) as EditorView;
  return { el, island, sent, view };
}

function toolbarHost() {
  return document.querySelector("[data-wraps-island-toolbar]") as HTMLElement;
}

/** The toolbar's controls, in its shadow root (out of reach of the template's CSS). */
function bar() {
  const root = toolbarHost().shadowRoot as ShadowRoot;
  const button = (label: string) =>
    root.querySelector(`button[aria-label="${label}"]`) as HTMLButtonElement;
  return { root, button };
}

function select(view: EditorView, from: number, to: number) {
  view.dispatch(
    view.state.tr.setSelection(TextSelection.create(view.state.doc, from, to))
  );
}

function key(view: EditorView, k: string, mods: KeyboardEventInit = {}) {
  view.dom.dispatchEvent(
    new KeyboardEvent("keydown", { key: k, bubbles: true, ...mods })
  );
}

afterEach(() => {
  document.body.innerHTML = "";
  vi.restoreAllMocks();
});

describe("an edit session", () => {
  it("mounts on the block, says so, and draws a kept mark with the template's own tag and style", () => {
    const { el, sent, island } = mount();
    expect(sent).toEqual([{ type: "wraps-canvas:editing", id: "0.1#aaaaaa" }]);
    expect(el.getAttribute("contenteditable")).toBe("true");
    const link = el.querySelector("a[data-k=e9]") as HTMLElement;
    expect(link.style.color).toBe("red");
    expect(island.active()).toBe(true);
    expect(island.owns(link)).toBe(true);
    expect(island.owns(toolbarHost())).toBe(true);
    expect(island.owns(document.body)).toBe(false);
  });

  it("Enter commits the changed runs once, read-only while saving; saved tears down, keeping the edited text until the next render", () => {
    const { el, sent, view, island } = mount();
    view.dispatch(view.state.tr.insertText("Please ", 0));
    key(view, "Enter");
    expect(sent.slice(1)).toEqual([
      {
        type: "wraps-canvas:commit",
        id: "0.1#aaaaaa",
        runs: [
          { type: "text", text: "Please Read the ", marks: [] },
          payload().runs[1],
          { type: "text", text: " now.", marks: [] },
        ],
        seq: 1,
      },
    ]);
    // Saving: still mounted, read-only, and Enter, Escape, a finish or a blur sends nothing more.
    expect(island.active()).toBe(true);
    expect(view.editable).toBe(false);
    expect(bar().root.querySelector("[role=status]")?.textContent).toBe(
      "Saving..."
    );
    key(view, "Enter");
    key(view, "Escape");
    island.finish();
    expect(sent).toHaveLength(2);
    island.answer({
      type: "wraps-canvas:saved",
      id: "0.1#aaaaaa",
      nonce: "n",
      seq: 1,
    });
    expect(island.active()).toBe(false);
    expect(el.textContent).toBe("Please Read the guide now.");
    expect(el.hasAttribute("contenteditable")).toBe(false);
    expect(toolbarHost()).toBeNull();
  });

  it("finish with nothing changed cancels, and Escape cancels restoring the block as it was", () => {
    const a = mount();
    a.island.finish();
    expect(a.sent.slice(1)).toEqual([
      { type: "wraps-canvas:cancelled", id: "0.1#aaaaaa" },
    ]);
    const b = mount();
    b.view.dispatch(b.view.state.tr.insertText("zzz", 0));
    key(b.view, "Escape");
    expect(b.sent.slice(1)).toEqual([
      { type: "wraps-canvas:cancelled", id: "0.1#aaaaaa" },
    ]);
    expect(document.body.innerHTML).toBe(BLOCK);
  });

  it("Shift+Enter inserts a line break, and Mod-B bolds the selection", () => {
    const { view, island, sent } = mount();
    // "Read" is 0-4; a doc of inline content starts at 0.
    select(view, 0, 4);
    key(view, "b", { ctrlKey: true });
    select(view, 8, 8);
    key(view, "Enter", { shiftKey: true });
    island.finish();
    const commit = sent.at(-1) as Extract<
      IslandMessage,
      { type: "wraps-canvas:commit" }
    >;
    expect(show(commit.runs)).toBe(
      "Read{bold} the[br] guide{link=https://wraps.dev} now."
    );
  });

  it("a block that is plain, or string-only, takes no marks and no line break", () => {
    for (const over of [{ plainOnly: true }, { stringOnly: true }]) {
      const { view, island, sent } = mount(over);
      select(view, 0, 4);
      key(view, "b", { ctrlKey: true });
      key(view, "Enter", { shiftKey: true });
      island.finish();
      expect(sent.at(-1)?.type, JSON.stringify(over)).toBe(
        "wraps-canvas:cancelled"
      );
    }
  });

  it("marks are off while the selection touches a string-only mark, and on elsewhere", () => {
    const over = { stringOnlyKeys: ["e9"] };
    const inside = mount(over);
    // "guide" is 9-14
    select(inside.view, 10, 12);
    key(inside.view, "b", { ctrlKey: true });
    key(inside.view, "i", { ctrlKey: true });
    inside.island.finish();
    expect(inside.sent.at(-1)?.type).toBe("wraps-canvas:cancelled");

    const outside = mount(over);
    select(outside.view, 0, 4);
    key(outside.view, "i", { ctrlKey: true });
    outside.island.finish();
    expect(outside.sent.at(-1)?.type).toBe("wraps-canvas:commit");
  });

  it("a paste into a string-only mark comes in flat, inside the mark; elsewhere it keeps its marks", () => {
    const over = { stringOnlyKeys: ["e9"] };
    const commitOf = (sent: IslandMessage[]) => {
      const last = sent.at(-1);
      return last?.type === "wraps-canvas:commit"
        ? show(last.runs)
        : last?.type;
    };
    const inside = mount(over);
    // Between "gu" and "ide".
    select(inside.view, 11, 11);
    inside.view.pasteHTML(
      "<p><b>X</b></p><p>Y</p>",
      new Event("paste") as ClipboardEvent
    );
    inside.view.pasteText("1\n2", new Event("paste") as ClipboardEvent);
    inside.island.finish();
    expect(commitOf(inside.sent)).toBe(
      "Read the guX Y1 2ide{link=https://wraps.dev} now."
    );

    const outside = mount(over);
    select(outside.view, 0, 0);
    outside.view.pasteHTML("<b>X</b>", new Event("paste") as ClipboardEvent);
    outside.island.finish();
    expect(commitOf(outside.sent)).toBe(
      "X{bold}Read the guide{link=https://wraps.dev} now."
    );
  });

  it("the toolbar's mark buttons are disabled while the selection touches a string-only mark", () => {
    const { view } = mount({ stringOnlyKeys: ["e9"] });
    select(view, 10, 12);
    for (const label of [
      "Bold",
      "Italic",
      "Underline",
      "Strikethrough",
      "Link",
    ]) {
      expect(bar().button(label).disabled, label).toBe(true);
    }
    select(view, 0, 4);
    expect(bar().button("Bold").disabled).toBe(false);
    expect(bar().button("Bold").getAttribute("aria-pressed")).toBe("false");
    bar().button("Bold").click();
    expect(bar().button("Bold").getAttribute("aria-pressed")).toBe("true");
  });

  it("where a new link is a string-only <A>: no mark goes inside one, and one goes only around text whose other marks reach past it", () => {
    const over = { newStringOnlyMarks: ["link"] };
    const linkTo = (href: string) => {
      bar().button("Link").click();
      const input = bar().root.querySelector("input") as HTMLInputElement;
      input.value = href;
      input.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", bubbles: true })
      );
    };
    // A new link on "Read", then bold on the same text: refused, and a paste into it comes in flat.
    const a = mount(over);
    select(a.view, 0, 4);
    linkTo("https://wraps.dev/new");
    select(a.view, 0, 4);
    expect(bar().button("Bold").disabled).toBe(true);
    key(a.view, "b", { ctrlKey: true });
    select(a.view, 2, 2);
    a.view.pasteHTML("<b>X</b>", new Event("paste") as ClipboardEvent);
    a.island.finish();
    const ca = a.sent.at(-1) as Extract<
      IslandMessage,
      { type: "wraps-canvas:commit" }
    >;
    expect(show(ca.runs)).toBe(
      "ReXad{link=https://wraps.dev/new} the guide{link=https://wraps.dev} now."
    );

    // Bold on "Read", then a link over the same text or over more than it: the Link button is off.
    const b = mount(over);
    select(b.view, 0, 4);
    key(b.view, "b", { ctrlKey: true });
    select(b.view, 0, 4);
    expect(bar().button("Link").disabled).toBe(true);
    select(b.view, 0, 8);
    expect(bar().button("Link").disabled).toBe(true);
    // Inside a longer bold the new link nests in it: allowed.
    select(b.view, 1, 3);
    expect(bar().button("Link").disabled).toBe(false);

    // Without the rule (a template whose new links are <Link>), bold inside a new link is fine.
    const c = mount();
    select(c.view, 0, 4);
    linkTo("https://wraps.dev/new");
    select(c.view, 0, 4);
    expect(bar().button("Bold").disabled).toBe(false);
  });

  it("the link field refuses a javascript: URL and links the selection to an https one", () => {
    const { view, island, sent } = mount();
    select(view, 0, 4);
    bar().button("Link").click();
    const input = bar().root.querySelector("input") as HTMLInputElement;
    const enter = () =>
      input.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", bubbles: true })
      );
    input.value = "javascript:alert(1)";
    enter();
    expect(input.getAttribute("aria-invalid")).toBe("true");
    expect(island.active()).toBe(true);
    input.value = "https://wraps.dev/docs";
    enter();
    island.finish();
    const commit = sent.at(-1) as Extract<
      IslandMessage,
      { type: "wraps-canvas:commit" }
    >;
    expect(show(commit.runs)).toBe(
      "Read{link=https://wraps.dev/docs} the guide{link=https://wraps.dev} now."
    );
  });

  it("the variable menu lists the row's variables and inserts one as {{name}}", () => {
    const { view, island, sent } = mount();
    select(view, 0, 0);
    bar().button("Insert a variable").click();
    const items = [...bar().root.querySelectorAll("li[role=option]")];
    expect(items.map((li) => li.textContent)).toEqual([
      "{{firstName}}",
      "{{plan}}",
    ]);
    items[0]?.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    island.finish();
    const commit = sent.at(-1) as Extract<
      IslandMessage,
      { type: "wraps-canvas:commit" }
    >;
    expect(commit.runs[0]).toEqual({
      type: "var",
      src: "{{firstName}}",
      marks: [],
    });
  });

  it("a typed {{name}} becomes a variable chip written as {{name}}", () => {
    const { view, island, sent } = mount();
    view.dispatch(view.state.tr.insertText("{{ plan }} ", 0));
    island.finish();
    const commit = sent.at(-1) as Extract<
      IslandMessage,
      { type: "wraps-canvas:commit" }
    >;
    expect(commit.runs[0]).toEqual({
      type: "var",
      src: "{{plan}}",
      marks: [],
    });
  });

  it("no variable chip goes in a string-only element, kept or new mark or the block: the { } button is off and a typed {{name}} stays text", () => {
    // The kept site-kit link on "guide" (9-14).
    const kept = mount({ stringOnlyKeys: ["e9"] });
    select(kept.view, 11, 11);
    expect(bar().button("Insert a variable").disabled).toBe(true);
    kept.view.dispatch(kept.view.state.tr.insertText("{{plan}}", 11));
    select(kept.view, 2, 2);
    expect(bar().button("Insert a variable").disabled).toBe(false);
    kept.island.finish();
    const ck = kept.sent.at(-1) as Extract<
      IslandMessage,
      { type: "wraps-canvas:commit" }
    >;
    // No chip, but the braces are still text setInline reads as a variable, which the <A> refuses: that commit
    // keeps the island open with the person's text (refused-edit.test.tsx), so these runs are not the saved result.
    expect(ck.runs.some((r) => r.type === "var")).toBe(false);
    expect(show(ck.runs)).toContain("{{plan}}");

    // A string-only block (a button): no chip anywhere in it.
    const button = mount({ stringOnly: true });
    select(button.view, 2, 2);
    expect(bar().button("Insert a variable").disabled).toBe(true);
    button.view.dispatch(button.view.state.tr.insertText("{{plan}} ", 0));
    expect(button.view.state.doc.textContent).toBe(
      "{{plan}} Read the guide now."
    );
    button.island.finish();
    const cb = button.sent.at(-1) as Extract<
      IslandMessage,
      { type: "wraps-canvas:commit" }
    >;
    expect(cb.runs.some((r) => r.type === "var")).toBe(false);

    // A new link where new links are <A>.
    const fresh = mount({ newStringOnlyMarks: ["link"] });
    select(fresh.view, 0, 4);
    bar().button("Link").click();
    const input = bar().root.querySelector("input") as HTMLInputElement;
    input.value = "https://wraps.dev/new";
    input.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", bubbles: true })
    );
    select(fresh.view, 2, 2);
    expect(bar().button("Insert a variable").disabled).toBe(true);
    fresh.view.dispatch(fresh.view.state.tr.insertText("{{plan}}", 2));
    fresh.island.finish();
    const cf = fresh.sent.at(-1) as Extract<
      IslandMessage,
      { type: "wraps-canvas:commit" }
    >;
    expect(cf.runs.some((r) => r.type === "var")).toBe(false);
  });
});

describe("a refused commit", () => {
  const REASON = "<A> only takes plain text";
  const ID = "0.1#aaaaaa";
  /** The dashboard's refusal of commit `seq` (the first, by default). */
  const refused = (retry = true, seq = 1) => ({
    type: "wraps-canvas:refused",
    id: ID,
    reason: REASON,
    retry,
    nonce: "n",
    seq,
  });
  const commitsOf = (sent: IslandMessage[]) =>
    sent.filter(
      (m): m is Extract<IslandMessage, { type: "wraps-canvas:commit" }> =>
        m.type === "wraps-canvas:commit"
    );
  /** The seq of the last commit sent. */
  const lastSeq = (sent: IslandMessage[]) => commitsOf(sent).at(-1)?.seq;

  /** Mounts, types, presses Enter, and has the dashboard refuse it. */
  function refusedMount(retry = true) {
    const m = mount();
    m.view.dispatch(m.view.state.tr.insertText("Please ", 0));
    key(m.view, "Enter");
    m.island.answer(refused(retry));
    return { ...m, typed: m.view.state.doc.textContent };
  }

  /** Whether the frame's document has focus (jsdom answers from its active element, a browser from the window). */
  const frameFocused = (focused: boolean) =>
    vi.spyOn(Document.prototype, "hasFocus").mockReturnValue(focused);

  it("stays mounted and editable with the person's text and the reason, with the caret back after an Enter", () => {
    frameFocused(true);
    const m = mount();
    m.view.dispatch(m.view.state.tr.insertText("Please ", 0));
    expect(m.view.hasFocus()).toBe(true);
    key(m.view, "Enter");
    expect(m.view.editable).toBe(false);
    m.view.dom.blur(); // what going read-only does in a browser: the caret falls to the frame's body
    m.island.answer(refused());
    expect(m.island.active()).toBe(true);
    expect(m.view.editable).toBe(true);
    expect(m.view.state.doc.textContent).toBe("Please Read the guide now.");
    expect(bar().root.querySelector("[role=alert]")?.textContent).toBe(
      `Not saved: ${REASON}. Press Enter to try again, or Esc to discard.`
    );
    expect(m.view.hasFocus()).toBe(true);
    // The caret is in the block again, so the note's Enter acts: the same runs go once more.
    key(m.view, "Enter");
    const commits = commitsOf(m.sent);
    expect(commits).toHaveLength(2);
    expect(commits[1]?.runs).toEqual(commits[0]?.runs);
    expect(commits[1]?.seq).not.toBe(commits[0]?.seq);
  });

  it("doesn't take focus back when the commit came from a blur, or the person has gone to the dashboard", () => {
    frameFocused(true);
    const blurred = mount();
    blurred.view.dispatch(blurred.view.state.tr.insertText("Please ", 0));
    blurred.view.dom.blur();
    blurred.island.finish();
    blurred.island.answer(refused());
    expect(blurred.view.hasFocus()).toBe(false);

    frameFocused(false);
    const away = mount();
    away.view.dispatch(away.view.state.tr.insertText("Please ", 0));
    key(away.view, "Enter");
    away.view.dom.blur();
    away.island.answer(refused());
    expect(away.view.hasFocus()).toBe(false);
  });

  it("a press in the block while focus is in the dashboard brings focus back into the frame", () => {
    frameFocused(true);
    const m = mount();
    m.view.dispatch(m.view.state.tr.insertText("Please ", 0));
    key(m.view, "Enter");
    m.island.answer(refused());
    // The person goes to the dashboard. Firefox leaves the block the frame's active element.
    frameFocused(false);
    const focus = vi.spyOn(m.view, "focus");
    // ProseMirror's own press handling places the caret through Selection.modify, which jsdom lacks.
    vi.spyOn(m.view, "posAtCoords").mockReturnValue(null);
    m.view.dom.dispatchEvent(
      new MouseEvent("mousedown", { bubbles: true, button: 0 })
    );
    expect(focus).toHaveBeenCalled();

    // With focus already in the frame, a press leaves focus to ProseMirror.
    frameFocused(true);
    focus.mockClear();
    m.view.dom.dispatchEvent(
      new MouseEvent("mousedown", { bubbles: true, button: 0 })
    );
    expect(focus).not.toHaveBeenCalled();
  });

  it("only Enter sends the same runs again; a finish answers held, and sends runs changed since", () => {
    const { island, sent, view } = refusedMount();
    const commits = () => commitsOf(sent);
    island.finish();
    expect(sent.at(-1)).toEqual({ type: "wraps-canvas:held", id: ID });
    expect(commits()).toHaveLength(1);
    key(view, "Enter");
    expect(commits()).toHaveLength(2);
    expect(commits()[1]?.runs).toEqual(commits()[0]?.runs);
    island.answer(refused(true, lastSeq(sent)));
    view.dispatch(view.state.tr.insertText("Now ", 0));
    island.finish();
    expect(commits()).toHaveLength(3);
    expect(view.editable).toBe(false);
  });

  it("without retry (the block is gone) nothing is sent, Enter included, and the note says to copy the text", () => {
    const { island, sent, view } = refusedMount(false);
    expect(bar().root.querySelector("[role=alert]")?.textContent).toBe(
      `Not saved: ${REASON}. Copy your text if you need it, then press Esc.`
    );
    const before = sent.length;
    key(view, "Enter");
    view.dispatch(view.state.tr.insertText("More ", 0));
    key(view, "Enter");
    island.finish();
    expect(sent.slice(before)).toEqual([{ type: "wraps-canvas:held", id: ID }]);
    expect(island.active()).toBe(true);
  });

  it("Escape discards it, putting back what the block showed", () => {
    const { view, sent } = refusedMount();
    key(view, "Escape");
    expect(sent.at(-1)).toEqual({ type: "wraps-canvas:cancelled", id: ID });
    expect(document.body.innerHTML).toBe(BLOCK);
  });

  it("a first open shows no note", () => {
    mount();
    expect(bar().root.querySelector("[role=alert]")).toBeNull();
  });

  it.each([
    ["an extra key", { ...refused(), extra: 1 }],
    [
      "a missing key",
      {
        type: "wraps-canvas:refused",
        id: ID,
        reason: REASON,
        nonce: "n",
        seq: 1,
      },
    ],
    ["retry as a string", { ...refused(), retry: "true" }],
    ["reason as a number", { ...refused(), reason: 1 }],
    [
      "no nonce",
      {
        type: "wraps-canvas:refused",
        id: ID,
        reason: REASON,
        retry: true,
        seq: 1,
      },
    ],
    ["another block's id", { ...refused(), id: "0.2#cccccc" }],
    ["seq as a string", { ...refused(), seq: "1" }],
    ["another commit's seq", refused(true, 2)],
    // The finish timeout's refusal names no commit: it can't answer one that is saving.
    [
      "no seq",
      {
        type: "wraps-canvas:refused",
        id: ID,
        reason: REASON,
        retry: true,
        nonce: "n",
      },
    ],
    [
      "saved with an extra key",
      {
        type: "wraps-canvas:saved",
        id: ID,
        nonce: "n",
        seq: 1,
        reason: REASON,
      },
    ],
    [
      "saved for another block",
      { type: "wraps-canvas:saved", id: "0.2#cccccc", nonce: "n", seq: 1 },
    ],
    [
      "saved for another commit",
      { type: "wraps-canvas:saved", id: ID, nonce: "n", seq: 2 },
    ],
    ["saved with no seq", { type: "wraps-canvas:saved", id: ID, nonce: "n" }],
    ["an unknown type", { type: "wraps-canvas:other", id: ID, nonce: "n" }],
  ])("drops an answer with %s: the island stays saving", (_name, answer) => {
    const m = mount();
    m.view.dispatch(m.view.state.tr.insertText("Please ", 0));
    key(m.view, "Enter");
    m.island.answer(answer);
    expect(m.island.active()).toBe(true);
    expect(m.view.editable).toBe(false);
    expect(bar().root.querySelector("[role=status]")?.textContent).toBe(
      "Saving..."
    );
  });
});

describe("answers name the commit they answer", () => {
  const ID = "0.1#aaaaaa";
  const timedOut = {
    type: "wraps-canvas:refused",
    id: ID,
    reason: "Couldn't save",
    retry: true,
    nonce: "n",
  };

  it("a refusal for no commit (the dashboard's finish timed out) arriving after a late commit leaves it saving, and that commit's saved tears down", () => {
    const m = mount();
    m.view.dispatch(m.view.state.tr.insertText("Please ", 0));
    // The frame was slow: the island takes the dashboard's finish only now, and commits.
    m.island.finish();
    const commit = m.sent.at(-1) as Extract<
      IslandMessage,
      { type: "wraps-canvas:commit" }
    >;
    expect(commit.type).toBe("wraps-canvas:commit");
    // The dashboard's timeout refusal, posted before that commit reached it.
    m.island.answer(timedOut);
    expect(m.view.editable).toBe(false);
    expect(bar().root.querySelector("[role=status]")?.textContent).toBe(
      "Saving..."
    );
    // The dashboard saved the late commit and says so for its seq.
    m.island.answer({
      type: "wraps-canvas:saved",
      id: ID,
      nonce: "n",
      seq: commit.seq,
    });
    expect(m.island.active()).toBe(false);
  });

  it("a refusal for no commit while editing is taken: the island shows it, still editable", () => {
    const m = mount();
    m.view.dispatch(m.view.state.tr.insertText("Please ", 0));
    m.island.answer(timedOut);
    expect(m.view.editable).toBe(true);
    expect(bar().root.querySelector("[role=alert]")?.textContent).toBe(
      "Not saved: Couldn't save. Press Enter to try again, or Esc to discard."
    );
  });
});

describe("a commit the dashboard doesn't answer", () => {
  const ID = "0.1#aaaaaa";
  const NOTE =
    "Not saved: Couldn't save. Press Enter to try again, or Esc to discard.";
  type Commit = Extract<IslandMessage, { type: "wraps-canvas:commit" }>;
  const commitsOf = (sent: IslandMessage[]) =>
    sent.filter((m): m is Commit => m.type === "wraps-canvas:commit");
  const note = () => bar().root.querySelector("[role=alert]")?.textContent;

  /** Mounts, types, presses Enter, and lets the save run out of time with no answer. */
  function timedOut() {
    vi.useFakeTimers();
    const m = mount();
    m.view.dispatch(m.view.state.tr.insertText("Please ", 0));
    key(m.view, "Enter");
    expect(m.view.editable).toBe(false);
    vi.advanceTimersByTime(SAVE_DEADLINE_MS);
    return { ...m, first: commitsOf(m.sent)[0] as Commit };
  }

  afterEach(() => {
    vi.useRealTimers();
  });

  it("is saving until the deadline, then editable with the person's text and Couldn't save, and Enter sends it again", () => {
    vi.useFakeTimers();
    const m = mount();
    m.view.dispatch(m.view.state.tr.insertText("Please ", 0));
    key(m.view, "Enter");
    vi.advanceTimersByTime(SAVE_DEADLINE_MS - 1);
    expect(m.view.editable).toBe(false);
    vi.advanceTimersByTime(1);
    expect(m.island.active()).toBe(true);
    expect(m.view.editable).toBe(true);
    expect(m.view.state.doc.textContent).toBe("Please Read the guide now.");
    expect(note()).toBe(NOTE);
    key(m.view, "Enter");
    const commits = commitsOf(m.sent);
    expect(commits).toHaveLength(2);
    expect(commits[1]?.runs).toEqual(commits[0]?.runs);
    expect(commits[1]?.seq).not.toBe(commits[0]?.seq);
  });

  it("a commit answered in time doesn't run out of time later", () => {
    vi.useFakeTimers();
    const m = mount();
    m.view.dispatch(m.view.state.tr.insertText("Please ", 0));
    key(m.view, "Enter");
    const seq = commitsOf(m.sent)[0]?.seq;
    m.island.answer({
      type: "wraps-canvas:refused",
      id: ID,
      nonce: "n",
      reason: "Too many changes at once",
      retry: true,
      seq,
    });
    vi.advanceTimersByTime(SAVE_DEADLINE_MS);
    expect(note()).toBe(
      "Not saved: Too many changes at once. Press Enter to try again, or Esc to discard."
    );
  });

  it("the dashboard's saved for that commit, arriving after the deadline, closes the island", () => {
    const { island, first } = timedOut();
    island.answer({
      type: "wraps-canvas:saved",
      id: ID,
      nonce: "n",
      seq: first.seq,
    });
    expect(island.active()).toBe(false);
  });

  it("a late saved for that commit after the text changed doesn't pass the new text off as saved", () => {
    const { island, view, first } = timedOut();
    view.dispatch(view.state.tr.insertText("Now ", 0));
    island.answer({
      type: "wraps-canvas:saved",
      id: ID,
      nonce: "n",
      seq: first.seq,
    });
    expect(island.active()).toBe(true);
    expect(view.state.doc.textContent).toBe("Now Please Read the guide now.");
    expect(note()).toBe(
      "Not saved: Couldn't save. Copy your text if you need it, then press Esc."
    );
  });

  it("Enter after the deadline while the dashboard was still saving that commit: its answer to that commit is taken", () => {
    const refusedLate = timedOut();
    key(refusedLate.view, "Enter");
    expect(refusedLate.view.editable).toBe(false);
    // The dashboard dropped the second commit (it was saving the first), and refuses the first.
    refusedLate.island.answer({
      type: "wraps-canvas:refused",
      id: ID,
      nonce: "n",
      reason: "Too many changes at once",
      retry: true,
      seq: refusedLate.first.seq,
    });
    expect(refusedLate.view.editable).toBe(true);
    expect(note()).toBe(
      "Not saved: Too many changes at once. Press Enter to try again, or Esc to discard."
    );

    const savedLate = timedOut();
    key(savedLate.view, "Enter");
    savedLate.island.answer({
      type: "wraps-canvas:saved",
      id: ID,
      nonce: "n",
      seq: savedLate.first.seq,
    });
    expect(savedLate.island.active()).toBe(false);
  });
});

describe("the island's hand-off", () => {
  it("is an own, non-writable property of window, which an element id can neither fake nor block", async () => {
    document.body.innerHTML = `<p id="${ISLAND_GLOBAL}">x</p>`;
    expect(Object.getOwnPropertyDescriptor(window, ISLAND_GLOBAL)).toBe(
      undefined
    );
    vi.resetModules();
    await import("../island/index");
    const d = Object.getOwnPropertyDescriptor(window, ISLAND_GLOBAL);
    expect(d?.writable).toBe(false);
    expect(typeof (d?.value as { start?: unknown }).start).toBe("function");
  });
});
