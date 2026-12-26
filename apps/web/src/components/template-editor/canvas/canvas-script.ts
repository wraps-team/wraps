import { ISLAND_GLOBAL } from "./island/global";

/**
 * The script injected into the canvas iframe. The frame is
 * `sandbox="allow-scripts"` with an opaque origin, so this talks to the
 * dashboard only by `postMessage`, and it does only this:
 *
 * - outlines the hovered and the selected `[data-node-id]` element;
 * - posts `wraps-canvas:select` / `wraps-canvas:hover` with the node id,
 *   `wraps-canvas:height` with the document height (the parent can't measure
 *   an opaque-origin frame), and `wraps-canvas:undo` for Cmd/Ctrl+Z (key
 *   events inside the frame never reach the dashboard);
 * - asks to edit a block's text (`wraps-canvas:edit-request`) on a
 *   double-click, or Enter on the selected block, and on `wraps-canvas:edit`
 *   loads the rich-text island (a classic script from the dashboard's own
 *   origin, once) and mounts it on that block; `wraps-canvas:finish` and
 *   `wraps-canvas:cancel` end the session, and the island's `editing`,
 *   `commit`, `cancelled` and `held` go back to the parent; the parent's
 *   answer to a commit (`wraps-canvas:saved` / `wraps-canvas:refused`) goes
 *   to the island only when it carries this document's nonce;
 * - posts `wraps-canvas:slash` with the selected block's place on `/`, or
 *   when the parent sends `wraps-canvas:slash-request` with this document's
 *   nonce (neither while a block is being edited);
 * - posts `wraps-canvas:geometry` with the selected block's place, or null for
 *   none, its padding, and the places of the cells in its row: in answer to
 *   every highlight, and when a resize, a scroll or a late load has changed any
 *   of them;
 * - accepts `wraps-canvas:highlight` from the parent;
 * - stops link navigation and form submission inside the frame, also while
 *   a block is being edited: every click's default is prevented (the caret
 *   is placed on mousedown), and a mousedown outside the island, or the
 *   frame losing focus, ends the session first.
 *
 * Every message to the parent carries this document's nonce, so a document
 * the frame was navigated to can't pass for it.
 *
 * Template markup can clobber named properties on `document` (an
 * `<img name="querySelectorAll">`) and add named properties to `window` (any
 * `id`), so the DOM methods are taken from the prototypes up front, ids are
 * read with `getAttribute`, listeners go on `window`, the island's state lives
 * in this closure, and its API is read only as an own property of `window`
 * after its script loaded. The outline attributes are `data-wraps-*`, which
 * templates may not use.
 */
const script = (parentOrigin: string, nonce: string) => `(function () {
  var qsa = Document.prototype.querySelectorAll;
  var docEl = Object.getOwnPropertyDescriptor(Document.prototype, "documentElement").get;
  var headOf = Object.getOwnPropertyDescriptor(Document.prototype, "head").get;
  var createElement = Document.prototype.createElement;
  var appendChild = Node.prototype.appendChild;
  var getAttr = Element.prototype.getAttribute;
  var setAttr = Element.prototype.setAttribute;
  var removeAttr = Element.prototype.removeAttribute;
  var closest = Element.prototype.closest;
  var rectOf = Element.prototype.getBoundingClientRect;
  var within = Element.prototype.querySelectorAll;
  var tagOf = Object.getOwnPropertyDescriptor(Element.prototype, "tagName").get;
  var computed = window.getComputedStyle;
  var ownProperty = Object.getOwnPropertyDescriptor;
  var NODE = "data-node-id";
  var HOVER = "data-wraps-canvas-hover";
  var SELECTED = "data-wraps-canvas-selected";
  var hovered = null;
  var selected = null;
  var PARENT = ${literal(parentOrigin)};
  var NONCE = ${literal(nonce)};
  var ISLAND = ${literal(ISLAND_GLOBAL)};
  var ISLAND_PREFIX = PARENT + "/canvas/island-";
  // The island: null until its script loaded; "loading" while it loads; "failed" if it can't.
  var island = null;
  var islandState = "none";
  // An edit that arrived while the island loads, and where the edit was asked for.
  var queued = null;
  var at = null;
  // The geometry the parent last heard, and the animation frame the next one waits for.
  var heard = JSON.stringify([null, null, null, null]);
  var measuring = 0;
  function post(message) {
    var out = Object.assign({}, message);
    out.nonce = NONCE;
    window.parent.postMessage(out, PARENT);
  }
  function editing() { return island !== null && island.active(); }
  function owned(target) { return editing() && island.owns(target); }
  function nodeOf(target) {
    var el = target instanceof Element ? target : target && target.parentElement;
    return el ? closest.call(el, "[" + NODE + "]") : null;
  }
  function byId(id) {
    var all = qsa.call(document, "[" + NODE + "]");
    for (var i = 0; i < all.length; i++) {
      if (getAttr.call(all[i], NODE) === id) return all[i];
    }
    return null;
  }
  function mark(attr, id) {
    var marked = qsa.call(document, "[" + attr + "]");
    for (var i = 0; i < marked.length; i++) removeAttr.call(marked[i], attr);
    if (id === null) return;
    var all = qsa.call(document, "[" + NODE + "]");
    for (var j = 0; j < all.length; j++) {
      if (getAttr.call(all[j], NODE) === id) setAttr.call(all[j], attr, "");
    }
  }
  function hover(id) {
    if (id === hovered) return;
    hovered = id;
    mark(HOVER, id);
    post({ type: "wraps-canvas:hover", id: id });
  }
  function stop(e) { e.preventDefault(); }
  // Where the selected block is, for the insert menu the parent opens under it.
  function slash() {
    if (editing() || selected === null) return;
    var el = byId(selected);
    if (!el) return;
    var r = rectOf.call(el);
    post({ type: "wraps-canvas:slash", id: selected, rect: { x: r.x, y: r.y, width: r.width, height: r.height } });
  }
  // The block's padding box and computed padding, for the grips the parent draws;
  // null where padding draws nothing, or a side is too big to be one. Body's is
  // on the cell inside it, which has no id.
  function padding(el) {
    var target = el;
    if (tagOf.call(el) === "BODY") {
      var cells = within.call(el, "td");
      target = null;
      for (var i = 0; i < cells.length && target === null; i++) {
        if (getAttr.call(cells[i], NODE) === null) target = cells[i];
      }
    }
    if (target === null) return null;
    var s = computed.call(window, target);
    if (/^(inline|contents|table-row|table-row-group|table-header-group|table-footer-group)$/.test(s.display) ||
        (s.display === "table" && s.borderCollapse === "collapse")) return null;
    var px = function (value) { return parseFloat(value) || 0; };
    var sides = {
      top: Math.round(px(s.paddingTop)),
      right: Math.round(px(s.paddingRight)),
      bottom: Math.round(px(s.paddingBottom)),
      left: Math.round(px(s.paddingLeft))
    };
    if (Math.max(sides.top, sides.right, sides.bottom, sides.left) > 2000) return null;
    var r = rectOf.call(target);
    var left = px(s.borderLeftWidth);
    var top = px(s.borderTopWidth);
    sides.rect = {
      x: Math.round(r.x + left),
      y: Math.round(r.y + top),
      width: Math.max(0, Math.round(r.width - left - px(s.borderRightWidth))),
      height: Math.max(0, Math.round(r.height - top - px(s.borderBottomWidth)))
    };
    return sides;
  }
  // The cells of the row the block is in (a Column) or starts with (a Row's
  // table), for the edges the parent lets be dragged; null for anything else,
  // and past 4. Edges are rounded, not widths, so cells that touch still touch.
  function cellsOf(el) {
    var tag = tagOf.call(el);
    var tr = tag === "TD" ? closest.call(el, "tr") : tag === "TABLE" ? within.call(el, "tr")[0] : null;
    if (!tr) return null;
    var all = within.call(tr, "td");
    var cells = [];
    for (var i = 0; i < all.length; i++) {
      // A Row inside one of these has cells of its own.
      if (closest.call(all[i], "tr") !== tr) continue;
      if (cells.length === 4) return null;
      var r = rectOf.call(all[i]);
      var x = Math.round(r.x);
      var y = Math.round(r.y);
      cells.push({ x: x, y: y, width: Math.round(r.x + r.width) - x, height: Math.round(r.y + r.height) - y });
    }
    return cells;
  }
  // Where the selected block is, for the toolbar and grips the parent draws over
  // it: of a block rendered several times, the first that has a size.
  function geometry() {
    measuring = 0;
    var id = null;
    var rect = null;
    var pad = null;
    var cells = null;
    var all = selected === null ? [] : qsa.call(document, "[" + NODE + "]");
    for (var i = 0; i < all.length && rect === null; i++) {
      if (getAttr.call(all[i], NODE) !== selected) continue;
      var r = rectOf.call(all[i]);
      if (r.width > 0 || r.height > 0) {
        id = selected;
        rect = { x: Math.round(r.x), y: Math.round(r.y), width: Math.round(r.width), height: Math.round(r.height) };
        pad = padding(all[i]);
        cells = cellsOf(all[i]);
      }
    }
    var now = JSON.stringify([id, rect, pad, cells]);
    if (now === heard) return;
    heard = now;
    post({ type: "wraps-canvas:geometry", id: id, rect: rect, pad: pad, cells: cells });
  }
  function measure() {
    if (!measuring) measuring = requestAnimationFrame(geometry);
  }
  function islandError(message) {
    post({ type: "wraps-canvas:island-error", message: String(message).slice(0, 200) });
  }
  function mount(m) {
    var el = byId(m.id);
    if (!el) {
      post({ type: "wraps-canvas:cancelled", id: m.id });
      return;
    }
    hover(null);
    var where = at;
    at = null;
    try {
      island.start(el, {
        id: m.id,
        runs: m.runs,
        variables: m.variables,
        stringOnly: m.stringOnly,
        plainOnly: m.plainOnly,
        stringOnlyKeys: m.stringOnlyKeys,
        newStringOnlyMarks: m.newStringOnlyMarks,
        keyNodeIds: m.keyNodeIds
      }, post, where);
    } catch (err) {
      islandError(err && err.message ? err.message : err);
    }
  }
  function loadIsland(src) {
    islandState = "loading";
    var s = createElement.call(document, "script");
    s.src = src;
    s.onload = function () {
      var d = ownProperty(window, ISLAND);
      var api = d && d.value;
      if (!api || typeof api.start !== "function") {
        s.onerror();
        return;
      }
      island = api;
      islandState = "ready";
      var q = queued;
      queued = null;
      if (q) mount(q);
    };
    s.onerror = function () {
      islandState = "failed";
      queued = null;
      islandError("The text editor couldn't load");
    };
    appendChild.call(headOf.call(document) || docEl.call(document), s);
  }
  function edit(m) {
    if (typeof m.id !== "string" || typeof m.islandUrl !== "string" ||
        m.islandUrl.indexOf(ISLAND_PREFIX) !== 0 || editing()) return;
    if (islandState === "ready") { mount(m); return; }
    if (islandState === "failed") { islandError("The text editor couldn't load"); return; }
    queued = m;
    if (islandState === "none") loadIsland(m.islandUrl);
  }
  function finish(cancel) {
    if (editing()) {
      if (cancel) island.cancel(); else island.finish();
    } else if (queued) {
      var id = queued.id;
      queued = null;
      post({ type: "wraps-canvas:cancelled", id: id });
    }
  }
  window.addEventListener("mouseover", function (e) {
    if (editing()) return;
    var el = nodeOf(e.target);
    hover(el ? getAttr.call(el, NODE) : null);
  }, true);
  window.addEventListener("mouseout", function (e) {
    if (!e.relatedTarget && !editing()) hover(null);
  }, true);
  // Clicking anywhere but the island ends the edit first (commit if changed).
  window.addEventListener("mousedown", function (e) {
    if (editing() && !island.owns(e.target)) island.finish();
  }, true);
  window.addEventListener("click", function (e) {
    e.preventDefault();
    if (owned(e.target)) return;
    var el = nodeOf(e.target);
    if (el) post({ type: "wraps-canvas:select", id: getAttr.call(el, NODE) });
  }, true);
  window.addEventListener("dblclick", function (e) {
    if (editing()) return;
    var el = nodeOf(e.target);
    if (!el) return;
    e.preventDefault();
    at = { x: e.clientX, y: e.clientY, word: true };
    post({ type: "wraps-canvas:edit-request", id: getAttr.call(el, NODE) });
  }, true);
  window.addEventListener("auxclick", stop, true);
  window.addEventListener("submit", stop, true);
  window.addEventListener("keydown", function (e) {
    // The island owns the keyboard while it is mounted, its own undo included.
    if (editing() || e.isComposing || e.keyCode === 229) return;
    if ((e.metaKey || e.ctrlKey) && !e.shiftKey && (e.key === "z" || e.key === "Z")) {
      e.preventDefault();
      post({ type: "wraps-canvas:undo" });
      return;
    }
    if (e.key === "/" && !e.metaKey && !e.ctrlKey && !e.altKey && selected !== null) {
      e.preventDefault();
      slash();
      return;
    }
    if (e.key === "Enter" && !e.shiftKey && !e.metaKey && !e.ctrlKey && !e.altKey && selected !== null) {
      e.preventDefault();
      at = null;
      post({ type: "wraps-canvas:edit-request", id: selected });
    }
  }, true);
  // Focus left the frame (the person clicked in the dashboard): end the edit.
  window.addEventListener("blur", function () {
    if (editing()) island.finish();
  });
  window.addEventListener("message", function (e) {
    if (e.source !== window.parent) return;
    var m = e.data;
    if (!m) return;
    if (m.type === "wraps-canvas:highlight") {
      selected = typeof m.id === "string" ? m.id : null;
      mark(SELECTED, selected);
      // Always answered: the parent may have dropped what it was told before.
      heard = null;
      measure();
    } else if (m.type === "wraps-canvas:edit") {
      edit(m);
    } else if (m.type === "wraps-canvas:finish") {
      finish(false);
    } else if (m.type === "wraps-canvas:cancel") {
      finish(true);
    } else if (m.type === "wraps-canvas:slash-request") {
      if (m.nonce === NONCE) slash();
    } else if (m.type === "wraps-canvas:saved" || m.type === "wraps-canvas:refused") {
      if (m.nonce === NONCE && editing()) island.answer(m);
    }
  });
  function height() {
    post({ type: "wraps-canvas:height", px: Math.ceil(docEl.call(document).scrollHeight) });
  }
  function resized() {
    height();
    measure();
  }
  if (typeof ResizeObserver === "function") new ResizeObserver(resized).observe(docEl.call(document));
  window.addEventListener("resize", measure);
  window.addEventListener("scroll", measure, true);
  // Images arrive late.
  window.addEventListener("load", resized);
  height();
})();`;

// Brand orange, written out: the opaque-origin frame can't read the
// dashboard's theme variables.
const STYLE = `[data-node-id] { cursor: default; }
[data-wraps-canvas-hover] { outline: 1px dashed #fb923c !important; outline-offset: 2px; }
[data-wraps-canvas-selected] { outline: 2px solid #f97316 !important; outline-offset: 2px; }`;

/**
 * A JS string literal safe inside an inline `<script>`: `<` is escaped so no
 * value can close the tag or open a comment.
 */
const literal = (value: string) =>
  JSON.stringify(value).replace(/</g, "\\u003c");

/**
 * The script, posting to `parentOrigin`: the dashboard's own origin names the
 * recipient (the frame's own origin is opaque), so a message is never
 * delivered to another page the frame is moved under. `nonce` goes in every
 * message it posts.
 */
export const canvasScriptSource = script;

/** A fresh nonce for one `srcDoc`. */
export function newFrameNonce(): string {
  return crypto.randomUUID();
}

/** The render route's html with the canvas style and script added before `</body>`. */
export function withCanvasScript(
  html: string,
  parentOrigin: string,
  nonce: string
): string {
  const injected = `<style>${STYLE}</style><script>${script(parentOrigin, nonce)}</script>`;
  const at = html.toLowerCase().lastIndexOf("</body>");
  return at === -1
    ? `${html}${injected}`
    : `${html.slice(0, at)}${injected}${html.slice(at)}`;
}
