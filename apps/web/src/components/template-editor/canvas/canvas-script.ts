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
 * - accepts `wraps-canvas:highlight` from the parent;
 * - stops link navigation and form submission inside the frame.
 *
 * Template markup can clobber named properties on `document` (an
 * `<img name="querySelectorAll">`), so the DOM methods are taken from the
 * prototypes up front, ids are read with `getAttribute`, and listeners go on
 * `window`. The outline attributes are `data-wraps-*`, which templates may
 * not use.
 */
const script = (parentOrigin: string) => `(function () {
  var qsa = Document.prototype.querySelectorAll;
  var docEl = Object.getOwnPropertyDescriptor(Document.prototype, "documentElement").get;
  var getAttr = Element.prototype.getAttribute;
  var setAttr = Element.prototype.setAttribute;
  var removeAttr = Element.prototype.removeAttribute;
  var closest = Element.prototype.closest;
  var NODE = "data-node-id";
  var HOVER = "data-wraps-canvas-hover";
  var SELECTED = "data-wraps-canvas-selected";
  var hovered = null;
  var PARENT = ${literal(parentOrigin)};
  function post(message) { window.parent.postMessage(message, PARENT); }
  function nodeOf(target) {
    var el = target instanceof Element ? target : target && target.parentElement;
    return el ? closest.call(el, "[" + NODE + "]") : null;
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
  window.addEventListener("mouseover", function (e) {
    var el = nodeOf(e.target);
    hover(el ? getAttr.call(el, NODE) : null);
  }, true);
  window.addEventListener("mouseout", function (e) {
    if (!e.relatedTarget) hover(null);
  }, true);
  window.addEventListener("click", function (e) {
    e.preventDefault();
    var el = nodeOf(e.target);
    if (el) post({ type: "wraps-canvas:select", id: getAttr.call(el, NODE) });
  }, true);
  window.addEventListener("auxclick", stop, true);
  window.addEventListener("submit", stop, true);
  window.addEventListener("keydown", function (e) {
    if ((e.metaKey || e.ctrlKey) && !e.shiftKey && (e.key === "z" || e.key === "Z")) {
      e.preventDefault();
      post({ type: "wraps-canvas:undo" });
    }
  }, true);
  window.addEventListener("message", function (e) {
    if (e.source !== window.parent) return;
    var m = e.data;
    if (!m || m.type !== "wraps-canvas:highlight") return;
    mark(SELECTED, typeof m.id === "string" ? m.id : null);
  });
  function height() {
    post({ type: "wraps-canvas:height", px: Math.ceil(docEl.call(document).scrollHeight) });
  }
  if (typeof ResizeObserver === "function") new ResizeObserver(height).observe(docEl.call(document));
  window.addEventListener("load", height);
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
 * delivered to another page the frame is moved under.
 */
export const canvasScriptSource = script;

/** The render route's html with the canvas style and script added before `</body>`. */
export function withCanvasScript(html: string, parentOrigin: string): string {
  const injected = `<style>${STYLE}</style><script>${script(parentOrigin)}</script>`;
  const at = html.toLowerCase().lastIndexOf("</body>");
  return at === -1
    ? `${html}${injected}`
    : `${html.slice(0, at)}${injected}${html.slice(at)}`;
}
