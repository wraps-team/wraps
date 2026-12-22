"use client";

import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@wraps/ui/components/ui/dropdown-menu";
import {
  AlignCenter,
  AlignLeft,
  AlignRight,
  ArrowDown,
  ArrowUp,
  Code2,
  Plus,
  Trash2,
  Type,
} from "lucide-react";
import { Fragment, type ReactNode } from "react";
import { Button } from "@/components/ui/button";
import {
  type CanvasNode,
  type CanvasTree,
  literalProp,
  pathOf,
  takesStyle,
} from "./canvas-api";
import {
  INSERT_ITEMS,
  insertBelowEdit,
  nodeById,
  placementOf,
} from "./insert-items";
import { CommitInput, TextField } from "./inspector-fields";
import { StyleGroups } from "./style-groups";
import type { CanvasEdit, EditBuilder, EditOptions } from "./use-canvas-editor";

/** The node's only child, when it is one plain text node (what `setText` accepts). */
function plainText(tree: CanvasTree, node: CanvasNode): string | null {
  if (node.childIds.length !== 1) {
    return null;
  }
  const child = nodeById(tree, node.childIds[0] ?? null);
  return child?.kind === "text" ? (child.value ?? "") : null;
}

type CanvasInspectorProps = {
  tree: CanvasTree;
  selectedId: string | null;
  /** Resolves whether the edit was applied (false when refused, dropped or failed). */
  edit: (build: EditBuilder, options?: EditOptions) => Promise<boolean>;
  /** A structural edit or undo is pending: every edit control is disabled. */
  locked?: boolean;
  opError: string | null;
  onOpenCode: () => void;
  /** Opens a rich-text edit of the selected block in the canvas. */
  onEditText?: () => void;
  /** A text edit is pending or open: "Edit text" waits for it. */
  textEditing?: boolean;
  /** The last text edit the read refused: the ids asked for and the reason. */
  inlineRefusal?: { ids: string[]; reason: string } | null;
};

/**
 * The selected block's controls. Each control queues an edit of the block
 * selected when it commits; the ops are built when the queue reaches it, from
 * that block's id at the time (it changes after every edit).
 */
export function CanvasInspector({
  tree,
  selectedId,
  edit,
  locked = false,
  opError,
  onOpenCode,
  onEditText,
  textEditing = false,
  inlineRefusal = null,
}: CanvasInspectorProps) {
  const node = nodeById(tree, selectedId);

  /** Queue an edit of the selected block, built against its id when it runs. */
  const onSelected = (
    make: (n: CanvasNode, t: CanvasTree) => CanvasEdit | null,
    options?: EditOptions
  ) =>
    edit(({ targetId: id, tree: t }) => {
      const n = nodeById(t, id);
      return n ? make(n, t) : null;
    }, options);
  const structural: EditOptions = { structural: true };

  if (!node) {
    return (
      <InspectorShell opError={opError}>
        <p className="text-muted-foreground text-sm">
          Select a block in the canvas to edit it.
        </p>
      </InspectorShell>
    );
  }

  const isCode =
    node.kind === "code" || tree.codeNodes.some((c) => c.id === node.id);
  if (isCode) {
    const reason =
      tree.codeNodes.find((c) => c.id === node.id)?.reason ?? node.reason;
    return (
      <InspectorShell opError={opError} title="Code block">
        <p className="text-muted-foreground text-sm">
          This block is code{reason ? ` (${reason})` : ""}, so it can only be
          edited in the Code view.
        </p>
        <Button onClick={onOpenCode} size="sm" variant="outline">
          <Code2 className="h-4 w-4" />
          Edit in Code
        </Button>
      </InspectorShell>
    );
  }

  const tag = node.tag ?? node.kind;
  // Fields are keyed by path: an edit changes the block's id, and a remount
  // would drop the person's focus and typing.
  const path = pathOf(node.id);
  const text = plainText(tree, node);
  const placement = placementOf(tree, node.id);
  const siblings = placement?.parent.childIds.length ?? 0;

  const setStyle = (key: string, value: string) =>
    onSelected((n) => ({ ops: [{ op: "setStyle", id: n.id, key, value }] }));
  const setProp = (name: string, value: string) =>
    onSelected((n) => ({ ops: [{ op: "setProp", id: n.id, name, value }] }));
  const setText = (value: string) =>
    onSelected((n) => ({ ops: [{ op: "setText", id: n.id, text: value }] }));

  const move = (delta: -1 | 1) =>
    onSelected((n, t) => {
      const p = placementOf(t, n.id);
      if (!p) {
        return null;
      }
      const index = p.index + delta;
      if (index < 0 || index >= p.parent.childIds.length) {
        return null;
      }
      return {
        ops: [{ op: "move", id: n.id, parentId: p.parent.id, index }],
        select: { kind: "path", path: `${p.parentPath}.${index}` },
      };
    }, structural);
  const remove = () =>
    onSelected(
      (n) => ({
        ops: [{ op: "remove", id: n.id }],
        select: { kind: "clear" },
      }),
      structural
    );

  const isTextBlock = tag === "Text" || tag === "Heading";
  const refused = inlineRefusal?.ids.includes(node.id)
    ? inlineRefusal.reason
    : null;

  return (
    <InspectorShell opError={opError} title={tag === "Img" ? "Image" : tag}>
      {locked ? (
        <output className="block text-muted-foreground text-xs">
          Applying the change...
        </output>
      ) : null}
      {/* Disabling the fieldset disables every control in it. */}
      <fieldset className="flex min-w-0 flex-col gap-4" disabled={locked}>
        {node.childIds.length > 0 || isTextBlock || tag === "Button" ? (
          <Section title="Content">
            {onEditText ? (
              <div className="space-y-1.5">
                <Button
                  disabled={textEditing}
                  onClick={onEditText}
                  size="sm"
                  variant="outline"
                >
                  <Type className="h-4 w-4" />
                  Edit text
                </Button>
                <p className="text-muted-foreground text-xs">
                  {refused === null
                    ? "Or double-click the text in the canvas."
                    : `This block can't be edited as rich text (${refused}); edit it in the Code view.`}
                </p>
              </div>
            ) : null}
            {/* A block whose only child is plain text also keeps a plain field. */}
            {(isTextBlock || tag === "Button") && text !== null ? (
              <TextField
                key={`${path}:text`}
                label={tag === "Button" ? "Label" : "Text"}
                onCommit={setText}
                value={text}
              />
            ) : null}
            {tag === "Button" ? (
              <CommitInput
                key={`${path}:href`}
                label="Link"
                onCommit={(v) => setProp("href", v)}
                value={literalProp(node, "href")}
              />
            ) : null}
          </Section>
        ) : null}

        {tag === "Img" ? (
          <Section title="Image">
            <CommitInput
              key={`${path}:src`}
              label="Source URL"
              onCommit={(v) => setProp("src", v)}
              value={literalProp(node, "src")}
            />
            <CommitInput
              key={`${path}:alt`}
              label="Alt text"
              onCommit={(v) => setProp("alt", v)}
              value={literalProp(node, "alt")}
            />
            <CommitInput
              key={`${path}:width`}
              label="Width"
              onCommit={(v) => setProp("width", v)}
              value={literalProp(node, "width")}
            />
          </Section>
        ) : null}

        {takesStyle(node) ? (
          <StyleGroups
            align={
              <div className="space-y-1.5">
                <span className="font-medium text-muted-foreground text-xs">
                  Align
                </span>
                <div className="flex gap-1">
                  <AlignButton
                    icon={<AlignLeft className="h-4 w-4" />}
                    label="Align left"
                    onClick={() => setStyle("textAlign", "left")}
                  />
                  <AlignButton
                    icon={<AlignCenter className="h-4 w-4" />}
                    label="Align center"
                    onClick={() => setStyle("textAlign", "center")}
                  />
                  <AlignButton
                    icon={<AlignRight className="h-4 w-4" />}
                    label="Align right"
                    onClick={() => setStyle("textAlign", "right")}
                  />
                </div>
              </div>
            }
            node={node}
            onSelected={onSelected}
          />
        ) : null}
        {node.kind === "libraryComponent" ? (
          <p className="text-muted-foreground text-sm">
            Styles of this component live in its own file
          </p>
        ) : null}

        <Section title="Block">
          <div className="flex flex-wrap gap-1">
            <Button
              disabled={!placement || placement.index === 0}
              onClick={() => move(-1)}
              size="sm"
              variant="outline"
            >
              <ArrowUp className="h-4 w-4" />
              Move up
            </Button>
            <Button
              disabled={!placement || placement.index >= siblings - 1}
              onClick={() => move(1)}
              size="sm"
              variant="outline"
            >
              <ArrowDown className="h-4 w-4" />
              Move down
            </Button>
            <DropdownMenu>
              <DropdownMenuTrigger
                disabled={!placement}
                render={<Button size="sm" variant="outline" />}
              >
                <Plus className="h-4 w-4" />
                Insert below
              </DropdownMenuTrigger>
              <DropdownMenuContent align="start">
                {INSERT_ITEMS.map((item) => (
                  <Fragment key={item.value}>
                    {item.value === "columns-2" ? (
                      <DropdownMenuSeparator />
                    ) : null}
                    <DropdownMenuItem
                      onSelect={() => {
                        void edit(insertBelowEdit(item.node), structural);
                      }}
                    >
                      {item.label}
                    </DropdownMenuItem>
                  </Fragment>
                ))}
              </DropdownMenuContent>
            </DropdownMenu>
            <Button
              disabled={!placement}
              onClick={remove}
              size="sm"
              variant="outline"
            >
              <Trash2 className="h-4 w-4" />
              Delete
            </Button>
          </div>
        </Section>
      </fieldset>
    </InspectorShell>
  );
}

function InspectorShell({
  title,
  opError,
  children,
}: {
  title?: string;
  opError: string | null;
  children: ReactNode;
}) {
  return (
    <div className="flex h-full flex-col gap-4 overflow-y-auto p-4">
      {title ? (
        <h2 className="font-medium font-mono text-muted-foreground text-xs uppercase tracking-wide">
          {title}
        </h2>
      ) : null}
      {opError ? (
        <p
          className="rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-destructive text-sm"
          role="alert"
        >
          {opError}
        </p>
      ) : null}
      {children}
    </div>
  );
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section aria-label={title} className="space-y-3 border-t pt-4">
      <h3 className="font-medium text-sm">{title}</h3>
      {children}
    </section>
  );
}

function AlignButton({
  label,
  icon,
  onClick,
}: {
  label: string;
  icon: ReactNode;
  onClick: () => void;
}) {
  return (
    <Button
      aria-label={label}
      onClick={onClick}
      size="icon-sm"
      title={label}
      variant="outline"
    >
      {icon}
    </Button>
  );
}
