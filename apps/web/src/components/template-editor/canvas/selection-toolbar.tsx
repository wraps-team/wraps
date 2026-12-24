"use client";

// The toolbar over the selected block: align, move, duplicate and delete. It
// is drawn in the dashboard, over the frame, so every write starts from a
// press here; the frame only says where the block is.

import { Separator } from "@wraps/ui/components/ui/separator";
import {
  AlignCenter,
  AlignLeft,
  AlignRight,
  ArrowDown,
  ArrowUp,
  Copy,
  Trash2,
} from "lucide-react";
import {
  type CSSProperties,
  type FocusEvent,
  type KeyboardEvent,
  type MouseEvent,
  type RefObject,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { Button } from "@/components/ui/button";
import {
  type AlignValue,
  alignEdit,
  alignHint,
  alignRead,
  LIBRARY_STYLES,
} from "./alignment";
import {
  canDuplicate,
  canMove,
  duplicateEdit,
  moveEdit,
  removeEdit,
  selectedEdit,
} from "./block-edits";
import {
  type CanvasNode,
  type CanvasTree,
  pathOf,
  takesStyle,
} from "./canvas-api";
import type { BlockRect } from "./canvas-frame";
import { nodeById } from "./insert-items";
import { useRequested } from "./inspector-fields";
import { pinned } from "./outline-model";
import type { EditBuilder, EditOptions } from "./use-canvas-editor";

/** Presses ignored after the toolbar appears or moves, so it can't slide under one. */
const GUARD_MS = 300;
const TOOLBAR = '[role="toolbar"][aria-label="Block actions"]';
const INSERT_MENU = '[aria-label="Insert block"]';
const PANE = '[data-slot="canvas-pane"]';

const ALIGNMENTS = [
  { value: "left", name: "Align left", Icon: AlignLeft },
  { value: "center", name: "Align center", Icon: AlignCenter },
  { value: "right", name: "Align right", Icon: AlignRight },
] as const;

type Edit = (build: EditBuilder, options?: EditOptions) => Promise<boolean>;

/** What a toolbar button takes from the toolbar; `index` is its place in it. */
type Item = (
  index: number,
  off: boolean,
  run: () => void
) => ReturnType<typeof itemProps>;

function itemProps({
  off,
  tabbable,
  onClick,
  onFocus,
}: {
  off: boolean;
  tabbable: boolean;
  onClick: (e: MouseEvent) => void;
  onFocus: () => void;
}) {
  return {
    // Never `disabled`: an item that goes off while it has focus keeps it.
    "aria-disabled": off || undefined,
    className:
      "size-7 aria-disabled:cursor-default aria-disabled:opacity-50 aria-disabled:hover:bg-transparent",
    onClick,
    onFocus,
    size: "icon-sm",
    tabIndex: tabbable ? 0 : -1,
    type: "button",
    variant: "ghost",
  } as const;
}

/**
 * Ignores the pointer for `GUARD_MS` after `place` changes. A key's click has
 * no `detail`, so keys are never ignored.
 */
function usePressGuard(place: string | null) {
  const until = useRef(0);
  const early = useRef(false);
  useLayoutEffect(() => {
    if (place !== null) {
      until.current = performance.now() + GUARD_MS;
    }
  }, [place]);
  return {
    onPointerDownCapture: () => {
      early.current = performance.now() < until.current;
    },
    swallows: (e: MouseEvent) => e.detail > 0 && early.current,
  };
}

/**
 * The toolbar goes away while the preview catches up, which would drop its
 * focus to the page. Focus goes back to the same item once it returns, or to
 * the canvas when the selection is gone, but only if nothing else took it. The
 * item is scrolled into view, unless the person has scrolled the canvas since
 * they last pressed something in the toolbar or the insert menu.
 */
function useKeptFocus({
  toolbar,
  shown,
  cleared,
  picked,
  focusFrame,
}: {
  toolbar: RefObject<HTMLDivElement | null>;
  shown: boolean;
  /** Nothing is selected, so the toolbar won't come back for this block. */
  cleared: boolean;
  /** A block was picked in the insert menu, which sends focus to the outline. */
  picked: boolean;
  focusFrame: () => void;
}) {
  const within = useRef(false);
  /** It went away with focus, which is still to be given back. */
  const owed = useRef(false);
  /** The canvas pane, kept for while the toolbar is away. */
  const pane = useRef<Element | null>(null);
  /** The pane's scroll at the person's last press here. */
  const mark = useRef<number | null>(null);

  useLayoutEffect(() => {
    if (shown) {
      pane.current = toolbar.current?.closest(PANE) ?? null;
    }
  }, [shown, toolbar]);

  useLayoutEffect(() => {
    if (!shown && within.current) {
      within.current = false;
      owed.current = true;
    }
  }, [shown]);
  useLayoutEffect(() => {
    if (picked) {
      owed.current = false;
    }
  }, [picked]);
  useEffect(() => {
    const here = ({ target }: Event) =>
      target instanceof Element &&
      target.closest(`${TOOLBAR},${INSERT_MENU}`) !== null;
    const elsewhere = (e: Event) => {
      if (!here(e)) {
        owed.current = false;
      }
    };
    // Not on focus: giving it back would count as the person's own press.
    const acted = (e: Event) => {
      if (here(e)) {
        mark.current = pane.current?.scrollTop ?? null;
      }
    };
    const listeners = [
      ["focusin", elsewhere],
      ["pointerdown", elsewhere],
      ["pointerdown", acted],
      ["keydown", acted],
    ] as const;
    for (const [type, listener] of listeners) {
      document.addEventListener(type, listener, true);
    }
    return () => {
      for (const [type, listener] of listeners) {
        document.removeEventListener(type, listener, true);
      }
    };
  }, []);
  // Deferred: Firefox ignores `focus()` on a frame while a key is being handled.
  useEffect(() => {
    if (!(shown || cleared)) {
      return;
    }
    const timer = window.setTimeout(() => {
      if (!owed.current) {
        return;
      }
      owed.current = false;
      const now = document.activeElement;
      // The insert menu may still hold focus while it closes.
      if (now && now !== document.body && !now.closest(INSERT_MENU)) {
        return;
      }
      if (shown) {
        const scrolled =
          mark.current !== null && pane.current?.scrollTop !== mark.current;
        toolbar.current
          ?.querySelector<HTMLElement>('[tabindex="0"]')
          ?.focus({ preventScroll: scrolled });
      } else {
        focusFrame();
      }
    });
    return () => window.clearTimeout(timer);
  }, [shown, cleared, toolbar, focusFrame]);

  return {
    onFocus: () => {
      within.current = true;
    },
    onBlur: (e: FocusEvent) => {
      const next = e.relatedTarget;
      const kept =
        next instanceof Element &&
        (e.currentTarget.contains(next) || next.closest(INSERT_MENU));
      within.current = !!kept;
    },
  };
}

/** Where focus goes for an arrow, Home or End among `count` items. */
const STEPS: Record<string, (at: number, count: number) => number> = {
  ArrowLeft: (at, count) => (at - 1 + count) % count,
  ArrowRight: (at, count) => (at + 1) % count,
  Home: () => 0,
  End: (_at, count) => count - 1,
};

function AlignItems({
  tree,
  node,
  edit,
  locked,
  item,
}: {
  tree: CanvasTree;
  node: CanvasNode;
  edit: Edit;
  locked: boolean;
  item: Item;
}) {
  const read = alignRead(tree, node);
  const off = !takesStyle(node) || read.disabled;
  const hint =
    node.kind === "libraryComponent" ? LIBRARY_STYLES : alignHint(tree, node);
  const [pressed, request] = useRequested<AlignValue | "">(
    off ? "" : read.pressed,
    (value) => edit(selectedEdit(alignEdit(value as AlignValue)))
  );
  return (
    // biome-ignore lint/a11y/useSemanticElements: a group of toolbar buttons, not form fields
    <div
      aria-description={hint ?? undefined}
      aria-label="Align"
      className="flex gap-0.5"
      role="group"
    >
      {ALIGNMENTS.map(({ value, name, Icon }, index) => (
        <Button
          aria-label={name}
          aria-pressed={pressed === value}
          key={value}
          title={hint ? `${name}. ${hint}` : name}
          {...item(index, off || locked, () => {
            request(value);
          })}
        >
          <Icon />
        </Button>
      ))}
    </div>
  );
}

type SelectionToolbarProps = {
  /** The selected block's place in the frame, while it is known. */
  block: BlockRect | null;
  tree: CanvasTree;
  selectedId: string | null;
  edit: Edit;
  /** A structural edit or an undo is out: the toolbar stays, off. */
  locked: boolean;
  /** A text edit or the insert menu has the block. */
  hidden: boolean;
  /** The insert menu closed on a pick. */
  picked: boolean;
  focusFrame: () => void;
};

/**
 * Sits above the selected block, left edges aligned, and inside the frame's
 * width. It is positioned in the frame's wrapper, so it scrolls with the email.
 * One tab stop; the arrows, Home and End move within it.
 */
export function SelectionToolbar({
  block,
  tree,
  selectedId,
  edit,
  locked,
  hidden,
  picked,
  focusFrame,
}: SelectionToolbarProps) {
  const toolbar = useRef<HTMLDivElement>(null);
  const [active, setActive] = useState(0);
  const node = nodeById(tree, selectedId);
  const target = node && !pinned(tree, node.id) ? node : null;
  const shown = target !== null && block !== null && !hidden;
  const press = usePressGuard(shown ? `${block.x} ${block.y}` : null);
  const focus = useKeptFocus({
    toolbar,
    shown,
    cleared: selectedId === null,
    picked,
    focusFrame,
  });

  if (!(target && block && shown)) {
    return null;
  }

  const item: Item = (index, off, run) =>
    itemProps({
      off,
      tabbable: index === active,
      onFocus: () => setActive(index),
      onClick: (e) => {
        if (!(off || press.swallows(e))) {
          run();
        }
      },
    });
  const structural = (make: Parameters<typeof selectedEdit>[0]) => () => {
    edit(selectedEdit(make), { structural: true });
  };

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === "Escape") {
      e.preventDefault();
      window.setTimeout(() => {
        if (toolbar.current?.contains(document.activeElement)) {
          focusFrame();
        }
      });
      return;
    }
    const step = STEPS[e.key];
    if (!step || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) {
      return;
    }
    const items = [...e.currentTarget.querySelectorAll("button")];
    const at = items.indexOf(document.activeElement as HTMLButtonElement);
    if (at !== -1) {
      e.preventDefault();
      items[step(at, items.length)]?.focus();
    }
  };

  return (
    // A rail across the frame, which takes no pointer, 6px above the block to
    // clear its outline. The spacer shrinks so the toolbar never runs past the
    // right edge.
    <div
      className="pointer-events-none absolute inset-x-0 bottom-[calc(100%-var(--block-y)+6px)] z-10 flex"
      style={
        {
          "--block-x": `${block.x}px`,
          "--block-y": `${block.y}px`,
        } as CSSProperties
      }
    >
      <span className="shrink grow-0 basis-(--block-x)" />
      {/* biome-ignore lint/a11y/noNoninteractiveElementInteractions: a toolbar handles the keys that move between its own buttons */}
      <div
        aria-label="Block actions"
        aria-orientation="horizontal"
        className="pointer-events-auto flex shrink-0 items-center gap-0.5 rounded-lg border bg-popover p-0.5 text-popover-foreground shadow-md"
        onKeyDown={onKeyDown}
        onPointerDownCapture={press.onPointerDownCapture}
        ref={toolbar}
        role="toolbar"
        {...focus}
      >
        <AlignItems
          edit={edit}
          item={item}
          // A request still out belongs to the block it was made on.
          key={pathOf(target.id)}
          locked={locked}
          node={target}
          tree={tree}
        />
        <Separator className="mx-0.5 h-5" orientation="vertical" />
        <Button
          aria-label="Move up"
          title="Move up"
          {...item(
            3,
            locked || !canMove(tree, target, -1),
            structural(moveEdit(-1))
          )}
        >
          <ArrowUp />
        </Button>
        <Button
          aria-label="Move down"
          title="Move down"
          {...item(
            4,
            locked || !canMove(tree, target, 1),
            structural(moveEdit(1))
          )}
        >
          <ArrowDown />
        </Button>
        <Separator className="mx-0.5 h-5" orientation="vertical" />
        <Button
          aria-label="Duplicate"
          title="Duplicate"
          {...item(
            5,
            locked || !canDuplicate(tree, target),
            structural(duplicateEdit())
          )}
        >
          <Copy />
        </Button>
        <Button
          aria-label="Delete"
          title="Delete"
          {...item(6, locked, structural(removeEdit()))}
        >
          <Trash2 />
        </Button>
      </div>
    </div>
  );
}
