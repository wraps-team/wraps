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
const OWN_KEYS = '[role="dialog"],[role="listbox"],[role="menu"]';

/** A block picked up in the outline, which takes every key until it is dropped. */
const PICKED_UP = '[role="tree"] [data-grabbed],[role="tree"] [data-dragging]';

type Canvas = ReturnType<typeof useCanvasEditor>;

type Menu = {
  anchor: SlashAnchor;
  /** `/` was pressed in the frame, which gets focus back. */
  fromFrame: boolean;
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

  const close = () => {
    forget();
    setMenu((now) => (now?.open ? { ...now, open: false } : now));
  };
  // Closed for good, not hidden: it must not come back once things settle.
  if (menu?.open && !stillHolds(menu, canvas)) {
    setMenu({ ...menu, open: false });
  }

  const onSlash = (id: string, anchor: SlashAnchor) => {
    const active = document.activeElement;
    const fromFrame = active !== null && active === anchor.frame();
    const answered = asked.current !== null && active === asked.current.from;
    const view = asked.current?.view ?? null;
    const path = insertablePath(canvas);
    if (
      !(fromFrame || answered) ||
      menu?.open ||
      path === null ||
      id !== canvas.selectedId
    ) {
      return;
    }
    forget();
    setMenu({
      anchor,
      fromFrame,
      view: fromFrame ? null : view,
      picked: false,
      path,
      layoutRev: canvas.layoutRev,
      open: true,
      nth: (menu?.nth ?? 0) + 1,
    });
  };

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
    if (insertablePath(canvas) === null || !canvas.requestSlash()) {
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
    setMenu((now) => now && { ...now, open: false, picked: true });
  };

  return { menu, close, pick, onSelect, onSlash, onKeyDown };
}

/**
 * Where focus goes when the menu closes. Undefined is the popup's default:
 * whatever had it before. A pick from the dashboard goes to the selected
 * block's outline row instead: the control that had focus may be off while
 * the insert is out, and the outline moves focus on to the new block's row.
 */
function returnTo(menu: Menu | null) {
  if (menu?.fromFrame) {
    return () => menu.anchor.frame();
  }
  if (menu?.picked) {
    return () =>
      menu.view?.querySelector<HTMLElement>(
        '[role="tree"] [aria-selected="true"]'
      );
  }
}

type SlashMenuProps = {
  /** The last menu opened, if any. */
  menu: Menu | null;
  onClose: () => void;
  onPick: () => void;
  edit: Canvas["edit"];
};

/**
 * The blocks that can be inserted below the selected one, searchable, under it.
 * Rendered closed until the first `/`: a popup that mounts open takes no focus.
 */
export function SlashMenu({ menu, onClose, onPick, edit }: SlashMenuProps) {
  const search = useRef<HTMLInputElement>(null);
  const insert = (value: string) => {
    const item = INSERT_ITEMS.find((i) => i.value === value);
    onPick();
    if (item) {
      // The selection is still the block the menu opened for, or it had closed.
      edit(insertBelowEdit(item.node), { structural: true });
    }
  };
  return (
    <Popover
      modal="trap-focus"
      onOpenChange={(open) => {
        if (!open) {
          onClose();
        }
      }}
      open={menu?.open ?? false}
    >
      <PopoverContent
        align="start"
        anchor={menu?.anchor}
        aria-label="Insert block"
        className="w-56 p-0"
        finalFocus={returnTo(menu)}
        // Left to itself the popup takes focus, not the search in it.
        initialFocus={() => search.current}
        side="bottom"
      >
        <CommandMenu filter="startsWith" key={menu?.nth} onAction={insert}>
          <CommandMenuInput
            aria-label="Search blocks"
            placeholder="Search blocks"
            ref={search}
          />
          <CommandMenuList>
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
