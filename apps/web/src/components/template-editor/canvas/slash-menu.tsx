"use client";

import {
  CommandMenu,
  CommandMenuEmpty,
  CommandMenuInput,
  CommandMenuItem,
  CommandMenuList,
} from "@wraps/ui/components/ui/command-menu";
import { Popover, PopoverContent } from "@wraps/ui/components/ui/popover";
import { type KeyboardEvent, useEffect, useRef, useState } from "react";
import { pathOf } from "./canvas-api";
import type { SlashAnchor } from "./canvas-frame";
import { INSERT_ITEMS, insertBelowEdit, placementOf } from "./insert-items";
import { isTextField, type useCanvasEditor } from "./use-canvas-editor";

/** How long the frame has to say where the block is, once asked. */
const ANSWER_MS = 500;

/** A `/` in one of these is for it, not for the insert menu. */
const OWN_KEYS =
  '[role="dialog"],[role="listbox"],[role="menu"],[role="combobox"]';

/** The search field's row, every item, and the space around the menu. */
const MENU_ROOM = 36 + INSERT_ITEMS.length * 32 + 16;

/** How much of a block stays in view when its menu needs the rest. */
const EDGE = 8;

/** A block picked up in the outline, which takes every key until it is dropped. */
const PICKED_UP = '[role="tree"] [data-grabbed],[role="tree"] [data-dragging]';

type Canvas = ReturnType<typeof useCanvasEditor>;

type Menu = {
  anchor: SlashAnchor;
  /** `/` was pressed in the frame, which gets focus back. */
  fromFrame: boolean;
  /** `/` was pressed in the block's toolbar, which is away while the menu is open. */
  fromToolbar: boolean;
  /** Closed in a way that leaves focus to us, not by a press elsewhere. */
  back: boolean;
  /** The canvas view the dashboard's `/` was pressed in. */
  view: HTMLElement | null;
  /** A block was picked, not the menu dismissed. */
  picked: boolean;
  /** The block it opened for: a path names it only within a `layoutRev`. */
  path: string;
  layoutRev: number;
  open: boolean;
  /** Each menu starts with an empty search. */
  nth: number;
};

/** The selected block's path, when a block can be inserted beside it now. */
function insertablePath({
  tree,
  selectedId,
  textEdit,
  structuralPending,
  frame,
}: Canvas): string | null {
  if (
    !tree ||
    selectedId === null ||
    textEdit !== null ||
    structuralPending ||
    frame.stale ||
    frame.shifted ||
    !placementOf(tree, selectedId)
  ) {
    return null;
  }
  return pathOf(selectedId);
}

/** Whether the menu's block is still the selected one, with nothing else going on. */
function stillHolds(menu: Menu, canvas: Canvas): boolean {
  return (
    canvas.selectedId !== null &&
    pathOf(canvas.selectedId) === menu.path &&
    canvas.layoutRev === menu.layoutRev &&
    canvas.textEdit === null &&
    !canvas.structuralPending
  );
}

/** Whether the preview is behind the template, so no block can be placed. */
function catchingUp({ textEdit, structuralPending, frame }: Canvas): boolean {
  return (
    textEdit === null && (structuralPending || frame.stale || frame.shifted)
  );
}

/**
 * Scrolls the canvas just enough to show the block's lower edge with the menu
 * under it. The frame is as tall as the email, so the block can be anywhere.
 */
function reveal(anchor: SlashAnchor) {
  const pane = anchor
    .frame()
    ?.closest<HTMLElement>('[data-slot="canvas-pane"]');
  if (!pane) {
    return;
  }
  const { top, bottom } = pane.getBoundingClientRect();
  const edge = anchor.getBoundingClientRect().bottom;
  const lowest = Math.min(bottom, window.innerHeight) - MENU_ROOM;
  pane.scrollTop += edge - Math.max(top + EDGE, Math.min(edge, lowest));
}

/**
 * The `/` insert menu's state. It opens only for a slash the person asked
 * for: one the frame reports while focus is in it, or its answer to
 * `ask`, within `ANSWER_MS` and with focus where it was.
 */
export function useSlashMenu(canvas: Canvas) {
  const [menu, setMenu] = useState<Menu | null>(null);
  const asked = useRef<{
    from: Element | null;
    view: HTMLElement;
    timer: number;
  } | null>(null);
  const forget = () => {
    window.clearTimeout(asked.current?.timer);
    asked.current = null;
  };
  useEffect(() => () => window.clearTimeout(asked.current?.timer), []);

  /** `back`: nobody pressed elsewhere, so focus is still the menu's to return. */
  const close = (back = false) => {
    forget();
    setMenu((now) => (now?.open ? { ...now, open: false, back } : now));
  };
  // Closed for good, not hidden: it must not come back once things settle.
  if (menu?.open && !stillHolds(menu, canvas)) {
    setMenu({ ...menu, open: false, back: true });
  }

  /** A `slash` from the frame; `id` is null when its block can't be named. */
  const onSlash = (id: string | null, anchor: SlashAnchor) => {
    const active = document.activeElement;
    const fromFrame = active !== null && active === anchor.frame();
    const answered = asked.current !== null && active === asked.current.from;
    const view = asked.current?.view ?? null;
    if (!(fromFrame || answered) || menu?.open) {
      return;
    }
    if (catchingUp(canvas)) {
      canvas.waitForPreview();
      return;
    }
    const path = insertablePath(canvas);
    if (path === null || id !== canvas.selectedId) {
      return;
    }
    forget();
    reveal(anchor);
    setMenu({
      anchor,
      fromFrame,
      fromToolbar: !!active?.closest('[aria-label="Block actions"]'),
      back: false,
      view: fromFrame ? null : view,
      picked: false,
      path,
      layoutRev: canvas.layoutRev,
      open: true,
      nth: (menu?.nth ?? 0) + 1,
    });
  };
  const onSlashUnresolved = (anchor: SlashAnchor) => onSlash(null, anchor);

  /** A click on the canvas, the menu's own block included, is a press outside the menu. */
  const onSelect = (id: string) => {
    close();
    canvas.select(id);
  };

  /** `/` in the dashboard: asks the frame where the selected block is. */
  const onKeyDown = (event: KeyboardEvent<unknown>) => {
    const { key, target, currentTarget } = event;
    if (
      key !== "/" ||
      event.metaKey ||
      event.ctrlKey ||
      event.altKey ||
      event.defaultPrevented ||
      canvas.selectedId === null ||
      !(target instanceof Element) ||
      !(currentTarget instanceof HTMLElement) ||
      isTextField(target) ||
      target.closest(OWN_KEYS) ||
      currentTarget.querySelector(PICKED_UP)
    ) {
      return;
    }
    // Also when nothing opens just now: Firefox's quick find takes the key.
    event.preventDefault();
    if (catchingUp(canvas)) {
      canvas.waitForPreview();
      return;
    }
    if (insertablePath(canvas) === null) {
      return;
    }
    if (!canvas.requestSlash()) {
      // No frame has loaded to ask.
      canvas.waitForPreview();
      return;
    }
    forget();
    asked.current = {
      from: document.activeElement,
      view: currentTarget,
      timer: window.setTimeout(forget, ANSWER_MS),
    };
  };

  const pick = () => {
    forget();
    setMenu((now) => now && { ...now, open: false, picked: true, back: true });
  };

  return {
    menu,
    close,
    pick,
    onSelect,
    onSlash,
    onSlashUnresolved,
    onKeyDown,
  };
}

/**
 * Where the popup sends focus when the menu closes. Undefined is its default:
 * whatever had it before. A pick from the dashboard goes to the selected
 * block's outline row instead: the control that had focus may be off while
 * the insert is out, and the outline moves focus on to the new block's row.
 * The frame's focus is `useReturnToFrame`'s to give, and the toolbar takes its
 * own back once it returns.
 */
function returnTo(menu: Menu | null) {
  if (menu?.fromFrame) {
    return "none";
  }
  if (menu?.picked) {
    return () =>
      menu.view?.querySelector<HTMLElement>(
        '[role="tree"] [aria-selected="true"]'
      );
  }
  if (menu?.fromToolbar) {
    return "none";
  }
}

/**
 * Gives the frame focus back after Escape or a pick. Firefox ignores `focus()`
 * on a frame while the key that closed the menu is still being handled, and
 * the popup, trying at once, would move to a toolbar button instead.
 */
function useReturnToFrame(menu: Menu | null) {
  const owed = menu && !menu.open && menu.fromFrame && menu.back ? menu : null;
  useEffect(() => {
    if (!owed) {
      return;
    }
    const timer = window.setTimeout(() => {
      const now = document.activeElement;
      // Not if the person has gone on to something else in the meantime.
      if (
        !now ||
        now === document.body ||
        now.closest('[aria-label="Insert block"]')
      ) {
        owed.anchor.frame()?.focus();
      }
    });
    return () => window.clearTimeout(timer);
  }, [owed]);
}

type SlashMenuProps = {
  /** The last menu opened, if any. */
  menu: Menu | null;
  onClose: (back: boolean) => void;
  onPick: () => void;
  edit: Canvas["edit"];
};

/**
 * The blocks that can be inserted below the selected one, searchable, under it.
 * Rendered closed until the first `/`: a popup that mounts open takes no focus.
 */
export function SlashMenu({ menu, onClose, onPick, edit }: SlashMenuProps) {
  const search = useRef<HTMLInputElement>(null);
  useReturnToFrame(menu);
  const insert = (value: string) => {
    const item = INSERT_ITEMS.find((i) => i.value === value);
    onPick();
    if (item) {
      // The selection is still the block the menu opened for, or it had closed.
      void edit(insertBelowEdit(item.node), { structural: true });
    }
  };
  return (
    <Popover
      modal="trap-focus"
      onOpenChange={(open, details) => {
        if (!open) {
          onClose(details.reason === "escape-key");
        }
      }}
      open={menu?.open ?? false}
    >
      <PopoverContent
        align="start"
        anchor={menu?.anchor}
        aria-label="Insert block"
        // A short window scrolls the list rather than cut it off.
        className="flex max-h-(--available-height) w-56 flex-col p-0"
        finalFocus={returnTo(menu)}
        // Left to itself the popup takes focus, not the search in it.
        initialFocus={() => search.current}
        side="bottom"
      >
        <CommandMenu
          className="min-h-0"
          filter="startsWith"
          key={menu?.nth}
          onAction={insert}
        >
          <CommandMenuInput
            aria-label="Search blocks"
            placeholder="Search blocks"
            ref={search}
          />
          <CommandMenuList className="min-h-0">
            {INSERT_ITEMS.map((item) => (
              <CommandMenuItem
                key={item.value}
                // "col" finds "2 columns".
                keywords={[item.value]}
                label={item.label}
                value={item.value}
              >
                {item.label}
              </CommandMenuItem>
            ))}
          </CommandMenuList>
          <CommandMenuEmpty>No block matches</CommandMenuEmpty>
        </CommandMenu>
      </PopoverContent>
    </Popover>
  );
}
