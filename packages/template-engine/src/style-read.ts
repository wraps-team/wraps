// An element's current value for a style key, looked up in the order `setStyle` writes in
// (`styleOutcome` in apply.ts: change one, change the other).
// Browser code imports this through `./style-read`, so it imports only `./tailwind-style`.

import { classTokenOf, TAILWIND_STYLE_KEYS } from "./tailwind-style";

/** An element's props: the engine's `DocProp[]`, and the tree's as JSON. */
export type StyleProps = ReadonlyArray<{
  name: string;
  kind: string;
  value?: unknown;
  entries?: ReadonlyArray<{ key: string; kind: string; value?: unknown }>;
}>;

export type StyleRead =
  /** Nothing sets the key, or its inline entry is `null` or `undefined` (even beside a class token). */
  | { kind: "unset" }
  | { kind: "value"; value: string; from: "inline" | "class" }
  /** A named Tailwind token with no CSS value here (`p-4`, `text-red-500`, `font-bold`). */
  | { kind: "token"; token: string }
  /**
   * A `style` that isn't an object literal, a non-literal entry, or a literal
   * entry other than text, a number, `null` or `undefined`.
   */
  | { kind: "code"; reason: string };

/** A class token's CSS value: what is inside `x-[...]`, or the word of a text alignment. */
function readToken(key: string, token: string): StyleRead {
  const open = token.indexOf("[");
  if (open !== -1) {
    const value = token.slice(open + 1, -1).replaceAll("_", " ");
    return { kind: "value", value, from: "class" };
  }
  if (key === "textAlign") {
    const value = token.slice("text-".length);
    return { kind: "value", value, from: "class" };
  }
  return { kind: "token", token };
}

/**
 * An inline literal. A template can hold any literal here, objects that can't be
 * turned into a string included.
 */
function readLiteral(key: string, value: unknown): StyleRead {
  if (typeof value === "string" || typeof value === "number") {
    return { kind: "value", value: String(value), from: "inline" };
  }
  // JSON drops an `undefined` value, so it reads like `null`.
  if (value === null || value === undefined) {
    return { kind: "unset" };
  }
  return {
    kind: "code",
    reason: `style.${key} isn't text or a number; edit it as code`,
  };
}

export function readStyle(props: StyleProps, key: string): StyleRead {
  const style = props.find((p) => p.name === "style");
  if (style && style.kind !== "style") {
    return {
      kind: "code",
      reason: "style is not an object literal; edit it as code",
    };
  }
  const entry = style?.entries?.find((e) => e.key === key);
  if (entry) {
    return entry.kind === "literal"
      ? readLiteral(key, entry.value)
      : {
          kind: "code",
          reason: `style.${key} is ${entry.kind}, not a literal; edit it as code`,
        };
  }
  const cls = props.find((p) => p.name === "className");
  const token =
    cls?.kind === "literal" && typeof cls.value === "string"
      ? classTokenOf(key, cls.value)
      : null;
  return token === null ? { kind: "unset" } : readToken(key, token);
}

/** `readStyle` for every key `setStyle` can rewrite as a Tailwind token. */
export function readStyles(props: StyleProps): Record<string, StyleRead> {
  return Object.fromEntries(
    TAILWIND_STYLE_KEYS.map((key) => [key, readStyle(props, key)])
  );
}
