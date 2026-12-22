// A Row's columns: how many, and how wide. Both write with `setColumns`.

import { readStyle } from "@wraps/template-engine/style-read";
import {
  ToggleGroup,
  ToggleGroupItem,
} from "@wraps/ui/components/ui/toggle-group";
import { type CanvasNode, type CanvasTree, pathOf } from "./canvas-api";
import { nodeById, placementOf } from "./insert-items";
import { CommitInput } from "./inspector-fields";
import type { CanvasEdit, EditOptions } from "./use-canvas-editor";

/** The `setColumns` op takes 1 to 4. */
const COUNTS = ["1", "2", "3", "4"];
const TOO_MANY = `Widths can be set for up to ${COUNTS.length} columns.`;
const PERCENT = /^(\d+(?:\.\d+)?)%$/;
const WHOLE = /^(\d{1,3})%?$/;

/** The `<Row>` whose columns the selected block shows: itself, or a `<Column>`'s. */
export function columnsRow(
  tree: CanvasTree,
  node: CanvasNode
): CanvasNode | null {
  const row = node.tag === "Column" ? placementOf(tree, node.id)?.parent : node;
  return row?.kind === "element" && row.tag === "Row" ? row : null;
}

const columnsOf = (tree: CanvasTree, row: CanvasNode): CanvasNode[] =>
  row.childIds
    .map((id) => nodeById(tree, id))
    .filter((n): n is CanvasNode => n?.tag === "Column");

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

export function ColumnsSection({
  tree,
  row,
  onSelected,
}: {
  tree: CanvasTree;
  row: CanvasNode;
  /** Queues an edit of the selected block, built against it when it runs. */
  onSelected: (
    make: (n: CanvasNode, t: CanvasTree) => CanvasEdit | null,
    options?: EditOptions
  ) => Promise<boolean>;
}) {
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
    </section>
  );
}
