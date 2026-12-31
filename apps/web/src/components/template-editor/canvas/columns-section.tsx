// A Row's columns: how many and how wide, both written with `setColumns`, and
// whether they stack on phones, written as classes with `setProp`.

import {
  columnsCanStack,
  type PlaceProblem,
  placeCanStack,
  stackState,
  withoutStack,
  withStack,
} from "@wraps/template-engine/stack";
import { readStyle } from "@wraps/template-engine/style-read";
import { Label } from "@wraps/ui/components/ui/label";
import { Switch } from "@wraps/ui/components/ui/switch";
import {
  ToggleGroup,
  ToggleGroupItem,
} from "@wraps/ui/components/ui/toggle-group";
import { useId } from "react";
import {
  type CanvasNode,
  type CanvasTree,
  literalProp,
  pathOf,
} from "./canvas-api";
import { columnsOf, columnsRow, MAX_COLUMNS } from "./column-drag";
import { placementOf } from "./insert-items";
import { CommitInput, Hint, useRequested } from "./inspector-fields";
import type { CanvasEdit, EditOptions } from "./use-canvas-editor";

/** The column counts on offer: 1 to as many as `setColumns` takes. */
const COUNTS = Array.from({ length: MAX_COLUMNS }, (_, i) => `${i + 1}`);
const TOO_MANY = `Widths can be set for up to ${COUNTS.length} columns.`;
const PERCENT = /^(\d+(?:\.\d+)?)%$/;
const WHOLE = /^(\d{1,3})%?$/;

/** Whole percents that add to 100, the remainder on the last. */
function equalWidths(count: number): number[] {
  const each = Math.floor(100 / count);
  return Array.from({ length: count }, (_, i) =>
    i === count - 1 ? 100 - each * (count - 1) : each
  );
}

/** Each Column's width, or null unless every one is a percentage. */
function percentages(columns: CanvasNode[]): number[] | null {
  const widths = columns.map((column) => {
    const read = readStyle(column.props ?? [], "width");
    const match = read.kind === "value" ? PERCENT.exec(read.value) : null;
    return match ? Number(match[1]) : null;
  });
  return widths.every((w) => w !== null) ? widths : null;
}

/**
 * The widths after `typed` is given to column `index`: the next column (for the
 * last, the one before) takes the difference. Null when that isn't possible.
 */
function resized(
  columns: CanvasNode[],
  index: number,
  typed: string
): number[] | null {
  const width = Number(WHOLE.exec(typed)?.[1]);
  const other = index + 1 < columns.length ? index + 1 : index - 1;
  if (!width || other < 0) {
    return null;
  }
  const widths = (percentages(columns) ?? equalWidths(columns.length)).map(
    Math.round
  );
  widths[index] = width;
  const rest = widths.reduce((sum, w, i) => (i === other ? sum : sum + w), 0);
  const left = 100 - rest;
  if (width > 99 || left < 1 || left > 99) {
    return null;
  }
  widths[other] = left;
  return widths;
}

const STACK_HINT =
  "Columns go one above the other on screens up to 480px wide. Some email apps, such as classic Outlook, keep them side by side.";
const STACK_PROBLEMS: Record<PlaceProblem, string> = {
  code: "Set in code",
  "no-tailwind":
    "This template doesn't use Tailwind classes, which stacking needs.",
  "head-outside":
    "Move <Head /> inside <Tailwind> in the Code view to use this.",
  "no-head": "Add <Head /> inside <Tailwind> in the Code view to use this.",
};

/** What the Row's "Stack on phones" switch shows, and what it can do. */
function stackOf(tree: CanvasTree, row: CanvasNode) {
  const byId = new Map(tree.nodes.map((n) => [n.id, n]));
  const childrenOf = (node: CanvasNode) =>
    node.childIds.flatMap((id) => byId.get(id) ?? []);
  const ancestors: CanvasNode[] = [];
  for (
    let node: CanvasNode | undefined = row;
    node;
    node = placementOf(tree, node.id)?.parent
  ) {
    ancestors.push(node);
  }
  const columns = columnsCanStack(childrenOf(row));
  const place = placeCanStack(ancestors, childrenOf);
  let problem: PlaceProblem | null = place.ok ? null : place.reason;
  if (!columns.ok) {
    problem = columns.reason;
  }
  const state = stackState(columnsOf(tree, row));
  // A Row that can't stack shows what there is to take off, so that it can be.
  const on = problem ? state !== "off" : state === "on";
  return {
    on,
    problem,
    disabled: problem !== null && !(on && columns.ok),
  };
}

/** The `setProp`s that give every Column of the Row the classes, or take them off. */
function stackOps(columns: CanvasNode[], on: boolean) {
  const wanted = on ? "on" : "off";
  return columns
    .filter((column) => stackState([column]) !== wanted)
    .map((column) => {
      const now = literalProp(column, "className");
      const value = on ? withStack(now) : withoutStack(now) || null;
      return { op: "setProp", id: column.id, name: "className", value };
    });
}

function StackSwitch({ tree, row, onSelected }: ColumnsSectionProps) {
  const id = useId();
  const { on, problem, disabled } = stackOf(tree, row);
  const [shown, request] = useRequested(on ? "on" : "off", (next) =>
    onSelected((n, t) => {
      const target = columnsRow(t, n);
      // The template may have changed since the press.
      if (!target || (next === "on" && stackOf(t, target).problem)) {
        return null;
      }
      const ops = stackOps(columnsOf(t, target), next === "on");
      // No `select`: a block picked while this is out stays picked.
      return ops.length > 0 ? { ops } : null;
    })
  );
  return (
    <div className="space-y-1.5">
      <div className="flex items-center justify-between gap-3">
        <Label htmlFor={id} id={`${id}-label`}>
          Stack on phones
        </Label>
        <Switch
          aria-describedby={`${id}-hint`}
          aria-labelledby={`${id}-label`}
          checked={shown === "on"}
          disabled={disabled}
          id={id}
          onCheckedChange={(checked) => request(checked ? "on" : "off")}
        />
      </div>
      <Hint id={`${id}-hint`}>
        {problem ? STACK_PROBLEMS[problem] : STACK_HINT}
      </Hint>
    </div>
  );
}

type ColumnsSectionProps = {
  tree: CanvasTree;
  row: CanvasNode;
  /** Queues an edit of the selected block, built against it when it runs. */
  onSelected: (
    make: (n: CanvasNode, t: CanvasTree) => CanvasEdit | null,
    options?: EditOptions
  ) => Promise<boolean>;
};

export function ColumnsSection({ tree, row, onSelected }: ColumnsSectionProps) {
  const columns = columnsOf(tree, row);
  const current = percentages(columns);
  const equal = equalWidths(columns.length);
  const rowPath = pathOf(row.id);

  /**
   * Queue `setColumns` with the widths `make` gives the Row's columns then. A
   * width edit removes no Column, so the block it was made from stays selected;
   * a count change can remove it, so the Row is selected.
   */
  const write = (
    make: (then: CanvasNode[]) => number[] | null,
    keepSelection = false
  ) =>
    onSelected(
      (n, t) => {
        const target = columnsRow(t, n);
        const widths = target ? make(columnsOf(t, target)) : null;
        return target && widths
          ? {
              ops: [{ op: "setColumns", id: target.id, widths }],
              select: {
                kind: "path",
                path: pathOf(keepSelection ? n.id : target.id),
              },
            }
          : null;
      },
      { structural: true }
    );

  return (
    <section aria-label="Columns" className="space-y-3 border-t pt-4">
      <h3 className="font-medium text-sm">Columns</h3>
      <ToggleGroup
        aria-label="Column count"
        onValueChange={(value) => {
          if (value) {
            write(() => equalWidths(Number(value)));
          }
        }}
        size="sm"
        type="single"
        value={COUNTS.includes(`${columns.length}`) ? `${columns.length}` : ""}
        variant="outline"
      >
        {COUNTS.map((count) => (
          <ToggleGroupItem
            aria-label={count === "1" ? "1 column" : `${count} columns`}
            key={count}
            value={count}
          >
            {count}
          </ToggleGroupItem>
        ))}
      </ToggleGroup>
      <div className="grid grid-cols-2 items-start gap-3">
        {columns.map((column, i) => {
          const read = readStyle(column.props ?? [], "width");
          const code = read.kind === "code";
          const many = columns.length > COUNTS.length;
          const reason = many ? TOO_MANY : "Set in code";
          return (
            <CommitInput
              disabled={code || many}
              hint={code || many ? reason : undefined}
              // By position in the Row, which a width edit keeps.
              key={`${rowPath}:column${i}`}
              label={`Column ${i + 1} width`}
              normalise={(typed) =>
                resized(columns, i, typed)
                  ? `${Number.parseInt(typed, 10)}%`
                  : null
              }
              onCommit={(next) => write((now) => resized(now, i, next), true)}
              placeholder={code ? undefined : `${equal[i]}%`}
              value={current ? `${current[i]}%` : ""}
            />
          );
        })}
      </div>
      {columns.length > 1 ? (
        // By position: a press still out belongs to this Row's switch only.
        <StackSwitch
          key={rowPath}
          onSelected={onSelected}
          row={row}
          tree={tree}
        />
      ) : null}
    </section>
  );
}
