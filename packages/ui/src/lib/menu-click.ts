import type { MouseEvent } from "react";

/**
 * Keeps a click inside a menu popup from reaching what the menu sits in, such
 * as a clickable table row or card. React bubbles it there through the
 * component tree, so without this, choosing "Edit" in a row menu also runs
 * the row's own click handler.
 *
 * One click passes: a link item whose own handler already cancelled it, the
 * way Next's `<Link>` does to route on the client. UI SDK then runs the item
 * from its `linkClick` listener on `window`, and stopping the click would keep
 * it from getting there, so the menu would stay open. That click still reaches
 * the ancestors, as every menu click did with Radix.
 */
export function stopMenuClick(event: MouseEvent): void {
  const linkCancelled =
    event.defaultPrevented &&
    event.target instanceof Element &&
    event.target.closest("a[href]") !== null;
  if (!linkCancelled) {
    event.stopPropagation();
  }
}
