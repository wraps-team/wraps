// How `setStyle` rewrites a Tailwind token in a literal `className` instead of
// writing an inline style. One row per CSS key: the token it owns and the
// token a given value becomes. Tailwind shares prefixes between properties
// (`text-` is size, colour and align; `border-` is width and colour; `font-`
// is weight and family), so every row's `existing` regex matches only its own
// property's values and leaves the other properties' tokens alone.

/** The token for CSS key `key`, found in a class list, and what `value` writes in its place. */
export type TailwindRewrite = {
  /** Matches (globally) every token in the class list that sets this property. */
  existing: RegExp;
  /** The token that sets the property to the value. */
  token: string;
};

// A token must start the class list or follow whitespace: this skips variants
// (`md:`, `hover:`), negatives (`-mt-4`) and longer utilities (`max-w-`).
const START = "(?<![\\w:-])";
const END = "(?![\\w-])";
const HEX = "#[0-9a-fA-F]{3,8}";
const ARB = "\\[[^\\]\\s]{1,64}\\]";
const NUM = "(?:\\d{1,8}(?:\\.\\d{1,8})?|\\.\\d{1,8})";
const LENGTH_ARB = `\\[-?${NUM}(?:px|rem|em|pt|%|vw|vh)?\\]`;
const SCALE = "(?:\\d+(?:\\.5)?|px)";
// Tailwind's default palette (tailwindcss/colors); `[a-z]+` would also take
// `bg-opacity-50` and `border-spacing-10`.
const PALETTE =
  "slate|gray|zinc|neutral|stone|mauve|olive|mist|taupe|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose";
const COLOR_NAME = `(?:white|black|transparent|current|(?:${PALETTE})-\\d{2,3})`;

/** Longest class list `setStyle` rewrites a token in; a longer one gets an inline style. */
export const MAX_CLASS_LENGTH = 2048;

const SIDES: Record<string, string> = {
  Top: "t",
  Right: "r",
  Bottom: "b",
  Left: "l",
  "": "",
};

/** Tailwind class set by name: one token per row of the table. */
type Row = {
  /** The regex source for the part after the prefix, as a whole token. */
  token: string;
  /** The new token for `value`, or null when this value can't be written as one (it then goes inline). */
  make: (value: string | number) => string | null;
};

/** `_` for spaces, the way Tailwind reads an arbitrary value; null when it holds anything else odd. */
function arbitrary(value: string | number, unit: "px" | "none"): string | null {
  const text =
    typeof value === "number"
      ? Number.isFinite(value)
        ? `${value}${unit === "px" && value !== 0 ? "px" : ""}`
        : null
      : value.trim();
  if (text === null || text === "" || text.length > 64) {
    return null;
  }
  if (!/^[\w#%.+\-/,() ]+$/.test(text) || /\s{2,}/.test(text)) {
    return null;
  }
  return text.replace(/ /g, "_");
}

const keyword = (words: readonly string[]) => (v: string | number) =>
  typeof v === "string" && words.includes(v) ? v : null;

function spacing(prefix: string): Row {
  return {
    token: `${prefix}-(?:${SCALE}|auto|${ARB})`,
    make: (v) => {
      const a = arbitrary(v, "px");
      return a === null ? null : `${prefix}-[${a}]`;
    },
  };
}

function sized(prefix: string, names: string): Row {
  return {
    token: `${prefix}-(?:${names}|\\d+/\\d+|${SCALE}|${ARB})`,
    make: (v) => {
      const a = arbitrary(v, "px");
      return a === null ? null : `${prefix}-[${a}]`;
    },
  };
}

const hexOnly = (v: string | number): string | null =>
  typeof v === "string" && new RegExp(`^${HEX}$`).test(v) ? v : null;

const ROWS: Record<string, Row> = {
  padding: spacing("p"),
  margin: spacing("m"),
  fontSize: {
    token: `text-(?:xs|sm|base|lg|xl|[2-9]xl|${LENGTH_ARB})`,
    make: (v) => {
      const a = arbitrary(v, "px");
      return a === null ? null : `text-[${a}]`;
    },
  },
  fontWeight: {
    token:
      "font-(?:thin|extralight|light|normal|medium|semibold|bold|extrabold|black|\\[\\d{1,4}\\])",
    make: (v) => {
      const named = keyword([
        "thin",
        "extralight",
        "light",
        "normal",
        "medium",
        "semibold",
        "bold",
        "extrabold",
        "black",
      ])(v);
      if (named) {
        return `font-${named}`;
      }
      const n = Number(v);
      return Number.isInteger(n) && n >= 1 && n <= 1000 && String(v).trim()
        ? `font-[${n}]`
        : null;
    },
  },
  lineHeight: {
    token: `leading-(?:none|tight|snug|normal|relaxed|loose|\\d+|${ARB})`,
    make: (v) => {
      const a = arbitrary(v, "none");
      return a === null ? null : `leading-[${a}]`;
    },
  },
  borderWidth: {
    token: `border(?:-(?:0|2|4|8|${LENGTH_ARB}))?`,
    make: (v) => {
      const a = arbitrary(v, "px");
      return a === null ? null : `border-[${a}]`;
    },
  },
  borderColor: {
    token: `border-(?:\\[${HEX}\\]|${COLOR_NAME})`,
    make: (v) => {
      const hex = hexOnly(v);
      return hex === null ? null : `border-[${hex}]`;
    },
  },
  borderRadius: {
    token: `rounded(?:-(?:none|sm|md|lg|xl|2xl|3xl|full|${ARB}))?`,
    make: (v) => {
      const a = arbitrary(v, "px");
      return a === null ? null : `rounded-[${a}]`;
    },
  },
  width: sized("w", "auto|full|screen|min|max|fit"),
  maxWidth: sized(
    "max-w",
    "none|full|min|max|fit|prose|xs|sm|md|lg|xl|[2-7]xl"
  ),
  textAlign: {
    token: "text-(?:left|center|right|justify|start|end)",
    make: (v) => {
      const word = keyword(["left", "center", "right", "justify"])(v);
      return word === null ? null : `text-${word}`;
    },
  },
  color: {
    token: `text-(?:\\[${HEX}\\]|${COLOR_NAME})`,
    make: (v) => {
      const hex = hexOnly(v);
      return hex === null ? null : `text-[${hex}]`;
    },
  },
  backgroundColor: {
    token: `bg-(?:\\[${HEX}\\]|${COLOR_NAME})`,
    make: (v) => {
      const hex = hexOnly(v);
      return hex === null ? null : `bg-[${hex}]`;
    },
  },
};

for (const [side, letter] of Object.entries(SIDES)) {
  if (side) {
    ROWS[`padding${side}`] = spacing(`p${letter}`);
    ROWS[`margin${side}`] = spacing(`m${letter}`);
  }
}

/** Matches (globally) every token of the row in a class list. */
function tokensOf(row: Row): RegExp {
  return new RegExp(`${START}${row.token}${END}`, "g");
}

const rowOf = (key: string): Row | undefined =>
  Object.hasOwn(ROWS, key) ? ROWS[key] : undefined;

/**
 * The last token in `className` that sets CSS key `key`, or null when there is
 * none or the list is too long for `setStyle` to rewrite.
 */
export function classTokenOf(key: string, className: string): string | null {
  const row = rowOf(key);
  if (!row || className.length > MAX_CLASS_LENGTH) {
    return null;
  }
  return className.match(tokensOf(row))?.at(-1) ?? null;
}

/** The Tailwind rewrite for `key: value`, or null when the key has no row or the value has no token form. */
export function tailwindRewrite(
  key: string,
  value: string | number
): TailwindRewrite | null {
  const row = rowOf(key);
  if (!row) {
    return null;
  }
  const token = row.make(value);
  // The token must be one of this row's own (`text-[#fff]` is a colour, not a size).
  if (token === null || !new RegExp(`^${row.token}$`).test(token)) {
    return null;
  }
  return { existing: tokensOf(row), token };
}

/** The CSS keys `setStyle` can rewrite as a Tailwind token. */
export const TAILWIND_STYLE_KEYS: readonly string[] = Object.keys(ROWS);
