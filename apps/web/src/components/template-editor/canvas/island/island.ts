// The canvas's rich-text island: ProseMirror mounted on one text block inside the canvas frame while it is being
// edited, then torn down. It never owns the document: on commit it sends the block's runs, which the dashboard
// turns into one `setInline` op against the TSX. The frame is a sandboxed srcdoc with an opaque origin, so this is
// built as one classic IIFE script (`scripts/build-canvas-island.mjs`) and loaded only when a block enters edit mode.
//
// Template markup shares this document. It can't run script (verified HTML carries none), but its ids become named
// properties of `window`, so the island reads no globals by name, and the DOM methods it calls itself are taken
// from the prototypes when it loads.
import type { InlineRun } from "@wraps/template-engine/inline-schema";
import { baseKeymap, toggleMark } from "prosemirror-commands";
import { history, redo, undo } from "prosemirror-history";
import { keymap } from "prosemirror-keymap";
import {
  Fragment,
  type Mark,
  type MarkType,
  type Node as PMNode,
  Slice,
} from "prosemirror-model";
import {
  type Command,
  EditorState,
  Plugin,
  PluginKey,
  TextSelection,
} from "prosemirror-state";
import { EditorView } from "prosemirror-view";
import { cleanPastedHTML } from "./paste";
import {
  depthHints,
  docToRuns,
  isAllowedHref,
  type Look,
  makeSchema,
  NEW_VARIABLE,
  runsToDoc,
} from "./schema";
import {
  isStringOnly,
  newMarkFits,
  type StringOnlyRule,
  touchesStringOnly,
} from "./string-only";

/** What the dashboard sends with `wraps-canvas:edit` (its inline read of the block). */
export type EditPayload = {
  id: string;
  runs: InlineRun[];
  variables: string[];
  stringOnly: boolean;
  plainOnly: boolean;
  stringOnlyKeys: string[];
  /** Mark types whose new element would be string-only (see `string-only.ts`); absent from an older read. */
  newStringOnlyMarks?: string[];
  keyNodeIds: Record<string, string>;
};

export type IslandMessage =
  | { type: "wraps-canvas:editing"; id: string }
  /** `seq` numbers the island's commits; the dashboard's answer names it. */
  | { type: "wraps-canvas:commit"; id: string; runs: InlineRun[]; seq: number }
  | { type: "wraps-canvas:cancelled"; id: string }
  /** `finish` after a refusal, with nothing it may send: the text stays, still not saved. */
  | { type: "wraps-canvas:held"; id: string };

/**
 * `saved` and `refused` name the commit they answer by its `seq`. A `refused` with no `seq` answers no commit: the
 * dashboard's wait for `finish` timed out before one reached it.
 */
type Answer =
  | { type: "wraps-canvas:saved"; id: string; nonce: string; seq: number }
  | {
      type: "wraps-canvas:refused";
      id: string;
      reason: string;
      retry: boolean;
      nonce: string;
      seq?: number;
    };

const ANSWER_KEYS: Record<Answer["type"], string[][]> = {
  "wraps-canvas:saved": [["id", "nonce", "seq", "type"]],
  "wraps-canvas:refused": [
    ["id", "nonce", "reason", "retry", "seq", "type"],
    ["id", "nonce", "reason", "retry", "type"],
  ],
};

/**
 * The dashboard's answer to a commit, as the frame script hands it on (it already checked the document's nonce):
 * exactly these keys with these types, as a strict zod object would take them. The island bundles no zod (see
 * `island-asset.test.ts`), so this is checked by hand.
 */
function parseAnswer(m: unknown): Answer | null {
  if (typeof m !== "object" || m === null) {
    return null;
  }
  const a = m as Record<string, unknown>;
  const shapes = Object.hasOwn(ANSWER_KEYS, a.type as string)
    ? ANSWER_KEYS[a.type as Answer["type"]]
    : undefined;
  const keys = Object.keys(a).sort().join();
  if (
    !shapes?.some((shape) => shape.join() === keys) ||
    typeof a.id !== "string" ||
    typeof a.nonce !== "string" ||
    ("seq" in a && !Number.isInteger(a.seq))
  ) {
    return null;
  }
  if (
    a.type === "wraps-canvas:refused" &&
    !(typeof a.reason === "string" && typeof a.retry === "boolean")
  ) {
    return null;
  }
  return a as Answer;
}

export type Send = (m: IslandMessage) => void;

/** Where to put the caret: the click's point, and whether to select the word there (a double-click). */
export type At = { x: number; y: number; word: boolean } | null;

export type IslandApi = {
  start(el: HTMLElement, payload: EditPayload, send: Send, at: At): void;
  /**
   * Ends the session: commits changed runs, else cancels. After a refusal it sends only runs changed since, and
   * answers `held` otherwise. Does nothing while a commit is saving.
   */
  finish(): void;
  cancel(): void;
  /** The dashboard's answer to the commit: `saved` tears the island down; `refused` makes it editable again. */
  answer(message: unknown): void;
  active(): boolean;
  /** Whether `node` is the block being edited or the island's toolbar (its shadow host). */
  owns(node: Node | null): boolean;
};

/** The toolbar's mark buttons; `code` marks stay editable but none are created. */
const BUTTONS = [
  { type: "bold", label: "B", title: "Bold", style: "font-weight:800" },
  { type: "italic", label: "I", title: "Italic", style: "font-style:italic" },
  {
    type: "underline",
    label: "U",
    title: "Underline",
    style: "text-decoration:underline",
  },
  {
    type: "strike",
    label: "S",
    title: "Strikethrough",
    style: "text-decoration:line-through",
  },
] as const;

const VARIABLE_NAME = /^[A-Za-z_][A-Za-z0-9_.]*$/;
const TYPED_VARIABLE = /\{\{\s*([A-Za-z_][\w.]*)\s*\}\}/g;
const OPEN_VARIABLE = /\{\{([\w.]*)$/;
const WORD_CHAR = /[\p{L}\p{N}_'-]/u;
const LINE_BREAKS = /\r\n?/g;
const SPACES = /\s+/g;

// Styles for the block while it is edited. They go in the document (the chips sit in the block); the toolbar's
// own styles live in its shadow root, out of reach of the template's CSS.
const DOC_STYLES = `
[data-wraps-island].ProseMirror { white-space: pre-wrap; word-wrap: break-word; font-variant-ligatures: none; outline: 2px solid #f97316 !important; outline-offset: 2px; cursor: text; caret-color: #f97316; }
.ProseMirror-hideselection *::selection { background: transparent; }
.ProseMirror-selectednode { outline: 2px solid #f97316; }
.__wraps-chip { display: inline-block; line-height: 1.25; margin: 0 1px; padding: 0 5px; border-radius: 5px; font: 500 0.82em/1.5 ui-monospace, SFMono-Regular, Menlo, monospace; white-space: nowrap; vertical-align: baseline; user-select: all; cursor: default; }
.__wraps-chip-var { background: #eff6ff; color: #1d4ed8; box-shadow: inset 0 0 0 1px #93c5fd; }
.__wraps-chip-hb { background: #fff7ed; color: #9a3412; box-shadow: inset 0 0 0 1px #fdba74; }
.__wraps-chip-ref, .__wraps-chip-code { background: #f4f4f5; color: #3f3f46; box-shadow: inset 0 0 0 1px #d4d4d8; }
`;

const BAR_STYLES = `
:host { all: initial; }
.bar { position: fixed; z-index: 2147483000; display: flex; flex-wrap: wrap; max-width: 360px; gap: 2px; align-items: center; padding: 4px; background: #18181b; border-radius: 9px; box-shadow: 0 6px 24px rgba(0,0,0,.22); font: 500 13px/1 system-ui, sans-serif; color: #fafafa; }
.bar[hidden], .menu[hidden] { display: none; }
button { all: unset; box-sizing: border-box; min-width: 28px; height: 28px; padding: 0 7px; border-radius: 6px; text-align: center; cursor: pointer; color: #e4e4e7; font: inherit; }
button:hover { background: #27272a; }
button[aria-pressed="true"] { background: #f97316; color: #fff; }
button:disabled { opacity: .35; cursor: default; }
.sep { width: 1px; height: 18px; background: #3f3f46; margin: 0 3px; }
input { all: unset; box-sizing: border-box; width: 220px; height: 28px; padding: 0 8px; border-radius: 6px; background: #27272a; color: #fafafa; font: 13px/28px ui-monospace, monospace; }
input[aria-invalid="true"] { box-shadow: inset 0 0 0 1px #f87171; }
.menu { position: fixed; z-index: 2147483001; min-width: 200px; max-height: 240px; overflow: auto; padding: 4px; margin: 0; list-style: none; background: #fff; border-radius: 9px; box-shadow: 0 6px 24px rgba(0,0,0,.18), 0 0 0 1px rgba(0,0,0,.08); font: 13px/1.2 ui-monospace, monospace; color: #18181b; }
.menu li { padding: 6px 8px; border-radius: 6px; cursor: pointer; }
.menu li[aria-selected="true"], .menu li:hover { background: #fff7ed; color: #9a3412; }
.menu .hint { color: #71717a; font: 12px system-ui, sans-serif; cursor: default; }
.menu .hint:hover { background: none; color: #71717a; }
.note { flex-basis: 100%; padding: 4px 6px 6px; color: #fecaca; font: 12px/1.4 system-ui, sans-serif; white-space: normal; }
.status { padding: 6px 8px; color: #e4e4e7; font: 12px/1.4 system-ui, sans-serif; }
`;

/** One session's state. */
type Session = {
  view: EditorView;
  el: HTMLElement;
  payload: EditPayload;
  saved: { nodes: Node[]; attrs: [string, string][] };
  /** Each kept mark's nesting in the read (see `depthHints`). */
  hints: Map<string, number>;
  initial: string;
  send: Send;
  host: HTMLElement;
  bar: HTMLElement;
  menu: HTMLElement;
  /** The link field or the variable name field is showing: don't rebuild the bar under the person's typing. */
  field: "link" | "variable" | null;
  /** A commit was sent and the dashboard hasn't answered: the block is read-only. */
  saving: boolean;
  /** The last commit's `seq`: only an answer naming it is taken. */
  seq: number;
  /** The caret was in the block when the commit was sent (an Enter, not a blur or a press elsewhere). */
  hadFocus: boolean;
  /** The dashboard refused the last commit: why, whether Enter may send it again, and the runs it refused. */
  refused: { reason: string; retry: boolean; runs: string } | null;
  /** The last commit's runs. */
  sent: string;
  /** Ends the wait for the saving commit's answer (see `SAVE_DEADLINE_MS`). */
  deadline?: ReturnType<typeof setTimeout>;
  /** A commit that ran out of time: its answer may still come, until one is taken. */
  late: { seq: number; runs: string } | null;
};

/**
 * How long a commit waits, read-only, for the dashboard's answer. The dashboard bounds every step of a save
 * (its queue, the op, a keep and the reads after a conflict), so past this the commit was dropped on the way
 * or its answer lost: the island is editable again with the text and "Couldn't save", and Enter sends it again.
 */
export const SAVE_DEADLINE_MS = 60_000;

const COULDNT_SAVE = "Couldn't save";

const refusedNote = (reason: string, retry: boolean) =>
  retry
    ? `Not saved: ${reason}. Press Enter to try again, or Esc to discard.`
    : `Not saved: ${reason}. Copy your text if you need it, then press Esc.`;

export function createIsland(): IslandApi {
  // DOM methods taken now, before any template markup can shadow a name they're reached by.
  const createElement = Document.prototype.createElement;
  const append = Element.prototype.append;
  const attachShadow = Element.prototype.attachShadow;
  const getAttr = Element.prototype.getAttribute;
  const setAttr = Element.prototype.setAttribute;
  const removeAttr = Element.prototype.removeAttribute;
  const qsa = Element.prototype.querySelectorAll;
  const contains = Node.prototype.contains;
  const removeEl = Element.prototype.remove;
  const attributesOf = Object.getOwnPropertyDescriptor(
    Element.prototype,
    "attributes"
  )?.get as (this: Element) => NamedNodeMap;
  const childNodesOf = Object.getOwnPropertyDescriptor(
    Node.prototype,
    "childNodes"
  )?.get as (this: Node) => NodeListOf<ChildNode>;
  const cloneNode = Node.prototype.cloneNode;
  const replaceChildren = Element.prototype.replaceChildren;
  /** Copies of an element's children, to put back later. */
  const copyChildren = (el: Element) =>
    Array.from(childNodesOf.call(el), (n) => cloneNode.call(n, true));
  const tagNameOf = Object.getOwnPropertyDescriptor(
    Element.prototype,
    "tagName"
  )?.get as (this: Element) => string;
  const bodyOf = Object.getOwnPropertyDescriptor(Document.prototype, "body")
    ?.get as (this: Document) => HTMLElement;
  const headOf = Object.getOwnPropertyDescriptor(Document.prototype, "head")
    ?.get as (this: Document) => HTMLElement;
  const activeOf = Object.getOwnPropertyDescriptor(
    Document.prototype,
    "activeElement"
  )?.get as (this: Document) => Element | null;
  const hasFocus = Document.prototype.hasFocus;
  const doc = document;
  const make = <K extends keyof HTMLElementTagNameMap>(tag: K) =>
    createElement.call(doc, tag) as HTMLElementTagNameMap[K];

  let cur: Session | null = null;
  // Numbers every commit this island sends, across sessions, so no answer can name another session's commit.
  let commits = 0;
  let styled = false;

  function injectStyles() {
    if (styled) {
      return;
    }
    styled = true;
    const s = make("style");
    s.textContent = DOC_STYLES;
    append.call(headOf.call(doc) ?? bodyOf.call(doc), s);
  }

  /** How each kept mark looks on the canvas: its element, found by the tree id its key maps to. */
  function looksOf(el: HTMLElement, keyNodeIds: Record<string, string>) {
    const byId = new Map<string, Element>();
    const all = qsa.call(el, "[data-node-id]");
    for (const d of all) {
      byId.set(getAttr.call(d, "data-node-id") ?? "", d);
    }
    const looks = new Map<string, Look>();
    for (const [key, id] of Object.entries(keyNodeIds)) {
      const d = byId.get(id);
      if (d) {
        looks.set(key, {
          tag: tagNameOf.call(d).toLowerCase(),
          style: getAttr.call(d, "style") ?? undefined,
          cls: getAttr.call(d, "class") ?? undefined,
        });
      }
    }
    return looks;
  }

  // ---- what the selection may take ------------------------------------------------------------------------------

  const ruleOf = (p: EditPayload): StringOnlyRule => ({
    keys: p.stringOnlyKeys,
    newTypes: p.newStringOnlyMarks ?? [],
  });

  function marksAllowed(state: EditorState): boolean {
    if (!cur) {
      return false;
    }
    const p = cur.payload;
    return !(
      p.plainOnly ||
      p.stringOnly ||
      touchesStringOnly(state, ruleOf(p))
    );
  }

  // The full extent of the mark of `type` around the selection, if it sits inside one mark.
  function markExtent(state: EditorState, type: MarkType) {
    const { $from, from, to } = state.selection;
    const at =
      $from.marks().find((m) => m.type === type) ??
      state.doc.nodeAt(from)?.marks.find((m) => m.type === type);
    if (!at) {
      return null;
    }
    let a = from;
    let b = to;
    while (a > 0 && state.doc.nodeAt(a - 1)?.marks.some((m) => m.eq(at))) {
      a -= 1;
    }
    while (
      b < state.doc.content.size &&
      state.doc.nodeAt(b)?.marks.some((m) => m.eq(at))
    ) {
      b += 1;
    }
    return { from: a, to: b, mark: at };
  }

  const toggle =
    (type: string): Command =>
    (state, dispatch) => {
      if (!marksAllowed(state)) {
        return true;
      }
      const markType = state.schema.marks[type];
      return markType ? toggleMark(markType)(state, dispatch) : true;
    };

  /**
   * A variable can't go in a string-only element, which takes plain text only: a string-only block, or a
   * string-only mark, kept or new.
   */
  function variablesAllowed(state: EditorState): boolean {
    return (
      !!cur &&
      !cur.payload.stringOnly &&
      !touchesStringOnly(state, ruleOf(cur.payload))
    );
  }

  function insertVariable(view: EditorView, name: string, from?: number) {
    const src = `{{${name}}}`;
    if (!(NEW_VARIABLE.test(src) && variablesAllowed(view.state))) {
      return false;
    }
    const { state } = view;
    const start = from ?? state.selection.from;
    const marks = state.doc.resolve(start).marks();
    view.dispatch(
      state.tr
        .replaceWith(
          start,
          state.selection.to,
          state.schema.nodes.variable.create({ src }, null, marks)
        )
        .scrollIntoView()
    );
    return true;
  }

  // ---- `{{` suggestions while typing ------------------------------------------------------------------------------

  type Sug = {
    from: number;
    to: number;
    query: string;
    index: number;
    dismissed: boolean;
  } | null;
  const sugKey = new PluginKey<Sug>("wraps-suggest");
  const itemsFor = (vars: string[], q: string) =>
    vars.filter((v) => v.toLowerCase().includes(q.toLowerCase())).slice(0, 8);

  function suggestPlugin(vars: string[]) {
    return new Plugin<Sug>({
      key: sugKey,
      state: {
        init: () => null,
        apply(tr, prev, _old, state) {
          const meta = tr.getMeta(sugKey) as
            | Partial<NonNullable<Sug>>
            | undefined;
          const sel = state.selection;
          if (!(sel.empty && variablesAllowed(state))) {
            return null;
          }
          const $f = sel.$from;
          const before = $f.parent.textBetween(
            Math.max(0, $f.parentOffset - 40),
            $f.parentOffset,
            undefined,
            "￼"
          );
          const m = OPEN_VARIABLE.exec(before);
          if (!m) {
            return null;
          }
          const from = $f.pos - m[0].length;
          const same = prev && prev.from === from ? prev : null;
          return {
            from,
            to: $f.pos,
            query: m[1] ?? "",
            index:
              meta?.index ?? (same && same.query === m[1] ? same.index : 0),
            dismissed: meta?.dismissed ?? same?.dismissed ?? false,
          };
        },
      },
      props: {
        handleKeyDown(view, e) {
          const s = sugKey.getState(view.state);
          if (!s || s.dismissed) {
            return false;
          }
          const items = itemsFor(vars, s.query);
          if (e.key === "Escape") {
            view.dispatch(view.state.tr.setMeta(sugKey, { dismissed: true }));
            return true;
          }
          if (items.length === 0) {
            return false;
          }
          if (e.key === "ArrowDown" || e.key === "ArrowUp") {
            const d = e.key === "ArrowDown" ? 1 : -1;
            view.dispatch(
              view.state.tr.setMeta(sugKey, {
                index: (s.index + d + items.length) % items.length,
              })
            );
            return true;
          }
          if (e.key === "Enter" || e.key === "Tab") {
            insertVariable(view, items[s.index] ?? items[0] ?? "", s.from);
            return true;
          }
          return false;
        },
      },
    });
  }

  // A typed or pasted {{name}} becomes a variable chip, written as {{name}} (the form a new variable must take);
  // in a string-only block or mark it stays text.
  function autoVarPlugin(rule: StringOnlyRule, block: boolean) {
    return new Plugin({
      appendTransaction(trs, _old, state) {
        if (block || !trs.some((t) => t.docChanged)) {
          return null;
        }
        const hits: {
          from: number;
          to: number;
          src: string;
          marks: readonly Mark[];
        }[] = [];
        state.doc.descendants((n, pos) => {
          if (!n.isText || n.marks.some((m) => isStringOnly(m, rule))) {
            return;
          }
          for (const m of (n.text ?? "").matchAll(TYPED_VARIABLE)) {
            if (m[1] !== "else" && m.index !== undefined) {
              hits.push({
                from: pos + m.index,
                to: pos + m.index + m[0].length,
                src: `{{${m[1]}}}`,
                marks: n.marks,
              });
            }
          }
        });
        if (hits.length === 0) {
          return null;
        }
        const tr = state.tr;
        for (const h of hits.reverse()) {
          tr.replaceWith(
            h.from,
            h.to,
            state.schema.nodes.variable.create({ src: h.src }, null, h.marks)
          );
        }
        return tr;
      },
    });
  }

  // ---- the toolbar ----------------------------------------------------------------------------------------------

  function button(
    parent: HTMLElement,
    label: string,
    title: string,
    opts: {
      pressed?: boolean;
      disabled?: boolean;
      style?: string;
      onClick: () => void;
    }
  ) {
    const b = make("button");
    b.type = "button";
    b.textContent = label;
    b.title = title;
    setAttr.call(b, "aria-label", title);
    if (opts.pressed !== undefined) {
      setAttr.call(b, "aria-pressed", String(opts.pressed));
    }
    b.disabled = !!opts.disabled;
    if (opts.style) {
      setAttr.call(b, "style", opts.style);
    }
    // Keep the editor's selection and focus.
    b.addEventListener("mousedown", (e) => e.preventDefault());
    b.addEventListener("click", opts.onClick);
    append.call(parent, b);
    return b;
  }

  function renderBar(view: EditorView) {
    if (!cur || cur.field) {
      return;
    }
    const { bar, menu } = cur;
    const st = view.state;
    const sel = st.selection;
    const allowed = marksAllowed(st);
    bar.replaceChildren();
    menu.hidden = true;
    if (cur.saving) {
      const note = make("div");
      note.className = "status";
      setAttr.call(note, "role", "status");
      note.textContent = "Saving...";
      append.call(bar, note);
      placeBar(view);
      return;
    }
    if (cur.refused) {
      const note = make("div");
      note.className = "note";
      setAttr.call(note, "role", "alert");
      note.textContent = refusedNote(cur.refused.reason, cur.refused.retry);
      append.call(bar, note);
    }
    for (const b of BUTTONS) {
      const type = st.schema.marks[b.type] as MarkType;
      const on = sel.empty
        ? !!type.isInSet(st.storedMarks ?? sel.$from.marks())
        : st.doc.rangeHasMark(sel.from, sel.to, type);
      button(bar, b.label, b.title, {
        pressed: on,
        disabled: !allowed,
        style: b.style,
        onClick: () => {
          toggle(b.type)(view.state, view.dispatch);
          view.focus();
        },
      });
    }
    const sep = make("span");
    sep.className = "sep";
    append.call(bar, sep);
    const link = st.schema.marks.link as MarkType;
    const linkOn = st.doc.rangeHasMark(
      sel.from,
      Math.max(sel.to, sel.from + (sel.empty ? 0 : 1)),
      link
    );
    button(bar, "Link", "Link", {
      pressed: linkOn,
      disabled: !(allowed && linkRange(st)),
      onClick: () => openLink(view),
    });
    button(bar, "{ }", "Insert a variable", {
      disabled: !variablesAllowed(st),
      onClick: () => openVariables(view),
    });
    placeBar(view);
  }

  function placeBar(view: EditorView) {
    if (!cur) {
      return;
    }
    const { bar } = cur;
    bar.hidden = false;
    const sel = view.state.selection;
    const a = view.coordsAtPos(sel.from);
    const b = view.coordsAtPos(sel.to);
    const w = bar.offsetWidth;
    const h = bar.offsetHeight;
    const mid = (Math.min(a.left, b.left) + Math.max(a.right, b.right)) / 2;
    const top = a.top - h - 8 < 4 ? b.bottom + 8 : a.top - h - 8;
    const width = doc.documentElement.clientWidth;
    bar.style.left = `${Math.max(4, Math.min(width - w - 4, mid - w / 2))}px`;
    bar.style.top = `${top}px`;
  }

  function closeField(view: EditorView) {
    if (!cur) {
      return;
    }
    cur.field = null;
    view.focus();
    renderBar(view);
  }

  function fieldInput(
    view: EditorView,
    label: string,
    placeholder: string,
    value: string,
    onEnter: (value: string) => boolean
  ) {
    const input = make("input");
    input.type = "text";
    input.placeholder = placeholder;
    input.value = value;
    setAttr.call(input, "aria-label", label);
    input.addEventListener("keydown", (e) => {
      e.stopPropagation();
      if (e.isComposing) {
        return;
      }
      if (e.key === "Enter") {
        e.preventDefault();
        if (onEnter(input.value.trim())) {
          closeField(view);
        } else {
          setAttr.call(input, "aria-invalid", "true");
        }
      } else if (e.key === "Escape") {
        e.preventDefault();
        closeField(view);
      } else {
        removeAttr.call(input, "aria-invalid");
      }
    });
    return input;
  }

  /**
   * What the link field acts on: the whole link around the selection, else the selection; null when there is
   * nothing to link, or when a new link there would be a string-only element with something nested in it.
   */
  function linkRange(st: EditorState) {
    if (!cur) {
      return null;
    }
    const type = st.schema.marks.link as MarkType;
    const ext = markExtent(st, type);
    if (st.selection.empty && !ext) {
      return null;
    }
    const inside =
      ext &&
      (st.selection.empty ||
        (st.selection.from >= ext.from && st.selection.to <= ext.to));
    const range = inside
      ? ext
      : { from: st.selection.from, to: st.selection.to, mark: null };
    const fresh = !range.mark?.attrs.key;
    if (
      fresh &&
      ruleOf(cur.payload).newTypes.includes("link") &&
      !newMarkFits(st, type, range.from, range.to)
    ) {
      return null;
    }
    return range;
  }

  function openLink(view: EditorView) {
    if (!(cur && marksAllowed(view.state))) {
      return;
    }
    const type = view.state.schema.marks.link as MarkType;
    const range = linkRange(view.state);
    if (!range) {
      return;
    }
    cur.field = "link";
    cur.bar.replaceChildren();
    const input = fieldInput(
      view,
      "Link URL",
      "https://",
      range.mark?.attrs.href ?? "",
      (href) => {
        if (href !== "" && !isAllowedHref(href)) {
          return false;
        }
        let tr = view.state.tr.removeMark(range.from, range.to, type);
        // An existing link's whole extent keeps its source key: setInline then edits only its href.
        if (href) {
          tr = tr.addMark(
            range.from,
            range.to,
            type.create({ href, key: range.mark?.attrs.key ?? null })
          );
        }
        tr.setSelection(TextSelection.create(tr.doc, range.to));
        view.dispatch(tr);
        return true;
      }
    );
    input.title = "An http, https or mailto link; empty removes the link";
    append.call(cur.bar, input);
    placeBar(view);
    input.focus();
    input.select();
  }

  function openVariables(view: EditorView) {
    if (!(cur && variablesAllowed(view.state))) {
      return;
    }
    const { bar, menu, payload } = cur;
    cur.field = "variable";
    bar.replaceChildren();
    const input = fieldInput(
      view,
      "Variable name",
      "type a name",
      "",
      (name) => (VARIABLE_NAME.test(name) ? insertVariable(view, name) : false)
    );
    append.call(bar, input);
    menu.replaceChildren();
    if (payload.variables.length === 0) {
      const li = make("li");
      li.className = "hint";
      li.textContent = "No saved variables; type a name";
      append.call(menu, li);
    }
    for (const name of payload.variables) {
      const li = make("li");
      setAttr.call(li, "role", "option");
      li.textContent = `{{${name}}}`;
      li.addEventListener("mousedown", (e) => {
        e.preventDefault();
        insertVariable(view, name);
        closeField(view);
      });
      append.call(menu, li);
    }
    placeBar(view);
    const r = bar.getBoundingClientRect();
    menu.style.left = `${r.left}px`;
    menu.style.top = `${r.bottom + 4}px`;
    menu.hidden = false;
    input.focus();
  }

  function buildToolbar() {
    const host = make("div");
    setAttr.call(host, "data-wraps-island-toolbar", "");
    const root = attachShadow.call(host, { mode: "open" });
    const style = make("style");
    style.textContent = BAR_STYLES;
    const bar = make("div");
    bar.className = "bar";
    setAttr.call(bar, "role", "toolbar");
    setAttr.call(bar, "aria-label", "Text formatting");
    bar.hidden = true;
    const menu = make("ul");
    menu.className = "menu";
    setAttr.call(menu, "role", "listbox");
    menu.hidden = true;
    root.append(style, bar, menu);
    append.call(bodyOf.call(doc), host);
    return { host, bar, menu };
  }

  // ---- start / commit / cancel ----------------------------------------------------------------------------------

  function selectionAt(view: EditorView, at: NonNullable<At>) {
    const p = view.posAtCoords({ left: at.x, top: at.y });
    if (!p) {
      return null;
    }
    if (!at.word) {
      return TextSelection.create(view.state.doc, p.pos);
    }
    const $p = view.state.doc.resolve(p.pos);
    const text = $p.parent.textBetween(0, $p.parent.content.size, "￼", "￼");
    let a = $p.parentOffset;
    let b = $p.parentOffset;
    while (a > 0 && WORD_CHAR.test(text[a - 1] ?? "")) {
      a -= 1;
    }
    while (b < text.length && WORD_CHAR.test(text[b] ?? "")) {
      b += 1;
    }
    return TextSelection.create(view.state.doc, a, b > a ? b : a);
  }

  function lineBreak(): Command {
    return (state, dispatch) => {
      if (!marksAllowed(state)) {
        return true;
      }
      dispatch?.(
        state.tr
          .replaceSelectionWith(state.schema.nodes.hard_break.create())
          .scrollIntoView()
      );
      return true;
    };
  }

  function start(el: HTMLElement, payload: EditPayload, send: Send, at: At) {
    if (cur) {
      finish();
    }
    injectStyles();
    const looks = looksOf(el, payload.keyNodeIds);
    const schema = makeSchema((m) =>
      m.attrs.key ? (looks.get(m.attrs.key) ?? null) : null
    );
    const pmDoc = runsToDoc(schema, payload.runs);
    const hints = depthHints(payload.runs);
    const attrs = attributesOf.call(el);
    const saved = {
      nodes: copyChildren(el),
      attrs: Array.from(attrs, (a) => [a.name, a.value] as [string, string]),
    };
    // A block that takes no marks (string-only, plain) takes pasted text flat, and so does a selection that
    // touches a string-only mark, which takes nothing nested; there the text keeps the marks around the caret.
    const flat = payload.plainOnly || payload.stringOnly;
    const flatAt = (st: EditorState) =>
      flat || touchesStringOnly(st, ruleOf(payload));
    const flatten = (slice: Slice, marks: readonly Mark[]) =>
      new Slice(
        Fragment.from(
          slice.content.size
            ? schema.text(
                slice.content
                  .textBetween(0, slice.content.size, " ", " ")
                  .replace(SPACES, " ") || " ",
                marks
              )
            : []
        ),
        0,
        0
      );
    const keys: Record<string, Command> = {
      Enter: () => {
        commit(true);
        return true;
      },
      "Shift-Enter": lineBreak(),
      Escape: () => {
        // A commit that is saving can't be taken back: its answer comes first.
        if (!cur?.saving) {
          cancel();
        }
        return true;
      },
      "Mod-b": toggle("bold"),
      "Mod-i": toggle("italic"),
      "Mod-u": toggle("underline"),
      "Mod-Shift-x": toggle("strike"),
      "Mod-k": (_s, _d, view) => {
        if (view) {
          openLink(view);
        }
        return true;
      },
      "Mod-z": undo,
      "Shift-Mod-z": redo,
      "Mod-y": redo,
    };
    const state = EditorState.create({
      doc: pmDoc,
      plugins: [
        suggestPlugin(payload.variables),
        autoVarPlugin(ruleOf(payload), payload.stringOnly),
        history(),
        keymap(keys),
        keymap(baseKeymap),
        new Plugin({ view: () => ({ update: (v) => renderBar(v) }) }),
      ],
    });
    const view = new EditorView(
      { mount: el },
      {
        state,
        attributes: { spellcheck: "true", "data-wraps-island": "" },
        handleDOMEvents: {
          // IME: while a composition is open, keys belong to the input method (Enter picks a candidate and must
          // not commit the block). Returning true skips ProseMirror's own keydown handling without preventDefault.
          keydown: (_v, e) => e.isComposing || e.keyCode === 229,
          // A press in the block while the dashboard has focus (a refused edit stays open across exits) must
          // bring focus back into the frame. ProseMirror focuses only when the block isn't the frame's active
          // element, and Firefox keeps it active while focus is in the dashboard; ProseMirror then prevents the
          // press's default, so nothing would move focus here.
          mousedown: (v) => {
            if (!hasFocus.call(doc)) {
              v.focus();
            }
            return false;
          },
          // The double-click's first click mounted nothing; select the word under the second ourselves.
          dblclick: (v, e) => {
            const s = selectionAt(v, {
              x: e.clientX,
              y: e.clientY,
              word: true,
            });
            if (s && !s.empty) {
              v.dispatch(v.state.tr.setSelection(s));
            }
            return false;
          },
        },
        transformPastedHTML: (html) => cleanPastedHTML(html),
        transformPasted: (slice, v) =>
          flatAt(v.state)
            ? flatten(slice, flat ? [] : v.state.selection.$from.marks())
            : slice,
        clipboardTextParser: (text, $context, _plain, v) => {
          const marks = $context.marks();
          const breakNode = flatAt(v.state)
            ? () => schema.text(" ", marks)
            : () => schema.nodes.hard_break.create();
          const nodes: PMNode[] = [];
          text
            .replace(LINE_BREAKS, "\n")
            .split("\n")
            .forEach((line, i) => {
              if (i > 0) {
                nodes.push(breakNode());
              }
              if (line) {
                nodes.push(schema.text(line, marks));
              }
            });
          return new Slice(Fragment.from(nodes), 0, 0);
        },
      }
    );
    const { host, bar, menu } = buildToolbar();
    cur = {
      view,
      el,
      payload,
      saved,
      hints,
      initial: JSON.stringify(docToRuns(pmDoc, hints)),
      send,
      host,
      bar,
      menu,
      field: null,
      saving: false,
      seq: 0,
      hadFocus: false,
      refused: null,
      sent: "",
      late: null,
    };
    view.focus();
    const placed = at ? selectionAt(view, at) : null;
    view.dispatch(
      view.state.tr.setSelection(placed ?? TextSelection.atEnd(view.state.doc))
    );
    send({ type: "wraps-canvas:editing", id: payload.id });
  }

  function teardown(keepDom: boolean) {
    if (!cur) {
      return;
    }
    const { view, el, saved, host } = cur;
    clearTimeout(cur.deadline);
    const kept = keepDom ? copyChildren(el) : saved.nodes;
    view.destroy();
    replaceChildren.call(el, ...kept);
    for (const a of Array.from(attributesOf.call(el))) {
      removeAttr.call(el, a.name);
    }
    for (const [k, v] of saved.attrs) {
      setAttr.call(el, k, v);
    }
    removeEl.call(host);
    cur = null;
  }

  /**
   * Sends the runs and waits, read-only, for the dashboard's answer. `explicit` is Enter: after a refusal only Enter
   * sends the same runs again; a `finish` (blur, a press outside, the dashboard's) sends only runs changed since,
   * and answers `held` otherwise. Nothing is sent for a block that is gone (`retry` false): only Escape ends that.
   */
  function commit(explicit: boolean) {
    if (!cur || cur.saving) {
      return;
    }
    const { send, view, initial, payload, hints, refused } = cur;
    const runs = docToRuns(view.state.doc, hints);
    const now = JSON.stringify(runs);
    if (refused) {
      if (!refused.retry || (!explicit && now === refused.runs)) {
        if (!explicit) {
          send({ type: "wraps-canvas:held", id: payload.id });
        }
        return;
      }
    } else if (now === initial) {
      cancel();
      return;
    }
    commits += 1;
    const seq = commits;
    cur.seq = seq;
    cur.sent = now;
    cur.saving = true;
    cur.hadFocus = view.hasFocus();
    cur.field = null;
    view.setProps({ editable: () => false });
    renderBar(view);
    send({ type: "wraps-canvas:commit", id: payload.id, runs, seq });
    clearTimeout(cur.deadline);
    cur.deadline = setTimeout(() => {
      if (cur?.saving && cur.seq === seq) {
        cur.late = { seq, runs: cur.sent };
        refuse(COULDNT_SAVE, true);
      }
    }, SAVE_DEADLINE_MS);
  }

  /**
   * Takes an answer only for the commit that is saving (its `seq`), or a refusal for no commit while none is: a
   * timeout's refusal that crossed a late commit doesn't make the island editable under that commit's save.
   * The answer to a commit that ran out of time is taken too: the dashboard was still saving it, so it dropped
   * any commit sent since. Its `saved` closes the island only over the text it saved.
   */
  function answer(message: unknown) {
    const m = parseAnswer(message);
    if (!(m && cur) || m.id !== cur.payload.id) {
      return;
    }
    const late = cur.late !== null && m.seq === cur.late.seq ? cur.late : null;
    const taken =
      late !== null || (cur.saving ? m.seq === cur.seq : m.seq === undefined);
    if (!taken) {
      return;
    }
    clearTimeout(cur.deadline);
    cur.late = null;
    if (m.type === "wraps-canvas:saved") {
      closeSaved(late);
      return;
    }
    refuse(m.reason, m.retry);
  }

  /** The dashboard saved the commit; one that ran out of time (`late`) only if it is still the text shown. */
  function closeSaved(late: { runs: string } | null) {
    if (!cur) {
      return;
    }
    const now = JSON.stringify(docToRuns(cur.view.state.doc, cur.hints));
    if (late !== null && now !== late.runs) {
      // Saved, but not this text, and the dashboard has ended the edit.
      refuse(COULDNT_SAVE, false);
      return;
    }
    teardown(true);
  }

  /**
   * Editable again with the person's text and the reason. Going read-only dropped the caret to the frame's
   * body; it goes back only if it was in the block and is still there, so that Enter or Esc acts on the note.
   * A refusal after a blur or a press in the dashboard doesn't pull the person back into the frame.
   */
  function refuse(reason: string, retry: boolean) {
    if (!cur) {
      return;
    }
    const { view, hints, hadFocus } = cur;
    cur.saving = false;
    cur.refused = {
      reason,
      retry,
      runs: JSON.stringify(docToRuns(view.state.doc, hints)),
    };
    view.setProps({ editable: () => true });
    renderBar(view);
    const active = activeOf.call(doc);
    if (
      hadFocus &&
      hasFocus.call(doc) &&
      (active === null || active === bodyOf.call(doc))
    ) {
      view.focus();
    }
  }

  function cancel() {
    if (!cur) {
      return;
    }
    const { send, payload } = cur;
    teardown(false);
    send({ type: "wraps-canvas:cancelled", id: payload.id });
  }

  function finish() {
    commit(false);
  }

  return {
    start,
    finish,
    cancel,
    answer,
    active: () => cur !== null,
    owns: (n) =>
      cur !== null &&
      n !== null &&
      (contains.call(cur.el, n) || contains.call(cur.host, n)),
  };
}
