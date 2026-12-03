/**
 * A template and the library files it can import, keyed by path relative to
 * the CLI's `wraps/` directory (`templates/welcome.tsx`,
 * `templates/_components/footer.tsx`, `brand.ts`). `entry` is one of the keys.
 */
export type ModuleSet = {
  entry: string;
  files: Record<string, string>;
};

/** A half-open `[start, end)` character range in a file's source. */
export type SourceRange = readonly [number, number];

export type NodeKind =
  | "element"
  | "libraryComponent"
  | "text"
  | "handlebars"
  | "ref"
  | "code";

type NodeBase = {
  /** Index path from the root `return` plus a hash, e.g. `0.2.1#a1b2c3` (design §2.1). */
  id: string;
  kind: NodeKind;
  /** The node's range in the entry file, including a `{...}` container. */
  range: SourceRange;
};

export type PropValue =
  | { kind: "literal"; value: unknown }
  | { kind: "ref"; ref: string }
  | { kind: "code"; reason: string }
  | {
      kind: "style";
      entries: Array<
        | { key: string; kind: "literal"; value: unknown }
        | { key: string; kind: "ref"; ref: string }
        | { key: string; kind: "code"; reason: string }
      >;
    };

export type DocProp = { name: string } & PropValue;

export type ElementNode = NodeBase & {
  kind: "element" | "libraryComponent";
  tag: string;
  /** Where the tag comes from: React Email, a plain HTML tag, a fragment, a library file, or unknown. */
  origin: "react-email" | "html" | "fragment" | "library" | "unknown";
  /** For library components: the module-set path the component is imported from. */
  definedIn?: string;
  props: DocProp[];
  selfClosing: boolean;
  children: DocNode[];
};

export type TextNode = NodeBase & {
  kind: "text";
  value: string;
  /** `jsx` for JSX text, `braced` for a `{"string"}` expression. */
  form: "jsx" | "braced";
};

/** An inline `{{#if var}}whenSet{{else}}otherwise{{/if}}` run inside text (design §2.4). */
export type HandlebarsNode = NodeBase & {
  kind: "handlebars";
  value: string;
  form: "jsx" | "braced";
  prefix: string;
  variable: string;
  whenSet: string;
  otherwise: string;
  suffix: string;
};

/** A reference to a prop or a module constant (`{unsubscribeUrl}`, `{props.name}`). */
export type RefNode = NodeBase & { kind: "ref"; ref: string };

/** Anything outside the editable subset (design §2.3). Rendered, never edited in place. */
export type CodeNode = NodeBase & {
  kind: "code";
  reason: string;
  source: string;
};

export type DocNode =
  | ElementNode
  | TextNode
  | HandlebarsNode
  | RefNode
  | CodeNode;

export type Issue = {
  /** Node id, `preamble`, `module`, or a module-set path. */
  at: string;
  message: string;
};

export type Doc = {
  entry: string;
  /** Root of the entry's returned JSX. Null when the entry can't be parsed into a tree. */
  root: DocNode | null;
  /** Every node by id. */
  nodes: Map<string, DocNode>;
  /** Module-set paths of every file the entry imports at runtime, transitively (design §1.3). */
  libraryImports: string[];
  /** True when the template imports something outside the allowlist (design §1.1). */
  codeOnly: boolean;
  /** Why the template is code-only (each names the offending import). */
  codeOnlyReasons: string[];
  /** Code nodes and why each one is code. */
  codeNodes: Array<{ id: string; reason: string }>;
  /** Parse-level problems (no default export, no return). */
  issues: Issue[];
};
