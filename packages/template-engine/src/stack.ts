// "Stack on phones": the two classes that stack a Row's Columns at 480px and
// narrower, and when a template can take them. The engine and the dashboard's
// browser code (through `./stack`) both read this, so it imports nothing and
// takes plain data.

const BLOCK = "max-[480px]:block";
/** `w-auto`, not `w-full`: a padded column would overflow. */
export const STACK_WIDTH_CLASS = "max-[480px]:w-auto";
const PAIR: readonly string[] = [BLOCK, STACK_WIDTH_CLASS];
/** What a stacked Column's `className` holds, beside its own classes. */
export const STACK_CLASS_NAME = PAIR.join(" ");

/**
 * A node of a template's tree. A React Email element must be given
 * `origin: "react-email"` only when it is imported under its own name, where
 * the caller can tell.
 */
export type StackNode = {
  kind: string;
  tag?: string;
  origin?: string;
  /** A text node's text. */
  value?: string;
  /** A code node's source. */
  source?: unknown;
  props?: ReadonlyArray<{
    name: string;
    kind: string;
    value?: unknown;
    entries?: ReadonlyArray<{ key: string }>;
  }>;
};

/** Why a place can't take the classes. */
export type PlaceProblem = "code" | "no-tailwind" | "head-outside" | "no-head";

export type PlaceAnswer = { ok: true } | { ok: false; reason: PlaceProblem };

const ELEMENT_ORIGINS = new Set(["react-email", "html", "fragment"]);
/** A React Email element, an HTML tag or a fragment. */
const isElement = (n: StackNode) =>
  n.kind === "element" && ELEMENT_ORIGINS.has(n.origin ?? "");
const isEmail = (n: StackNode, tag: string) =>
  n.kind === "element" && n.origin === "react-email" && n.tag === tag;
const HEAD_IN_SOURCE = /<Head[\s/>]/;

/**
 * The `<Head>`s under `node`: `counts` when one is there through elements
 * only, `blocked` when the only ones are behind something else.
 */
function headUnder<N extends StackNode>(
  node: N,
  childrenOf: (n: N) => readonly N[],
  through = true
): "counts" | "blocked" | "none" {
  let found: "blocked" | "none" = "none";
  for (const child of childrenOf(node)) {
    if (isEmail(child, "Head")) {
      if (through) {
        return "counts";
      }
      found = "blocked";
    }
    if (
      child.kind === "code" &&
      typeof child.source === "string" &&
      HEAD_IN_SOURCE.test(child.source)
    ) {
      found = "blocked";
    }
    const below = headUnder(child, childrenOf, through && isElement(child));
    if (below === "counts") {
      return "counts";
    }
    if (below === "blocked") {
      found = "blocked";
    }
  }
  return found;
}

/**
 * Whether Columns here can take the classes: the nearest `<Tailwind>` must hold
 * a `<Head>`, or the render refuses them. `ancestors` runs from the parent up
 * to the root.
 */
export function placeCanStack<N extends StackNode>(
  ancestors: readonly N[],
  childrenOf: (n: N) => readonly N[]
): PlaceAnswer {
  const no = (reason: PlaceProblem): PlaceAnswer => ({ ok: false, reason });
  const inCode = ancestors.some((n) => !isElement(n));
  const at = ancestors.findIndex((n) => isEmail(n, "Tailwind"));
  const tailwind = ancestors[at];
  const root = ancestors.at(-1);
  if (!(tailwind && root)) {
    return no(inCode ? "code" : "no-tailwind");
  }
  if (!ancestors.slice(0, at).every(isElement)) {
    return no("code");
  }
  const head = headUnder(tailwind, childrenOf);
  if (head === "counts") {
    return { ok: true };
  }
  if (inCode || head === "blocked") {
    return no("code");
  }
  return no(
    headUnder(root, childrenOf, false) === "none" ? "no-head" : "head-outside"
  );
}

const SPACES = /\s+/;
/** JSX whitespace: a non-breaking space is content. */
const ASCII_SPACE = /^[ \t\r\n]*$/;
/** The Tailwind utilities that set `display`. */
const DISPLAY =
  /^(?:hidden|block|inline|inline-block|flex|inline-flex|grid|inline-grid|table|inline-table|table-(?:caption|cell|column|column-group|footer-group|header-group|row-group|row)|flow-root|contents|list-item|line-clamp-(?!none$).+)$/;
const DISPLAY_PROPERTY = /(?:^|:)!?\[display:/;
const BANGS = /^!|!$/g;

const classNameOf = (n: StackNode) => {
  const prop = n.props?.find((p) => p.name === "className");
  return prop?.kind === "literal" && typeof prop.value === "string"
    ? prop.value
    : "";
};
const tokens = (className: string) => className.split(SPACES).filter(Boolean);

/** Whether the class hides or shows its element, which stacking would override. */
function setsDisplay(token: string): boolean {
  if (token === BLOCK) {
    return false;
  }
  const utility = token.slice(token.lastIndexOf(":") + 1);
  return (
    DISPLAY_PROPERTY.test(token) || DISPLAY.test(utility.replace(BANGS, ""))
  );
}

/** A `<Column>` whose classes and styles can be read, none of them setting `display`. */
function isPlainColumn(n: StackNode): boolean {
  if (!isEmail(n, "Column")) {
    return false;
  }
  return (n.props ?? []).every((p) => {
    switch (p.name) {
      case "...":
        return false;
      case "className":
        return (
          p.kind === "literal" &&
          typeof p.value === "string" &&
          !tokens(p.value).some(setsDisplay)
        );
      case "style":
        return (
          p.kind === "style" &&
          !(p.entries ?? []).some(
            // A spread, a computed key, or `display` itself.
            (e) => e.key === "..." || e.key === "?" || e.key === "display"
          )
        );
      default:
        return true;
    }
  });
}

/** Whether a Row's children can all take the classes without showing a hidden one. */
export function columnsCanStack(
  children: readonly StackNode[]
): { ok: true } | { ok: false; reason: "code" } {
  const ok = children.every(
    (n) =>
      (n.kind === "text" && ASCII_SPACE.test(n.value ?? "")) || isPlainColumn(n)
  );
  return ok ? { ok: true } : { ok: false, reason: "code" };
}

/** `on` when every Column has both classes, `off` when none has either. */
export function stackState(
  columns: readonly StackNode[]
): "on" | "off" | "mixed" {
  const has = columns.map((column) => {
    const own = tokens(classNameOf(column));
    return PAIR.filter((c) => own.includes(c)).length;
  });
  if (has.every((n) => n === 0)) {
    return "off";
  }
  return has.every((n) => n === PAIR.length) ? "on" : "mixed";
}

/** `className` with whichever of the pair it is missing added at the end. */
export function withStack(className: string): string {
  const own = tokens(className);
  return [...own, ...PAIR.filter((c) => !own.includes(c))].join(" ");
}

/** `className` without the pair; every other class keeps its place. */
export function withoutStack(className: string): string {
  return tokens(className)
    .filter((c) => !PAIR.includes(c))
    .join(" ");
}
