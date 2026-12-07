// Shared by the setInline tests: a one-file module set, a line diff, and the text blocks of a template.
import { createTwoFilesPatch } from "diff";
import { apply, bundleHash, type ModuleSet } from "../src/index";
import { textBlocks } from "../src/inline/analyze";
import { parseEntry } from "../src/parse";

export const ENTRY = "templates/t.tsx";

const SITE_KIT_STUB = `export function P({ children }: { children: string }) { return <p>{children}</p>; }
export function A({ href, children }: { href: string; children: string }) { return <a href={href}>{children}</a>; }
export function Code({ children }: { children: string }) { return <code>{children}</code>; }
export function PrimaryButton({ href, children }: { href: string; children: string }) { return <a href={href}>{children}</a>; }
export function SecondaryButton({ href, children }: { href: string; children: string }) { return <a href={href}>{children}</a>; }
`;

export function moduleSetOf(source: string): ModuleSet {
  return {
    entry: ENTRY,
    files: {
      [ENTRY]: source,
      "templates/_components/site-kit.tsx": SITE_KIT_STUB,
    },
  };
}

export function diffLines(a: string, b: string) {
  if (a === b) {
    return { added: 0, removed: 0 };
  }
  const l = createTwoFilesPatch("a", "b", a, b, "", "", { context: 0 })
    .split("\n")
    .slice(4);
  return {
    added: l.filter((x) => x.startsWith("+")).length,
    removed: l.filter((x) => x.startsWith("-")).length,
  };
}

/** Ids of the template's text blocks, in source order. */
export function blockIds(ms: ModuleSet): string[] {
  return textBlocks(parseEntry(ms)).map((n) => n.id);
}

type Ops = Parameters<typeof apply>[1];

export function applyOps(ms: ModuleSet, ops: Ops) {
  return apply(ms, ops, { bundleHash: bundleHash(ms) });
}

/** Undo `result` and return the module set it gives back. */
export function undo(result: ReturnType<typeof apply>): ModuleSet {
  return apply(result.moduleSet, result.inverse, {
    bundleHash: bundleHash(result.moduleSet),
    allowInternal: true,
  }).moduleSet;
}
