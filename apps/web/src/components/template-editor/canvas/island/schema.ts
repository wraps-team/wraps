// The island's ProseMirror schema for one text block, and runs <-> ProseMirror doc. The schema is the set the
// engine's `setInline` writes back as JSX: bold, italic, underline, strike, code, link, line break, and atoms for
// a variable, a handlebars block, a prop and a code expression. Marks that came from the template keep their
// `key` (the source element), so `setInline` keeps their exact tags. `span` and `code` can be kept or removed but
// not created.
import type {
  InlineMark,
  InlineRun,
} from "@wraps/template-engine/inline-schema";
import {
  type Mark,
  type MarkSpec,
  type NodeSpec,
  type Node as PMNode,
  Schema,
} from "prosemirror-model";

/** How a kept mark looks on the canvas (its rendered tag, style and class), so it looks the same while editing. */
export type Look = { tag?: string; style?: string; cls?: string };
export type LookFor = (m: Mark) => Look | null;

/** The link targets the island writes or accepts from a paste; the server's `isAllowedUrl` still decides. */
export function isAllowedHref(href: string | null | undefined): href is string {
  if (!href) {
    return false;
  }
  try {
    return ["http:", "https:", "mailto:"].includes(new URL(href).protocol);
  } catch {
    return false;
  }
}

const BOLD_WEIGHT = /^(bold(er)?|[6-9]\d\d)$/;
const isBold = (v: string) => BOLD_WEIGHT.test(v.trim());
const BRACES = /^\{\{\s*|\s*\}\}$/g;
const IF_BLOCK =
  /^\{\{#if\s+([\w.]+)\s*\}\}([\s\S]*?)(?:\{\{else\}\}([\s\S]*?))?\{\{\/if\}\}$/;
const INNER_VAR = /\{\{\s*([\w.]+)\s*\}\}/g;
const VARIABLE_TITLE = /^Variable /;
/** A variable `setInline` accepts as new: `{{NAME}}`, no spaces, helper or fallback. */
export const NEW_VARIABLE = /^\{\{[A-Za-z_][A-Za-z0-9_.]*\}\}$/;

function chip(kind: string, label: string, title: string) {
  return [
    "span",
    {
      "data-chip": kind,
      class: `__wraps-chip __wraps-chip-${kind}`,
      title,
      contenteditable: "false",
    },
    label,
  ] as const;
}

/** A readable label for a handlebars atom: `if name: Hi {name} | else: Hi`. */
export function hbLabel(src: string): string {
  const m = src.match(IF_BLOCK);
  if (!m) {
    return src.replace(BRACES, "");
  }
  const otherwise = m[3] == null ? "" : ` | else: ${m[3]}`;
  return `if ${m[1]}: ${(m[2] ?? "").replace(INNER_VAR, "{$1}")}${otherwise}`;
}

const lineThrough = (v: unknown) =>
  /line-through/.test(String(v)) ? null : false;
const underlined = (v: unknown) => (/underline/.test(String(v)) ? null : false);

export function makeSchema(lookFor: LookFor = () => null): Schema {
  const styled = (fallback: string) => (m: Mark) => {
    const look = lookFor(m);
    const attrs: Record<string, string> = {};
    if (look?.style) {
      attrs.style = look.style;
    }
    if (look?.cls) {
      attrs.class = look.cls;
    }
    if (m.attrs.key) {
      attrs["data-k"] = m.attrs.key;
    }
    if (m.type.name === "link") {
      attrs.href = m.attrs.href ?? "";
    }
    return [look?.tag ?? fallback, attrs, 0] as const;
  };
  const key = { key: { default: null } };
  const nodes: Record<string, NodeSpec> = {
    doc: { content: "inline*" },
    text: { group: "inline" },
    hard_break: {
      inline: true,
      group: "inline",
      selectable: false,
      parseDOM: [{ tag: "br" }],
      toDOM: () => ["br"],
    },
    variable: {
      inline: true,
      group: "inline",
      atom: true,
      attrs: { src: {} },
      toDOM: (n) =>
        chip(
          "var",
          String(n.attrs.src).replace(BRACES, ""),
          `Variable ${n.attrs.src}`
        ),
      // A chip copied and pasted inside the block (ProseMirror's own clipboard HTML).
      parseDOM: [
        {
          tag: "span[data-chip=var]",
          getAttrs: (d) => {
            const src = (d as HTMLElement).title.replace(VARIABLE_TITLE, "");
            return NEW_VARIABLE.test(src) ? { src } : false;
          },
        },
      ],
    },
    hb: {
      inline: true,
      group: "inline",
      atom: true,
      attrs: { src: {} },
      toDOM: (n) => chip("hb", hbLabel(n.attrs.src), n.attrs.src),
    },
    ref: {
      inline: true,
      group: "inline",
      atom: true,
      attrs: { src: {} },
      toDOM: (n) => chip("ref", `{${n.attrs.src}}`, `Prop ${n.attrs.src}`),
    },
    code_atom: {
      inline: true,
      group: "inline",
      atom: true,
      attrs: { src: {} },
      toDOM: (n) => chip("code", "code", n.attrs.src),
    },
  };
  // Order is nesting order when ProseMirror draws marks: link outermost, code innermost.
  const marks: Record<string, MarkSpec> = {
    link: {
      attrs: { href: { default: "" }, hrefExpr: { default: null }, ...key },
      inclusive: false,
      parseDOM: [
        {
          tag: "a[href]",
          // A pasted link keeps its target only when it is http, https or mailto.
          getAttrs: (d) => {
            const href = (d as HTMLElement).getAttribute("href");
            return isAllowedHref(href) ? { href } : false;
          },
        },
      ],
      toDOM: styled("a"),
    },
    span: { attrs: key, toDOM: styled("span") },
    bold: {
      attrs: key,
      parseDOM: [
        { tag: "strong" },
        // Google Docs wraps the whole clipboard in <b style="font-weight:normal">
        {
          tag: "b",
          getAttrs: (d) => {
            const w = (d as HTMLElement).style.fontWeight;
            return w === "normal" || w === "400" ? false : null;
          },
        },
        {
          style: "font-weight",
          getAttrs: (v) => (isBold(String(v)) ? null : false),
        },
      ],
      toDOM: styled("strong"),
    },
    italic: {
      attrs: key,
      parseDOM: [{ tag: "em" }, { tag: "i" }, { style: "font-style=italic" }],
      toDOM: styled("em"),
    },
    underline: {
      attrs: key,
      parseDOM: [
        { tag: "u" },
        { style: "text-decoration", getAttrs: underlined },
        { style: "text-decoration-line", getAttrs: underlined },
      ],
      toDOM: styled("u"),
    },
    strike: {
      attrs: key,
      parseDOM: [
        { tag: "s" },
        { tag: "del" },
        { tag: "strike" },
        { style: "text-decoration", getAttrs: lineThrough },
        { style: "text-decoration-line", getAttrs: lineThrough },
      ],
      toDOM: styled("s"),
    },
    code: { attrs: key, toDOM: styled("code") },
  };
  return new Schema({ nodes, marks });
}

export function runsToDoc(schema: Schema, runs: InlineRun[]): PMNode {
  const out: PMNode[] = [];
  for (const r of runs) {
    const marks = r.marks.map((m) => {
      const type = schema.marks[m.type];
      if (!type) {
        throw new Error(`no mark ${m.type}`);
      }
      return type.create({
        key: m.key ?? null,
        ...(m.type === "link"
          ? { href: m.href ?? "", hrefExpr: m.hrefExpr ?? null }
          : {}),
      });
    });
    if (r.type === "text") {
      if (r.text) {
        out.push(schema.text(r.text, marks));
      }
    } else if (r.type === "br") {
      out.push(schema.nodes.hard_break.create(null, null, marks));
    } else {
      const node =
        r.type === "code"
          ? "code_atom"
          : r.type === "var"
            ? "variable"
            : r.type;
      out.push(schema.nodes[node].create({ src: r.src }, null, marks));
    }
  }
  return schema.nodes.doc.create(null, out);
}

const ATOMS: Record<string, InlineRun["type"]> = {
  hard_break: "br",
  variable: "var",
  hb: "hb",
  ref: "ref",
  code_atom: "code",
};

/** The engine's mark order (`MARK_TYPES`), its last tie-break when it nests marks; a test pins the two together. */
export const MARK_RANK: readonly InlineMark["type"][] = [
  "link",
  "span",
  "bold",
  "italic",
  "underline",
  "strike",
  "code",
];

const markId = (m: InlineMark) =>
  `${m.type}|${m.key ?? ""}|${m.href ?? ""}|${m.hrefExpr ?? ""}`;

/**
 * Each kept mark's nesting in the read (the number of marks outside it), from the runs the engine gave: ProseMirror
 * sorts a node's marks by schema order, so the read's outer-to-inner order is lost once the runs become a doc.
 */
export function depthHints(runs: InlineRun[]): Map<string, number> {
  const hints = new Map<string, number>();
  for (const r of runs) {
    r.marks.forEach((m, i) => {
      if (m.key) {
        hints.set(m.key, Math.max(hints.get(m.key) ?? 0, i));
      }
    });
  }
  return hints;
}

/**
 * Puts each run's marks in the order `setInline` writes them back as JSX, outermost first, because it compares the
 * runs it re-reads with the ones it was given, order included. It nests the way the engine does: from each run, the
 * mark that reaches furthest is outermost; ties go to the kept mark nearer the top (`depthHints`), then to new marks,
 * then to `MARK_RANK`.
 */
export function canonicalMarks(
  runs: InlineRun[],
  hints: ReadonlyMap<string, number>
): InlineRun[] {
  const out: InlineMark[][] = runs.map(() => []);
  const rank = (m: InlineMark) => MARK_RANK.indexOf(m.type);
  const depth = (m: InlineMark) =>
    m.key
      ? (hints.get(m.key) ?? Number.MAX_SAFE_INTEGER - 1)
      : Number.MAX_SAFE_INTEGER;
  const build = (
    lo: number,
    hi: number,
    active: Set<string>,
    stack: InlineMark[]
  ) => {
    let i = lo;
    while (i < hi) {
      const rest = (runs[i] as InlineRun).marks.filter(
        (m) => !active.has(markId(m))
      );
      if (rest.length === 0) {
        out[i] = stack;
        i++;
        continue;
      }
      const reach = (m: InlineMark) => {
        let j = i;
        while (
          j < hi &&
          (runs[j] as InlineRun).marks.some((x) => markId(x) === markId(m))
        ) {
          j++;
        }
        return j;
      };
      const [best] = rest
        .map((m) => ({ m, end: reach(m) }))
        .sort(
          (a, b) =>
            b.end - a.end || depth(a.m) - depth(b.m) || rank(a.m) - rank(b.m)
        );
      if (!best) {
        return;
      }
      build(i, best.end, new Set([...active, markId(best.m)]), [
        ...stack,
        best.m,
      ]);
      i = best.end;
    }
  };
  build(0, runs.length, new Set(), []);
  return runs.map((r, i) => ({ ...r, marks: out[i] as InlineMark[] }));
}

/** The doc's runs, marks in `setInline`'s order (see `canonicalMarks`; `hints` from the read's runs). */
export function docToRuns(
  doc: PMNode,
  hints: ReadonlyMap<string, number> = new Map()
): InlineRun[] {
  return canonicalMarks(docRuns(doc), hints);
}

function docRuns(doc: PMNode): InlineRun[] {
  const runs: InlineRun[] = [];
  doc.forEach((n) => {
    const marks: InlineMark[] = n.marks.map((m) => {
      const o: InlineMark = { type: m.type.name as InlineMark["type"] };
      if (m.attrs.key) {
        o.key = m.attrs.key;
      }
      if (m.type.name === "link") {
        if (m.attrs.hrefExpr != null) {
          o.hrefExpr = m.attrs.hrefExpr;
        } else {
          o.href = m.attrs.href;
        }
      }
      return o;
    });
    if (n.isText) {
      runs.push({ type: "text", text: n.text ?? "", marks });
      return;
    }
    const type = ATOMS[n.type.name];
    if (type === "br") {
      runs.push({ type: "br", marks });
    } else if (type) {
      runs.push({ type, src: n.attrs.src, marks } as InlineRun);
    }
  });
  return runs;
}
