import Link from "next/link";
import type { ReactNode } from "react";

/**
 * Minimal inline-link syntax for glossary and SES topic body text:
 * `[link text](/internal/path)`. Internal paths only, nothing else from
 * markdown. Anything that is not a well-formed internal link stays plain text.
 */
const LINK_PATTERN = /\[([^[\]\n]+)\]\((\/(?![/\\])[^)\s]*)\)/g;

/** Any bracket or `](` left over once the well-formed links are gone. */
const LINK_FRAGMENT = /\]\(|\[/;

export const INLINE_LINK_CLASS = "text-primary underline underline-offset-4";

export function renderInlineLinks(text: string): ReactNode {
  const nodes: ReactNode[] = [];
  let cursor = 0;
  for (const match of text.matchAll(LINK_PATTERN)) {
    const [whole, label, href] = match;
    if (match.index > cursor) {
      nodes.push(text.slice(cursor, match.index));
    }
    nodes.push(
      <Link className={INLINE_LINK_CLASS} href={href} key={match.index}>
        {label}
      </Link>
    );
    cursor = match.index + whole.length;
  }
  if (nodes.length === 0) {
    return text;
  }
  if (cursor < text.length) {
    nodes.push(text.slice(cursor));
  }
  return nodes;
}

/** `text` with each well-formed inline link reduced to its link text. */
export function inlineLinkText(text: string): string {
  return text.replace(LINK_PATTERN, "$1");
}

/** Hrefs of the well-formed inline links in `text`, in order. */
export function inlineLinkHrefs(text: string): string[] {
  return [...text.matchAll(LINK_PATTERN)].map((match) => match[2] as string);
}

/**
 * Text left after removing well-formed links that still looks like link
 * syntax (an unclosed bracket, an external URL). Empty when `text` is clean.
 */
export function malformedLinkFragment(text: string): string | null {
  const rest = text.replace(LINK_PATTERN, "");
  const bad = LINK_FRAGMENT.exec(rest);
  return bad ? rest.slice(bad.index, bad.index + 40) : null;
}
