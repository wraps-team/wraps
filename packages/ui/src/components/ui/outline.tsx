"use client";

import {
  type ChangeDetails,
  createChange,
  createRovingFocus,
  createTreeReorder,
  createTypeahead,
  definePrimitive,
  isTypeaheadKey,
  labelOf,
  type TreeReorderDraft,
  type TreeReorderReason,
  type TreeReorderRow,
} from "@ui-sdk/core";
import { createParts } from "@ui-sdk/react/primitive";
import { cn } from "@wraps/ui/lib/utils";
import { cva } from "class-variance-authority";
import type * as React from "react";
import { useLayoutEffect, useRef, useState } from "react";

/** One row of the tree in reading order: its key and how deep it is, from 0. */
type OutlineRow = TreeReorderRow;

/** A row the person moved: which one, under which row (`null` at the top), and every row as it now reads. */
type OutlineMove = {
  key: string;
  parent: string | null;
  rows: OutlineRow[];
  reason: TreeReorderReason;
};

/** How far one level indents, in px; a drag goes a level for each this far sideways. */
const INDENT = 14;

type OutlineOptions = {
  rows?: OutlineRow[];
  value?: string | null;
  labels?: Record<string, string>;
  pinned?: (key: string) => boolean;
  onValueChange?: (
    value: string | null,
    details: ChangeDetails<"item-press" | "list-navigation">
  ) => void;
  onRowsChange?: (
    rows: OutlineRow[],
    details: ChangeDetails<TreeReorderReason>
  ) => void;
  /** Asked before the rows change; false leaves them. */
  onMove?: (move: OutlineMove) => boolean;
};

type OutlineState = {
  rows: OutlineRow[];
  value: string | null;
  focused: string | null;
  moving: TreeReorderDraft | null;
  labels: Record<string, string>;
};

// Built on UI SDK's `createTreeReorder`, which is experimental: run this
// component's tests first on a UI SDK bump.
const outline = definePrimitive({
  name: "outline",
  options: {
    rows: "list",
    value: "value",
    labels: "value",
    pinned: "callback",
    onValueChange: "callback",
    onRowsChange: "callback",
    onMove: "callback",
  },
  controlled: ["rows", "value"],
  state: (options: OutlineOptions): OutlineState => ({
    rows: options.rows ?? [],
    value: options.value ?? null,
    focused: null,
    moving: null,
    labels: options.labels ?? {},
  }),
  sync: (options) => ({
    ...(options.rows === undefined ? {} : { rows: options.rows }),
    ...(options.value === undefined ? {} : { value: options.value }),
    ...(options.labels === undefined ? {} : { labels: options.labels }),
  }),
  api: (context) => {
    const change = createChange(context);
    const rowsNow = () => context.store.get().rows;
    const parentOf = (key: string) => {
      const rows = rowsNow();
      const i = rows.findIndex((r) => r.key === key);
      for (let j = i - 1; j >= 0; j--) {
        const above = rows[j] as OutlineRow;
        if (above.depth < (rows[i] as OutlineRow).depth) {
          return above.key;
        }
      }
      return;
    };
    const roving = createRovingFocus(context, {
      slot: "item",
      key: "focused",
      preferred: (part) => part.key === context.store.get().value,
      move: (event, { from }) => {
        const rows = rowsNow();
        const i = rows.findIndex((r) => r.key === from.key);
        const row = rows[i];
        if (!row) {
          return;
        }
        const next = rows[i + 1];
        switch (event.key) {
          case "ArrowDown":
            return (next ?? row).key;
          case "ArrowUp":
            return (rows[i - 1] ?? row).key;
          case "Home":
            return rows[0]?.key;
          case "End":
            return rows[rows.length - 1]?.key;
          case "ArrowLeft":
            return parentOf(row.key) ?? row.key;
          case "ArrowRight":
            return next && next.depth > row.depth ? next.key : row.key;
          default:
            return;
        }
      },
    });
    const tree = createTreeReorder(context, {
      key: "rows",
      draft: "moving",
      indent: () => INDENT,
      preview: true,
      disabled: (key) => context.options().pinned?.(key) ?? false,
      label: (key) => context.store.get().labels[key],
      set: (rows, { reason, event, key, parent }) => {
        const move = { key, parent, rows, reason };
        if (context.options().onMove?.(move) === false) {
          return false;
        }
        return change("rows", rows, { reason, event });
      },
    });
    const typeahead = createTypeahead();
    const select = (
      key: string | null,
      event?: Event,
      reason: "item-press" | "list-navigation" = "item-press"
    ) => change("value", key, { reason, event });
    return {
      roving,
      tree,
      select: (key: string | null) => select(key),
      items: () =>
        rowsNow().map((r) => ({
          value: r.key,
          label: context.store.get().labels[r.key] ?? r.key,
        })),
      move: (key: string, before: string | null, depth: number) =>
        tree.move(key, before, depth),
      /**
       * Puts back a row picked up with the keyboard and leaves focus where it
       * is. The reorder's own `cancel()` pulls focus back to the row; only its
       * Tab doesn't, so this is a Tab.
       */
      putBack() {
        const { moving } = context.store.get();
        if (moving && !moving.pointer) {
          tree.keydown(
            new KeyboardEvent("keydown", { key: "Tab" }),
            moving.key
          );
        }
      },
      keydown(event: KeyboardEvent, el: HTMLElement, key: string) {
        // A space after typed letters is part of the name, not a pick-up.
        const joins =
          event.key === " " &&
          typeahead.active() &&
          !context.store.get().moving;
        if (joins) {
          event.preventDefault();
        } else if (tree.keydown(event, key)) {
          return;
        }
        if (
          isTypeaheadKey(event) &&
          !(event.key === " " && !typeahead.active())
        ) {
          const items = [
            ...(el
              .closest('[role="tree"]')
              ?.querySelectorAll<HTMLElement>('[role="treeitem"]') ?? []),
          ];
          const found =
            items[
              typeahead(
                event.key,
                items.map((item) => labelOf(item)),
                items.indexOf(el)
              )
            ];
          if (found) {
            event.preventDefault();
            found.focus();
            select(found.dataset.key ?? null, event, "list-navigation");
          }
          return;
        }
        const moved = roving.keydown(event, el);
        if (moved && moved.key !== moved.from) {
          select(moved.key, event, "list-navigation");
        }
      },
    };
  },
  slots: (slot) => ({
    root: slot({
      role: "tree",
      state: (state) => ({ order: state.moving?.rows ?? state.rows }),
      keys: {
        none: "Each treeitem handles its own keys through roving focus.",
      },
      on: {
        // A pick-up ends when focus leaves the tree. Looked at a turn later:
        // a keyboard step moves the focused row in the page, which blurs it,
        // and a click into a frame names no target for the focus.
        focusout: (_event, { el, api }) => {
          setTimeout(() => {
            if (
              el?.isConnected &&
              !el.contains(el.ownerDocument.activeElement)
            ) {
              api.putBack();
            }
          });
        },
      },
    }),
    item: slot<{ value: string; depth: number }>({
      props: { value: "string", depth: "number" },
      role: "treeitem",
      focus: "roving",
      press: ({ api, key }) => {
        api.select(key);
      },
      attrs: (state, part) => ({
        "aria-level": String(part.props.depth + 1),
        "aria-selected": String(state.value === part.key),
        tabindex: part.api.roving.tabIndex(state, part),
        "data-selected": state.value === part.key ? "" : undefined,
        "data-grabbed": part.api.tree.moving(state, part.key) ? "" : undefined,
        "data-dragging": part.api.tree.dragging(state, part.key)
          ? ""
          : undefined,
      }),
      on: {
        keydown: (event, { el, api, key }) => {
          if (el) {
            api.keydown(event, el, key);
          }
        },
        pointerdown: (event, { api, key }) => {
          // A press ends a keyboard pick-up: no drag starts while one is up.
          api.putBack();
          api.tree.pointerdown(event, key);
        },
      },
      bind: (el, part) => {
        const leaveFocus = part.api.roving.bind(el, part);
        const leaveTree = part.api.tree.bind(el, part.key);
        return () => {
          leaveFocus();
          leaveTree();
        };
      },
    }),
  }),
  agent: {
    actions: ["select", "move"],
    items: (api) => api.items(),
  },
});

const parts = createParts(outline, { root: "div", item: "div" });

const outlineItemVariants = cva(
  "flex min-w-0 cursor-default select-none items-center gap-1.5 rounded-sm py-1 pr-2 pl-[calc(var(--depth)*0.875rem+0.5rem)] text-sm outline-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring data-[dragging]:ring-1 data-[dragging]:ring-ring data-[grabbed]:ring-1 data-[grabbed]:ring-ring data-[selected]:bg-accent data-[selected]:text-accent-foreground"
);

type OutlineProps = {
  /** The rows as they are. A new array replaces the order shown; the same one keeps a move that is still out. */
  rows: OutlineRow[];
  /** The selected row's key. */
  value: string | null;
  /** Each row's name, for screen readers. */
  labels: Record<string, string>;
  /** Rows that can't be picked up. */
  pinned?: (key: string) => boolean;
  onValueChange?: (key: string) => void;
  /**
   * The person moved a row. `false` leaves the order. `true` or a Promise shows
   * the new order at once; a Promise that resolves false puts the rows back.
   */
  onMove: (move: OutlineMove) => boolean | Promise<boolean>;
  /** Renders the rows in the order to show, the one being moved included. */
  children: (order: OutlineRow[]) => React.ReactNode;
  className?: string;
  "aria-label"?: string;
  "aria-describedby"?: string;
  "aria-disabled"?: boolean;
};

function Outline({
  rows,
  value,
  onValueChange,
  onMove,
  children,
  className,
  ...props
}: OutlineProps) {
  const [shown, setShown] = useState(rows);
  const [source, setSource] = useState(rows);
  if (source !== rows) {
    setSource(rows);
    setShown(rows);
  }
  const latest = useRef(rows);
  latest.current = rows;
  /** The `rows` a move that hasn't settled was made on. */
  const out = useRef<OutlineRow[] | null>(null);

  const move = (moved: OutlineMove) => {
    // Until it settles or new rows come, the order shown is a guess: no second move on top of it.
    if (out.current === latest.current) {
      return false;
    }
    const result = onMove(moved);
    if (typeof result === "boolean") {
      return result;
    }
    const madeOn = latest.current;
    out.current = madeOn;
    const settle = (ok: boolean) => {
      // A move made since, on newer rows, owns the order now.
      if (out.current !== madeOn) {
        return;
      }
      out.current = null;
      if (!ok) {
        setShown(latest.current);
      }
    };
    result.then(settle, () => settle(false));
    return true;
  };

  const tree = useRef<HTMLDivElement>(null);
  // Read while rendering: the commit may remove the focused row.
  const hadFocus =
    typeof document !== "undefined" &&
    (tree.current?.contains(document.activeElement) ?? false);
  const drawn = useRef(shown);
  useLayoutEffect(() => {
    if (drawn.current === shown) {
      return;
    }
    drawn.current = shown;
    if (!hadFocus || document.activeElement !== document.body) {
      return;
    }
    const items = [
      ...(tree.current?.querySelectorAll<HTMLElement>('[role="treeitem"]') ??
        []),
    ];
    const next =
      items.find((item) => item.dataset.key === value) ??
      items.find((item) => item.tabIndex === 0) ??
      items[0];
    next?.focus();
  });

  return (
    <div className={cn("flex flex-col", className)} ref={tree}>
      <parts.Root
        className="flex flex-col gap-px"
        onMove={move}
        onRowsChange={(next) => setShown(next)}
        onValueChange={(next) => {
          if (next !== null) {
            onValueChange?.(next);
          }
        }}
        rows={shown}
        value={value}
        {...props}
      >
        {(state) => children(state.order)}
      </parts.Root>
    </div>
  );
}

function OutlineItem({
  value,
  depth,
  className,
  style,
  children,
  ...props
}: Omit<React.ComponentProps<"div">, "value"> & {
  value: string;
  depth: number;
}) {
  return (
    <parts.Item
      className={cn(outlineItemVariants(), className)}
      data-key={value}
      depth={depth}
      style={{ ...style, "--depth": depth } as React.CSSProperties}
      value={value}
      {...props}
    >
      {children}
    </parts.Item>
  );
}

export { Outline, OutlineItem, type OutlineMove, type OutlineRow };
