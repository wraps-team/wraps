"use client";

import { bindPersistentLayer } from "@ui-sdk/core";
import * as React from "react";

// Takes the browser's popover box off the wrapper (inset, size, margin, padding,
// border, overflow, background) so it stays out of the way and whatever it
// holds keeps its own fixed position.
const wrapperClass =
  "inset-auto m-0 size-0 overflow-visible border-0 bg-transparent p-0";

/**
 * Keeps overlays from other packages (the toaster) above an open UI SDK
 * dialog. UI SDK modals open in the browser's top layer, which covers and makes
 * inert anything rendered in the page. This wrapper joins the top layer and
 * registers as persistent, so its content shows above modals and takes presses.
 */
function AboveModals({ children }: { children: React.ReactNode }) {
  const ref = React.useRef<HTMLDivElement>(null);

  React.useEffect(() => {
    const wrapper = ref.current;
    if (!wrapper || typeof wrapper.showPopover !== "function") {
      return;
    }
    wrapper.showPopover();
    const release = bindPersistentLayer(wrapper);
    return () => {
      release();
      wrapper.hidePopover();
    };
  }, []);

  return (
    <div
      className={wrapperClass}
      data-slot="above-modals"
      popover="manual"
      ref={ref}
    >
      {children}
    </div>
  );
}

export { AboveModals };
