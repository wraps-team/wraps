// The selected block's style controls, in five groups. Every value shown is
// read the way the engine's next write would change it.

import { readStyle } from "@wraps/template-engine/style-read";
import {
  Accordion,
  AccordionContent,
  AccordionItem,
  AccordionTrigger,
} from "@wraps/ui/components/ui/accordion";
import { Toggle } from "@wraps/ui/components/ui/toggle";
import {
  ToggleGroup,
  ToggleGroupItem,
} from "@wraps/ui/components/ui/toggle-group";
import { AlignCenter, AlignLeft, AlignRight } from "lucide-react";
import { type ReactNode, useId, useState } from "react";
import { type AlignValue, alignEdit, alignHint, alignRead } from "./alignment";
import {
  type CanvasNode,
  type CanvasTree,
  literalProp,
  pathOf,
} from "./canvas-api";
import { placementOf } from "./insert-items";
import {
  ColorField,
  type CommitHandler,
  LengthField,
  useRequested,
  WeightSelect,
} from "./inspector-fields";
import type { CanvasEdit } from "./use-canvas-editor";

const SIDES = ["Top", "Right", "Bottom", "Left"] as const;

/** A border style written as a class, which `readStyle` doesn't read. */
const BORDER_STYLE_CLASS =
  /(?:^|\s)border-(?:solid|dashed|dotted|double|hidden|none)(?=\s|$)/;

const styleOp = (id: string, key: string, value: string) => ({
  op: "setStyle",
  id,
  key,
  value,
});

/**
 * A border width, with a solid style when the block has none: without a style
 * the width draws nothing. A `border` shorthand, or classes written as code,
 * may already give one, so those are left alone.
 */
function borderWidthEdit(node: CanvasNode, width: string): CanvasEdit {
  const props = node.props ?? [];
  const drawn =
    readStyle(props, "borderStyle").kind !== "unset" ||
    readStyle(props, "border").kind !== "unset" ||
    props.some((p) => p.name === "className" && p.kind !== "literal") ||
    BORDER_STYLE_CLASS.test(literalProp(node, "className"));
  const ops = [styleOp(node.id, "borderWidth", width)];
  if (!drawn) {
    ops.push(styleOp(node.id, "borderStyle", "solid"));
  }
  return { ops };
}

export function StyleGroups({
  tree,
  node,
  onSelected,
}: {
  tree: CanvasTree;
  node: CanvasNode;
  /** Queues an edit of the selected block, built against it when it runs. */
  onSelected: (
    make: (n: CanvasNode, t: CanvasTree) => CanvasEdit | null
  ) => Promise<boolean>;
}) {
  // Fields are keyed by path, which an edit keeps, so a person's focus stays.
  const path = pathOf(node.id);
  const read = (key: string) => readStyle(node.props ?? [], key);
  const write = (key: string) => (value: string) =>
    onSelected((n) => ({ ops: [styleOp(n.id, key, value)] }));
  const length = (label: string, key: string, unitless = false) => (
    <LengthField
      key={`${path}:${key}`}
      label={label}
      onCommit={write(key)}
      read={read(key)}
      unitless={unitless}
    />
  );
  const color = (label: string, key: string) => (
    <ColorField
      key={`${path}:${key}`}
      label={label}
      onCommit={write(key)}
      read={read(key)}
    />
  );

  return (
    <div className="border-t">
      {/* Not keyed by path: the open groups stay open across selections. */}
      <Accordion defaultValue={OPEN} multiple>
        <Group title="Typography">
          <div className="grid grid-cols-2 items-start gap-3">
            {length("Font size", "fontSize")}
            <WeightSelect
              key={`${path}:fontWeight`}
              onCommit={write("fontWeight")}
              read={read("fontWeight")}
            />
            {length("Line height", "lineHeight", true)}
            {color("Text colour", "color")}
          </div>
          {/* The root block has nothing to be aligned in. */}
          {placementOf(tree, node.id) ? (
            <Alignment
              key={`${path}:align`}
              node={node}
              onAlign={(value) => onSelected(alignEdit(value))}
              tree={tree}
            />
          ) : null}
        </Group>
        <Group title="Spacing">
          {(["padding", "margin"] as const).map((box) => (
            <SpacingFields
              box={box}
              key={`${path}:${box}`}
              node={node}
              write={write}
            />
          ))}
        </Group>
        <Group title="Background">
          {color("Background colour", "backgroundColor")}
        </Group>
        <Group title="Border">
          <div className="grid grid-cols-2 items-start gap-3">
            <LengthField
              key={`${path}:borderWidth`}
              label="Border width"
              onCommit={(width) => onSelected((n) => borderWidthEdit(n, width))}
              read={read("borderWidth")}
            />
            {length("Radius", "borderRadius")}
            {color("Border colour", "borderColor")}
          </div>
        </Group>
        <Group title="Size">
          <div className="grid grid-cols-2 items-start gap-3">
            {/* An image's width is its `width` prop, in the Image section. */}
            {node.tag === "Img" ? null : length("Width", "width")}
            {length("Max width", "maxWidth")}
          </div>
        </Group>
      </Accordion>
    </div>
  );
}

const OPEN = ["typography", "spacing"];

const ALIGNMENTS = [
  { value: "left", label: "Align left", Icon: AlignLeft },
  { value: "center", label: "Align center", Icon: AlignCenter },
  { value: "right", label: "Align right", Icon: AlignRight },
] as const;

function Alignment({
  tree,
  node,
  onAlign,
}: {
  tree: CanvasTree;
  node: CanvasNode;
  onAlign: (value: AlignValue) => Promise<boolean>;
}) {
  const id = useId();
  const { pressed, disabled } = alignRead(tree, node);
  const [current, request] = useRequested(pressed, (next) =>
    // `""` is never asked for: the group ignores the pressed item.
    onAlign(next as AlignValue)
  );
  const hint = alignHint(tree, node);
  return (
    <div className="space-y-1.5">
      <span className="font-medium text-muted-foreground text-xs" id={id}>
        Align
      </span>
      <ToggleGroup
        aria-describedby={hint ? `${id}-hint` : undefined}
        aria-labelledby={id}
        disabled={disabled}
        onValueChange={(next) => {
          // `""` is the pressed item pressed again: there is nothing to unset.
          if (next) {
            request(next as AlignValue);
          }
        }}
        size="sm"
        type="single"
        value={current}
        variant="outline"
      >
        {ALIGNMENTS.map(({ value, label, Icon }) => (
          <ToggleGroupItem
            aria-label={label}
            key={value}
            title={label}
            value={value}
          >
            <Icon className="h-4 w-4" />
          </ToggleGroupItem>
        ))}
      </ToggleGroup>
      {hint ? (
        <p className="text-muted-foreground text-xs" id={`${id}-hint`}>
          {hint}
        </p>
      ) : null}
    </div>
  );
}

function Group({ title, children }: { title: string; children: ReactNode }) {
  return (
    <AccordionItem value={title.toLowerCase()}>
      <AccordionTrigger>{title}</AccordionTrigger>
      {/* The padding keeps a field's focus ring inside the panel's clip. */}
      <AccordionContent className="space-y-3 px-1 pt-1">
        {children}
      </AccordionContent>
    </AccordionItem>
  );
}

/** Padding or margin: one field for all four sides, or one each. */
function SpacingFields({
  box,
  node,
  write,
}: {
  box: "padding" | "margin";
  node: CanvasNode;
  write: (key: string) => CommitHandler;
}) {
  const props = node.props ?? [];
  // Read once: a side set while the person types in the one field must not
  // take that field away.
  const [split, setSplit] = useState(() =>
    SIDES.some((side) => readStyle(props, `${box}${side}`).kind !== "unset")
  );
  const title = box === "padding" ? "Padding" : "Margin";
  const shorthand = readStyle(props, box);
  return (
    <div className="space-y-2">
      {split ? (
        <div className="grid grid-cols-2 items-start gap-3">
          {SIDES.map((side) => (
            <LengthField
              fallback={shorthand}
              key={side}
              label={`${title} ${side.toLowerCase()}`}
              onCommit={write(`${box}${side}`)}
              read={readStyle(props, `${box}${side}`)}
            />
          ))}
        </div>
      ) : (
        <LengthField label={title} onCommit={write(box)} read={shorthand} />
      )}
      <Toggle
        aria-label={`Split sides: ${box}`}
        onPressedChange={setSplit}
        pressed={split}
        size="sm"
        variant="outline"
      >
        Split sides
      </Toggle>
    </div>
  );
}
