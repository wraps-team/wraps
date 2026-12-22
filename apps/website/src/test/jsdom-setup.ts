// jsdom has no Web Animations API, top layer or Popover API. UI SDK parts ask an
// element for its animations and open as `popover="manual"` elements, which
// jsdom's UA sheet keeps hidden. These stubs only make that markup visible and
// let `CSS.supports` answer "no"; layering and inertness are checked in a real
// browser. Focus, Escape and keyboard behaviour are real jsdom behaviour.
if (typeof document !== "undefined") {
  if (!Element.prototype.getAnimations) {
    Element.prototype.getAnimations = () => [];
  }
  const holder = globalThis as unknown as {
    CSS?: { supports?: () => boolean };
  };
  holder.CSS ??= {};
  holder.CSS.supports ??= () => false;
  Object.defineProperty(HTMLElement.prototype, "popover", {
    get: () => null,
    set(this: HTMLElement, value: string) {
      this.setAttribute("popover", value);
    },
    configurable: true,
  });
  const popoverMethods = {
    showPopover(this: HTMLElement) {
      this.style.display = "block";
    },
    hidePopover(this: HTMLElement) {
      this.style.removeProperty("display");
    },
    togglePopover(this: HTMLElement) {
      this.style.display = this.style.display === "block" ? "" : "block";
    },
  };
  for (const [method, value] of Object.entries(popoverMethods)) {
    if (!(method in HTMLElement.prototype)) {
      Object.defineProperty(HTMLElement.prototype, method, {
        value,
        configurable: true,
      });
    }
  }
}
