// Clipboard HTML -> HTML the inline schema's parse rules can read. ProseMirror's parser then drops anything the
// schema has no rule for (colours, fonts, sizes, images, tables), so this only fixes what the rules would get
// wrong:
// - block boundaries: a text block holds one paragraph, so each boundary between pasted paragraphs becomes a
//   <br> (without this, ProseMirror glues the last word of one paragraph to the first of the next);
// - Google Docs styles links' inner spans with text-decoration:underline, which would add an underline mark;
// - <meta>, <style>, <script>, <title>, <link> and comments.
const BLOCK = new Set([
  "P",
  "DIV",
  "H1",
  "H2",
  "H3",
  "H4",
  "H5",
  "H6",
  "LI",
  "BLOCKQUOTE",
  "PRE",
  "TR",
  "UL",
  "OL",
  "TABLE",
  "SECTION",
  "ARTICLE",
]);

export function cleanPastedHTML(html: string): string {
  const parsed = new DOMParser().parseFromString(html, "text/html");
  for (const n of parsed.querySelectorAll("meta, style, script, title, link")) {
    n.remove();
  }
  const walker = parsed.createTreeWalker(parsed.body, NodeFilter.SHOW_COMMENT);
  const comments: Node[] = [];
  while (walker.nextNode()) {
    comments.push(walker.currentNode);
  }
  for (const c of comments) {
    c.parentNode?.removeChild(c);
  }
  for (const el of parsed.querySelectorAll<HTMLElement>("a span, a")) {
    el.style.textDecoration = "";
    el.style.textDecorationLine = "";
  }
  // A <br> after each innermost block with text, except the last.
  const withText = [...parsed.body.querySelectorAll("*")].filter(
    (el) =>
      BLOCK.has(el.tagName) &&
      ![...el.children].some((c) => BLOCK.has(c.tagName)) &&
      (el.textContent ?? "").trim().length > 0
  );
  for (const el of withText.slice(0, -1)) {
    el.after(parsed.createElement("br"));
  }
  // Serialized node by node (ProseMirror wants a string here); the document is detached, so nothing runs.
  const serializer = new XMLSerializer();
  return Array.from(parsed.body.childNodes, (n) =>
    serializer.serializeToString(n)
  ).join("");
}
