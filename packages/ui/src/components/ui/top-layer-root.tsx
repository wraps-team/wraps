import { bindPersistentLayer } from "@ui-sdk/core";

let topLayerRoot: HTMLElement | null = null;

/**
 * A persistent top-layer node for the Radix Select portal that
 * open from inside a UI SDK dialog. Without it their content renders in the
 * page, under the dialog's top layer, and is inert.
 * TODO(ui-sdk): remove once Select moves to UI SDK.
 */
function getTopLayerRoot(): HTMLElement | undefined {
  if (typeof document === "undefined") {
    return undefined;
  }
  if (!topLayerRoot) {
    const root = document.createElement("div");
    root.dataset.slot = "radix-top-layer";
    root.popover = "manual";
    Object.assign(root.style, {
      inset: "auto",
      width: "0",
      height: "0",
      margin: "0",
      padding: "0",
      border: "0",
      overflow: "visible",
      background: "none",
    });
    document.body.appendChild(root);
    if (typeof root.showPopover === "function") {
      root.showPopover();
      bindPersistentLayer(root);
    }
    topLayerRoot = root;
  }
  return topLayerRoot;
}

export { getTopLayerRoot };
