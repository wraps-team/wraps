"use client";

import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@wraps/ui/components/ui/dropdown-menu";
import { Input } from "@wraps/ui/components/ui/input";
import { Label } from "@wraps/ui/components/ui/label";
import { Textarea } from "@wraps/ui/components/ui/textarea";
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
import {
  type KeyboardEvent,
  type ReactNode,
  useEffect,
  useId,
  useRef,
} from "react";
import { Button } from "@/components/ui/button";
import { type CanvasNode, type CanvasTree, pathOf } from "./canvas-api";
import type { CanvasEdit, EditBuilder, EditOptions } from "./use-canvas-editor";

type InsertItem = { label: string; node: Record<string, unknown> };

const INSERT_ITEMS: InsertItem[] = [
  { label: "Text", node: { palette: "Text" } },
  { label: "Heading", node: { palette: "Heading" } },
  { label: "Button", node: { palette: "Button" } },
  { label: "Image", node: { palette: "Image" } },
  { label: "Divider", node: { palette: "Divider" } },
  { label: "Section", node: { palette: "Section" } },
];
const COLUMN_COUNTS = [2, 3, 4] as const;

type Placement = { parent: CanvasNode; index: number; parentPath: string };

function nodeById(tree: CanvasTree, id: string | null) {
  return id === null ? undefined : tree.nodes.find((n) => n.id === id);
}

function placementOf(tree: CanvasTree, id: string): Placement | null {
  const parent = tree.nodes.find((n) => n.childIds.includes(id));
  if (!parent) {
    return null;
  }
  return {
    parent,
    index: parent.childIds.indexOf(id),
    parentPath: pathOf(parent.id),
  };
}

/** The node's only child, when it is one plain text node (what `setText` accepts). */
function plainText(tree: CanvasTree, node: CanvasNode): string | null {
  if (node.childIds.length !== 1) {
    return null;
  }
  const child = nodeById(tree, node.childIds[0] ?? null);
  return child?.kind === "text" ? (child.value ?? "") : null;
}

function literalProp(node: CanvasNode, name: string): string {
  const p = node.props?.find((x) => x.name === name);
  return p?.kind === "literal" && p.value !== undefined && p.value !== null
    ? String(p.value)
    : "";
}

function literalStyle(node: CanvasNode, key: string): string {
  const style = node.props?.find((x) => x.name === "style");
  const e = style?.entries?.find((x) => x.key === key);
  return e?.kind === "literal" && e.value !== undefined && e.value !== null
    ? String(e.value)
    : "";
}

// `setStyle` writes a Tailwind token into a literal `className` when it can
// (`p-[16px]`, an arbitrary color like `text-[<hex>]`), so a style is read back from there too.
// Each pattern matches only its own property's tokens, as the engine's do.
const PALETTE =
  "slate|gray|zinc|neutral|stone|mauve|olive|mist|taupe|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose";
const COLOR_NAME = `(?:white|black|transparent|current|(?:${PALETTE})-\\d{2,3})`;
const TOKEN: Record<string, RegExp> = {
  padding: /(?:^|\s)p-(\[[^\]\s]+\]|\d+(?:\.5)?|px)(?=\s|$)/,
  fontSize:
    /(?:^|\s)text-(\[\d+(?:\.\d+)?(?:px|rem|em|pt|%)?\]|xs|sm|base|lg|xl|[2-9]xl)(?=\s|$)/,
  color: new RegExp(
    `(?:^|\\s)text-(\\[#[0-9a-fA-F]{3,8}\\]|${COLOR_NAME})(?=\\s|$)`
  ),
  backgroundColor: new RegExp(
    `(?:^|\\s)bg-(\\[#[0-9a-fA-F]{3,8}\\]|${COLOR_NAME})(?=\\s|$)`
  ),
};

/**
 * A style's value: the inline literal, else the Tailwind arbitrary value
 * (`p-[16px]` -> `16px`). `token` is a named token the inputs can't show as
 * a value (`p-4`, `text-red-500`); it becomes the placeholder.
 */
function styleValue(
  node: CanvasNode,
  key: string
): { value: string; token: string | null } {
  const inline = literalStyle(node, key);
  if (inline !== "") {
    return { value: inline, token: null };
  }
  const match = TOKEN[key]?.exec(literalProp(node, "className"));
  const raw = match?.[1];
  if (!raw) {
    return { value: "", token: null };
  }
  return raw.startsWith("[")
    ? { value: raw.slice(1, -1).replace(/_/g, " "), token: null }
    : { value: "", token: match[0].trim() };
}

/** A pixel length to its number, for the inputs (`"16px"` -> `"16"`). */
const PX = /^(\d+(?:\.\d+)?)px$/;
const HEX6 = /^#[0-9a-fA-F]{6}$/;
const pxNumber = (v: string) => PX.exec(v)?.[1] ?? "";

/** What a px input shows: the number, or the named token / "Not set" as a placeholder. */
function pxField(node: CanvasNode, key: string) {
  const { value, token } = styleValue(node, key);
  return { value: pxNumber(value), placeholder: token ?? "Not set" };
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
    onSelected((n) => ({
      ops: [{ op: "setStyle", id: n.id, key, value }],
    }));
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
  const insertBelow = (insertNode: Record<string, unknown>) =>
    onSelected((n, t) => {
      const p = placementOf(t, n.id);
      if (!p) {
        return null;
      }
      return {
        ops: [
          {
            op: "insert",
            parentId: p.parent.id,
            index: p.index + 1,
            node: insertNode,
          },
        ],
        select: { kind: "path", path: `${p.parentPath}.${p.index + 1}` },
      };
    }, structural);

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

        <Section title="Style">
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
          <div className="grid grid-cols-2 gap-3">
            <CommitInput
              inputMode="numeric"
              key={`${path}:padding`}
              label="Padding (px)"
              onCommit={(v) => v !== "" && setStyle("padding", `${v}px`)}
              {...pxField(node, "padding")}
            />
            <CommitInput
              inputMode="numeric"
              key={`${path}:fontSize`}
              label="Font size (px)"
              onCommit={(v) => v !== "" && setStyle("fontSize", `${v}px`)}
              {...pxField(node, "fontSize")}
            />
          </div>
          <div className="grid grid-cols-2 gap-3">
            <ColorField
              key={`${path}:color`}
              label="Text colour"
              onCommit={(v) => setStyle("color", v)}
              {...styleValue(node, "color")}
            />
            <ColorField
              key={`${path}:backgroundColor`}
              label="Background"
              onCommit={(v) => setStyle("backgroundColor", v)}
              {...styleValue(node, "backgroundColor")}
            />
          </div>
        </Section>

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
                  <DropdownMenuItem
                    key={item.label}
                    onSelect={() => {
                      void insertBelow(item.node);
                    }}
                  >
                    {item.label}
                  </DropdownMenuItem>
                ))}
                <DropdownMenuSeparator />
                {COLUMN_COUNTS.map((count) => (
                  <DropdownMenuItem
                    key={count}
                    onSelect={() => {
                      void insertBelow({ palette: "Columns", count });
                    }}
                  >
                    {count} columns
                  </DropdownMenuItem>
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

/** A field's commit handler; resolving true means the edit was applied. */
type CommitHandler = (next: string) => Promise<boolean> | boolean;

/**
 * A field's commit, shared by the text inputs. It skips a value equal to the
 * last one applied or read from the tree, or the one in flight (Enter then
 * blur sends one edit, not two), and shows the tree's value again unless the
 * field has focus. A value that isn't applied (refused, dropped or failed)
 * can be committed again (blur commits it), and the tree's value comes back
 * once a commit fails with the field unfocused.
 */
function useCommitField<E extends HTMLInputElement | HTMLTextAreaElement>(
  value: string,
  onCommit: CommitHandler
) {
  const ref = useRef<E>(null);
  const last = useRef(value);
  const inFlight = useRef<string | null>(null);
  const tree = useRef(value);
  tree.current = value;
  const showTree = () => {
    const el = ref.current;
    if (el && el !== el.ownerDocument.activeElement) {
      el.value = tree.current;
    }
  };
  useEffect(() => {
    last.current = value;
    const el = ref.current;
    if (el && el !== el.ownerDocument.activeElement) {
      el.value = value;
    }
  }, [value]);
  const commit = async (next: string) => {
    if (next === last.current || next === inFlight.current) {
      return;
    }
    inFlight.current = next;
    const applied = await onCommit(next);
    if (inFlight.current === next) {
      inFlight.current = null;
    }
    if (applied) {
      last.current = next;
    } else {
      showTree();
    }
  };
  return { ref, commit };
}

/** A textarea that commits on blur or Enter; Shift+Enter adds a newline. */
function TextField({
  label,
  value,
  onCommit,
}: {
  label: string;
  value: string;
  onCommit: CommitHandler;
}) {
  const id = useId();
  const { ref, commit } = useCommitField<HTMLTextAreaElement>(value, onCommit);
  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      commit(e.currentTarget.value);
    }
  };
  return (
    <div className="space-y-1.5">
      <Label htmlFor={id}>{label}</Label>
      <Textarea
        defaultValue={value}
        id={id}
        onBlur={(e) => commit(e.currentTarget.value)}
        onKeyDown={onKeyDown}
        ref={ref}
        rows={3}
      />
    </div>
  );
}

/** An input that commits on blur or Enter, when its value changed. */
function CommitInput({
  label,
  value,
  placeholder,
  inputMode,
  onCommit,
}: {
  label: string;
  value: string;
  placeholder?: string;
  inputMode?: "numeric";
  onCommit: CommitHandler;
}) {
  const id = useId();
  const field = useCommitField<HTMLInputElement>(value, onCommit);
  const commit = (next: string) => field.commit(next.trim());
  return (
    <div className="space-y-1.5">
      <Label htmlFor={id}>{label}</Label>
      <Input
        className="h-8"
        defaultValue={value}
        id={id}
        inputMode={inputMode}
        onBlur={(e) => commit(e.currentTarget.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            commit(e.currentTarget.value);
          }
        }}
        placeholder={placeholder}
        ref={field.ref}
      />
    </div>
  );
}

/**
 * A colour input that commits on the native `change` event (the picker
 * closing), not on every `input` while the person drags. A native colour
 * input always holds a colour, so an unset one is dimmed and labelled
 * "Not set" (or the named Tailwind token) rather than claiming black.
 */
function ColorField({
  label,
  value,
  token,
  onCommit,
}: {
  label: string;
  value: string;
  token: string | null;
  onCommit: (value: string) => void;
}) {
  const id = useId();
  const ref = useRef<HTMLInputElement>(null);
  const latest = useRef(onCommit);
  latest.current = onCommit;
  useEffect(() => {
    const el = ref.current;
    const onChange = () => {
      if (el) {
        latest.current(el.value);
      }
    };
    el?.addEventListener("change", onChange);
    return () => el?.removeEventListener("change", onChange);
  }, []);
  const set = HEX6.test(value);
  useEffect(() => {
    const el = ref.current;
    if (el && set) {
      el.value = value;
    }
  }, [set, value]);
  const shown = set ? value : (token ?? (value || "Not set"));
  return (
    <div className="space-y-1.5">
      <Label htmlFor={id}>{label}</Label>
      <div className="flex items-center gap-2">
        <input
          className={`block h-8 w-10 shrink-0 cursor-pointer rounded-md border border-input bg-transparent p-1 ${set ? "" : "opacity-40"}`}
          defaultValue={set ? value : "#000000"}
          id={id}
          ref={ref}
          type="color"
        />
        <span className="truncate font-mono text-muted-foreground text-xs">
          {shown}
        </span>
      </div>
    </div>
  );
}
