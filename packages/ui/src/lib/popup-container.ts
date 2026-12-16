import { useSyncExternalStore } from "react";

const subscribe = () => () => {};
const getBody = (): HTMLElement | undefined => document.body;
const getServerBody = (): HTMLElement | undefined => {
  return;
};

/**
 * The element UI SDK popup content renders into: `document.body` once the page
 * has hydrated, `undefined` on the server and during the first client render.
 *
 * UI SDK renders overlay content in place and lifts it into the top layer, so
 * content inside a form, a table cell or a button group inherits that
 * ancestor's CSS, selectors and form. Radix portaled to `<body>`; passing this
 * as `container` restores that. `undefined` while hydrating keeps the markup
 * the server rendered (a tooltip's hidden content) where it was, and it moves
 * after the first commit.
 */
function usePopupContainer(): HTMLElement | undefined {
  return useSyncExternalStore(subscribe, getBody, getServerBody);
}

export { usePopupContainer };
