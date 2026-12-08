// Vocabulary: which JSX this template uses for each mark. A new mark copies the full opening tag (className,
// style) of the same mark in the same kind of block (same tag and attributes as the block being edited), so a
// link in a body paragraph looks like the other body links and not like the footer's. With no such sibling it
// takes the bare tag the template uses most (<Link> vs <a> vs <A>), then an imported library mark, then a default.
import type * as t from "@babel/types";
import type { IElement } from "../parse";
import {
  en,
  type InlineDoc,
  LIB_MARKS,
  markInfo,
  STRING_ONLY,
  st,
  tagName,
  textBlocks,
  type UMark,
} from "./analyze";

const DEFAULT_TAG: Record<string, string> = {
  bold: "strong",
  italic: "em",
  underline: "u",
  code: "code",
};
const VOCAB_TYPES = [
  "bold",
  "italic",
  "underline",
  "strike",
  "code",
  "link",
] as const;

export type VocabEntry = {
  tag: string;
  /** Attribute source, `null` where the href goes. */
  attrs: (string | null)[];
  /** The attributes `attrs` was copied from, for `propProblem`. */
  attrNodes: t.JSXAttribute[];
  lib?: boolean;
  stringOnly?: boolean;
  needsImport?: string;
  source: string;
};
type Candidate = {
  tag: string;
  attrs: (string | null)[];
  attrNodes: t.JSXAttribute[];
  lib: boolean;
  stringOnly: boolean;
  blockSig: string;
};
export type Vocab = {
  cands: Record<string, Candidate[]>;
  defaults: Record<string, VocabEntry>;
};
export type ResolvedVocab = Record<string, VocabEntry>;

// A whitespace run holding a newline becomes one space. `\s+` with a test, not `\s*\n\s*`: the latter backtracks
// over a long run of spaces from every start (quadratic).
const collapse = (s: string) =>
  s
    .replace(/\s+/g, (m) => (m.includes("\n") ? " " : m))
    .replace(/,\s*\}/g, " }")
    .replace(/\{\s+\{/g, "{{")
    .replace(/\}\s+\}/g, "}}")
    .replace(/\{\{(?! )/g, "{{ ")
    .replace(/(?<! )\}\}/g, " }}");

export const blockSigOf = (doc: InlineDoc, el: t.JSXElement) =>
  `${tagName(el.openingElement.name)} ${el.openingElement.attributes
    .map((a) => collapse(doc.file.source.slice(st(a), en(a))))
    .join(" ")}`;

/** A `style={{ ... }}` whose every entry is a plain key with a string or number literal: it names nothing in scope. */
const isLiteralStyle = (a: t.JSXAttribute) =>
  a.name.type === "JSXIdentifier" &&
  a.name.name === "style" &&
  a.value?.type === "JSXExpressionContainer" &&
  a.value.expression.type === "ObjectExpression" &&
  a.value.expression.properties.every(
    (p) =>
      p.type === "ObjectProperty" &&
      !p.computed &&
      (p.key.type === "Identifier" || p.key.type === "StringLiteral") &&
      (p.value.type === "StringLiteral" || p.value.type === "NumericLiteral")
  );

/**
 * An attribute a new mark may copy: a string, a bare flag, or an all-literal `style` object. Any other
 * expression-valued or spread attribute isn't copied (its source may name identifiers that don't exist here, and
 * it can't be checked), only the template's literal ones.
 */
const isLiteralAttr = (a: t.JSXAttribute | t.JSXSpreadAttribute) =>
  a.type === "JSXAttribute" &&
  (a.value == null ||
    a.value.type === "StringLiteral" ||
    (a.value.type === "JSXExpressionContainer" &&
      a.value.expression.type === "StringLiteral") ||
    isLiteralStyle(a));

const isHref = (a: t.JSXAttribute | t.JSXSpreadAttribute) =>
  a.type === "JSXAttribute" &&
  a.name.type === "JSXIdentifier" &&
  a.name.name === "href";

export function vocabOf(doc: InlineDoc, blocks?: IElement[]): Vocab {
  const cands: Record<string, Candidate[]> = {};
  for (const block of blocks ?? textBlocks(doc)) {
    const blk = block.ast as t.JSXElement;
    const sig = blockSigOf(doc, blk);
    const visit = (el: t.JSXElement) => {
      for (const c of el.children) {
        if (c.type !== "JSXElement") {
          continue;
        }
        const mi = markInfo(doc, c);
        if (!mi) {
          continue;
        }
        if (!mi.br && mi.type !== "span") {
          const attrs = c.openingElement.attributes
            .filter((a) => isHref(a) || isLiteralAttr(a))
            .map((a) =>
              isHref(a) ? null : collapse(doc.file.source.slice(st(a), en(a)))
            );
          const attrNodes = c.openingElement.attributes.filter(
            (a): a is t.JSXAttribute =>
              a.type === "JSXAttribute" && !isHref(a) && isLiteralAttr(a)
          );
          const list = cands[mi.type as string] ?? [];
          cands[mi.type as string] = list;
          list.push({
            tag: mi.tag,
            attrs,
            attrNodes,
            lib: !!mi.lib,
            stringOnly: !!mi.stringOnly,
            blockSig: sig,
          });
        }
        visit(c);
      }
    };
    visit(blk);
  }
  const defaults: Record<string, VocabEntry> = {};
  const imports = [...doc.file.imports.entries()];
  for (const type of VOCAB_TYPES) {
    const lib = imports.find(
      ([, v]) =>
        v.from.startsWith(".") &&
        Object.hasOwn(LIB_MARKS, v.imported) &&
        LIB_MARKS[v.imported] === type
    );
    if (lib) {
      defaults[type] = {
        tag: lib[0],
        attrs: type === "link" ? [null] : [],
        attrNodes: [],
        lib: true,
        stringOnly: STRING_ONLY.has(lib[1].imported),
        source: "library import",
      };
      continue;
    }
    if (type === "link") {
      const hasRe = doc.file.ast.program.body.some(
        (x) =>
          x.type === "ImportDeclaration" &&
          x.source.value === "@react-email/components"
      );
      const linkName = imports.find(
        ([, v]) => v.from === "@react-email/components" && v.imported === "Link"
      )?.[0];
      if (linkName) {
        defaults.link = {
          tag: linkName,
          attrs: [null],
          attrNodes: [],
          source: "default",
        };
      } else if (hasRe) {
        defaults.link = {
          tag: "Link",
          attrs: [null],
          attrNodes: [],
          needsImport: "Link",
          source: "default",
        };
      } else {
        defaults.link = {
          tag: "a",
          attrs: [null],
          attrNodes: [],
          source: "default",
        };
      }
      continue;
    }
    if (type === "strike") {
      defaults.strike = {
        tag: "span",
        attrs: ['style={{ textDecoration: "line-through" }}'],
        attrNodes: [],
        source: "default",
      };
      continue;
    }
    defaults[type] = {
      tag: DEFAULT_TAG[type] as string,
      attrs: [],
      attrNodes: [],
      source: "default",
    };
  }
  return { cands, defaults };
}

function mostCommon<T>(list: T[], keyOf: (x: T) => string): T {
  const m = new Map<string, { x: T; n: number }>();
  for (const x of list) {
    const k = keyOf(x);
    const e = m.get(k) ?? { x, n: 0 };
    e.n++;
    m.set(k, e);
  }
  return [...m.values()].sort((a, b) => b.n - a.n)[0]?.x as T;
}

/** The JSX for each mark type in a block with signature `blockSig`. */
export function resolveVocab(vocab: Vocab, blockSig: string): ResolvedVocab {
  const out: ResolvedVocab = {};
  for (const type of Object.keys(vocab.defaults)) {
    if (type === "strike") {
      // the one form the renderer allows; a template's own strike span is read, but the default is written
      out[type] = vocab.defaults[type] as VocabEntry;
      continue;
    }
    const all = vocab.cands[type] ?? [];
    const same = all.filter((c) => c.blockSig === blockSig);
    if (same.length) {
      const c = mostCommon(same, (x) => `${x.tag} ${x.attrs.join(" ")}`);
      out[type] = {
        tag: c.tag,
        attrs: c.attrs,
        attrNodes: c.attrNodes,
        lib: c.lib,
        stringOnly: c.stringOnly,
        source: "same kind of block",
      };
      continue;
    }
    if (all.length) {
      const c = mostCommon(all, (x) => x.tag);
      out[type] = {
        tag: c.tag,
        attrs: type === "link" ? [null] : [],
        attrNodes: [],
        lib: c.lib,
        stringOnly: c.stringOnly,
        source: "template (bare tag)",
      };
      continue;
    }
    out[type] = vocab.defaults[type] as VocabEntry;
  }
  return out;
}

/** The opening tag of a new mark. `href` is already a JSX attribute value (a quoted string or `{expr}`). */
export function vocabOpen(v: VocabEntry, mark: UMark, href: string): string {
  const attrs = [...v.attrs];
  if (mark.type === "link" && !attrs.includes(null)) {
    attrs.unshift(null);
  }
  const parts = attrs
    .map((a) => {
      if (a == null) {
        return mark.type === "link" ? `href=${href}` : null;
      }
      return a;
    })
    .filter((x): x is string => Boolean(x));
  return `<${v.tag}${parts.map((p) => ` ${p}`).join("")}>`;
}
