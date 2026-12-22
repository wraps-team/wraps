// The canvas tree of a real template, as `GET /editor/tree` answers it, and ops
// applied to it with the real engine.
import {
  apply,
  bundleHash,
  type ModuleSet,
  parse,
} from "@wraps/template-engine";
import { type CanvasNode, type CanvasTree, treeSchema } from "../canvas-api";

export const ENTRY = "templates/t.tsx";

const IMPORTS = `import { Body, Button, Column, Container, Head, Heading, Html, Img, Link, Preview, Row, Section, Tailwind, Text } from "@react-email/components";
`;

/**
 * A one-file template whose `<Container>` holds `jsx`, with or without
 * `<Tailwind>`; `declarations` go above the component.
 */
export function template(
  jsx: string,
  tailwind = true,
  declarations = ""
): ModuleSet {
  const inner = `<Body><Container>\n${jsx}\n</Container></Body>`;
  const body = tailwind
    ? `<Tailwind><Head />${inner}</Tailwind>`
    : `<Head />${inner}`;
  return {
    entry: ENTRY,
    files: {
      [ENTRY]: `${IMPORTS}${declarations}export default function T({ x, s }) {
  return (
<Html>${body}</Html>
  );
}
`,
    },
  };
}

export const sourceOf = (ms: ModuleSet) => ms.files[ENTRY] as string;

type DocNode = NonNullable<ReturnType<typeof parse>["root"]>;

export function canvasTree(ms: ModuleSet): CanvasTree {
  const doc = parse(ms);
  const nodes: unknown[] = [];
  const walk = (node: DocNode) => {
    const children: DocNode[] = "children" in node ? node.children : [];
    nodes.push({
      ...node,
      children: undefined,
      childIds: children.map((c) => c.id),
    });
    for (const child of children) {
      walk(child);
    }
  };
  if (doc.root) {
    walk(doc.root);
  }
  // Through JSON, as it travels.
  return treeSchema.parse(
    JSON.parse(
      JSON.stringify({
        bundleHash: bundleHash(ms),
        entry: ms.entry,
        codeOnly: doc.codeOnly,
        codeOnlyReasons: doc.codeOnlyReasons,
        codeNodes: doc.codeNodes,
        issues: doc.issues,
        rootId: doc.root?.id ?? null,
        nodes,
      })
    )
  );
}

export const applyTo = (ms: ModuleSet, ops: unknown[]) =>
  apply(ms, ops, { bundleHash: bundleHash(ms) });

/** The `nth` node with this tag, in document order. */
export function byTag(tree: CanvasTree, tag: string, nth = 0): CanvasNode {
  const hit = tree.nodes.filter((n) => n.tag === tag)[nth];
  if (!hit) {
    throw new Error(`no <${tag}> #${nth}`);
  }
  return hit;
}
