import type { MouseEvent } from "react";

/**
 * Keeps a click inside a menu popup from reaching what the menu sits in, such
 * as a clickable table row or card. React bubbles it there through the
 * component tree, so without this, choosing "Edit" in a row menu also runs
 * the row's own click handler.
 *
 * Link items are no exception. Next's `<Link>` calls the `onClick` UI SDK
 * hands it before it cancels the click, so the item runs and closes the menu
 * before the click gets here.
 */
export function stopMenuClick(event: MouseEvent): void {
  event.stopPropagation();
}
