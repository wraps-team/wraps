"use client";

import {
  ResizableHandle,
  ResizablePanel,
  ResizablePanelGroup,
} from "@wraps/ui/components/ui/resizable";
import { Code2, Loader2, Monitor, Smartphone, Undo2 } from "lucide-react";
import {
  type ReactNode,
  type RefObject,
  useCallback,
  useEffect,
  useState,
} from "react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import {
  type CanvasTree,
  isVisualEditable,
  type KeepResult,
  resolveFrameId,
} from "./canvas-api";
import { CanvasFrame } from "./canvas-frame";
import { CanvasInspector, type InspectorLock } from "./canvas-inspector";
import { CanvasOutline } from "./canvas-outline";
import { ColumnHandles } from "./column-handles";
import { PaddingHandles } from "./padding-handles";
import { SelectionToolbar } from "./selection-toolbar";
import { SlashMenu, useSlashMenu } from "./slash-menu";
import {
  type CanvasNotice,
  type EditBuilder,
  type EditOptions,
  type FlushResult,
  useCanvasEditor,
} from "./use-canvas-editor";

const WIDTHS = { desktop: 600, mobile: 375 } as const;
type Device = keyof typeof WIDTHS;

type CanvasViewProps = {
  orgSlug: string;
  templateId: string;
  /** After each keep: the editor reloads the template so Code and AI see it. */
  onKept: (result: KeepResult) => Promise<boolean> | boolean;
  onNothingToKeep?: () => void;
  /** Set to the canvas's flush while mounted; a view switch awaits it. */
  flushRef: RefObject<(() => Promise<FlushResult>) | null>;
  /**
   * A text edit that was refused has ended: saved or discarded (Escape), so
   * nothing it held is left unsaved, or `lost` with its frame.
   */
  onRefusedTextEnded: (lost: boolean) => void;
  onOpenCode: () => void;
  /**
   * Set while the template holds neither source nor HTML: shown in place of
   * the tree error, so this view's own read still decides what is there.
   */
  emptyState?: ReactNode;
  /** The editor has a source now: a read that failed before is made again. */
  hasSource?: boolean;
};

/**
 * The Visual view: the outline above the inspector on the left, and the canvas
 * in place of the preview on the right. Edits stage into a draft that keeps itself
 * (`useCanvasEditor`).
 */
export function CanvasView({
  orgSlug,
  templateId,
  onKept,
  onNothingToKeep,
  flushRef,
  onRefusedTextEnded,
  onOpenCode,
  emptyState,
  hasSource = false,
}: CanvasViewProps) {
  const canvas = useCanvasEditor({
    orgSlug,
    templateId,
    onKept,
    onNothingToKeep,
    onRefusedTextEnded,
  });
  const [device, setDevice] = useState<Device>("desktop");
  // Which kind of grip is being dragged: the other kind is away meanwhile.
  const [paddingDrag, setPaddingDrag] = useState(false);
  const [columnDrag, setColumnDrag] = useState(false);
  const slash = useSlashMenu(canvas);
  const { flush, rereadFailedTree } = canvas;

  // Edits sent from here that haven't settled. Nothing in the hook's state says
  // so until a render is due, and until then the frame measures the old values.
  const [editsOut, setEditsOut] = useState(0);
  const send = canvas.edit;
  const edit = useCallback(
    (build: EditBuilder, options?: EditOptions) => {
      setEditsOut((n) => n + 1);
      return send(build, options).finally(() => setEditsOut((n) => n - 1));
    },
    [send]
  );

  useEffect(() => {
    if (hasSource) {
      rereadFailedTree();
    }
  }, [hasSource, rereadFailedTree]);

  useEffect(() => {
    flushRef.current = flush;
    return () => {
      flushRef.current = null;
    };
  }, [flushRef, flush]);

  // The frame can show an older tree than the session's (see `resolveFrameId`).
  const { tree } = canvas;
  const { stale, shifted } = canvas.frame;
  const resolveId = useCallback(
    (id: string) => resolveFrameId(id, tree, { stale, shifted }),
    [tree, stale, shifted]
  );

  const { requestEdit, selectedId } = canvas;
  const editText = useCallback(() => {
    if (selectedId !== null) {
      requestEdit(selectedId);
    }
  }, [requestEdit, selectedId]);

  if (!canvas.tree) {
    if (!canvas.treeError) {
      return (
        <Centered>
          <Loader2 className="h-5 w-5 animate-spin text-muted-foreground" />
        </Centered>
      );
    }
    return (
      emptyState ?? (
        <Unavailable
          notice={canvas.notice}
          onOpenCode={onOpenCode}
          reasons={[canvas.treeError]}
          title="This template can't be loaded in the visual editor"
        />
      )
    );
  }

  if (!isVisualEditable(canvas.tree)) {
    return (
      <Unavailable
        notice={canvas.notice}
        onOpenCode={onOpenCode}
        reasons={reasonsOf(canvas.tree)}
        title="This template can only be edited as code"
      />
    );
  }

  const lock = lockOf(canvas.textEdit?.phase, canvas.structuralPending);
  const shownTree = canvas.tree;
  const gripsAway =
    canvas.textEdit !== null ||
    !!slash.menu?.open ||
    canvas.structuralPending ||
    editsOut > 0;

  return (
    <ResizablePanelGroup
      className="flex-1"
      direction="horizontal"
      onKeyDown={slash.onKeyDown}
    >
      <ResizablePanel defaultSize={32} minSize={22}>
        <ResizablePanelGroup direction="vertical">
          <ResizablePanel defaultSize={40} minSize={15}>
            <CanvasOutline
              edit={edit}
              layoutRev={canvas.layoutRev}
              locked={lock !== null}
              onSelect={canvas.select}
              selectedId={canvas.selectedId}
              stale={canvas.treeStale}
              tree={canvas.tree}
            />
          </ResizablePanel>
          <ResizableHandle withHandle />
          <ResizablePanel defaultSize={60} minSize={20}>
            <CanvasInspector
              edit={edit}
              inlineRefusal={canvas.inlineRefusal}
              lock={lock}
              onEditText={editText}
              onOpenCode={onOpenCode}
              opError={canvas.opError}
              selectedId={canvas.selectedId}
              textEditing={canvas.textEdit !== null}
              tree={canvas.tree}
            />
          </ResizablePanel>
        </ResizablePanelGroup>
      </ResizablePanel>
      <ResizableHandle withHandle />
      <ResizablePanel defaultSize={68} minSize={40}>
        <div className="flex h-full flex-col bg-muted/30">
          <div className="flex items-center gap-2 border-b bg-background px-3 py-1.5">
            <Button
              aria-pressed={device === "desktop"}
              onClick={() => setDevice("desktop")}
              size="sm"
              variant="ghost"
            >
              <Monitor className="h-4 w-4" />
              Desktop
            </Button>
            <Button
              aria-pressed={device === "mobile"}
              onClick={() => setDevice("mobile")}
              size="sm"
              variant="ghost"
            >
              <Smartphone className="h-4 w-4" />
              Mobile
            </Button>
            <div className="flex-1" />
            <CanvasStatus
              notice={canvas.notice?.message ?? null}
              rendering={canvas.frame.rendering}
              saving={canvas.saving}
            />
            <Button
              disabled={!canvas.canUndo || canvas.structuralPending}
              onClick={() => canvas.undo()}
              size="sm"
              title="Undo (Cmd+Z)"
              variant="ghost"
            >
              <Undo2 className="h-4 w-4" />
              Undo
            </Button>
          </div>
          {canvas.frame.error || canvas.frame.issues.length > 0 ? (
            <div
              className="border-b bg-warning/10 px-3 py-2 text-sm"
              role="alert"
            >
              {canvas.frame.error ? (
                <div className="flex items-center gap-2">
                  <p>{canvas.frame.error}</p>
                  {canvas.frame.retryable ? (
                    <Button
                      onClick={() => canvas.retryRender()}
                      size="sm"
                      variant="outline"
                    >
                      Retry
                    </Button>
                  ) : null}
                </div>
              ) : null}
              {canvas.frame.issues.length > 0 ? (
                <ul className="list-inside list-disc font-mono text-muted-foreground text-xs">
                  {canvas.frame.issues.map((issue, i) => (
                    // Issues have no id; their order is the renderer's.
                    // biome-ignore lint/suspicious/noArrayIndexKey: see above
                    <li key={i}>{issue.message}</li>
                  ))}
                </ul>
              ) : null}
            </div>
          ) : null}
          {/* The top padding is the room the first block's toolbar takes. */}
          <div
            className="min-h-0 flex-1 overflow-auto p-6 pt-12"
            data-slot="canvas-pane"
          >
            {canvas.frame.html === null ? (
              <Centered>
                <Loader2 className="h-5 w-5 animate-spin text-muted-foreground" />
              </Centered>
            ) : (
              <CanvasFrame
                behind={stale || shifted}
                edits={canvas.frameEdits}
                html={canvas.frame.html}
                layoutRev={canvas.layoutRev}
                onSelect={slash.onSelect}
                onSlash={slash.onSlash}
                onSlashUnresolved={slash.onSlashUnresolved}
                onUndo={canvas.undo}
                overlay={(block, focusFrame, pad, cells, box) => (
                  <>
                    {/* In the order they are drawn: the padding grips win over
                        the column grips, and the toolbar over both. A change of
                        preview width starts the grips again, ending a drag. */}
                    <ColumnHandles
                      box={box}
                      cells={cells}
                      edit={edit}
                      focusFrame={focusFrame}
                      hidden={gripsAway || paddingDrag}
                      key={`columns-${device}`}
                      onDragging={setColumnDrag}
                      selectedId={canvas.selectedId}
                      tree={shownTree}
                    />
                    <PaddingHandles
                      block={block}
                      edit={edit}
                      focusFrame={focusFrame}
                      hidden={gripsAway || columnDrag}
                      key={`padding-${device}`}
                      onDragging={setPaddingDrag}
                      pad={pad}
                      selectedId={canvas.selectedId}
                      tree={shownTree}
                    />
                    <SelectionToolbar
                      block={block}
                      edit={edit}
                      focusFrame={focusFrame}
                      hidden={canvas.textEdit !== null || !!slash.menu?.open}
                      locked={canvas.structuralPending}
                      picked={!!slash.menu?.picked && !slash.menu.open}
                      selectedId={canvas.selectedId}
                      tree={shownTree}
                    />
                  </>
                )}
                resolveId={resolveId}
                selectedId={canvas.selectedId}
                treeStale={canvas.treeStale}
                width={WIDTHS[device]}
              />
            )}
          </div>
        </div>
      </ResizablePanel>
      <SlashMenu
        edit={edit}
        menu={slash.menu}
        onClose={slash.close}
        onPick={slash.pick}
      />
    </ResizablePanelGroup>
  );
}

/**
 * Why the inspector is off, matching when `edit` refuses. A `pending` text edit
 * doesn't count: an edit ends it.
 */
function lockOf(
  phase: string | undefined,
  structuralPending: boolean
): InspectorLock {
  if (phase === "open" || phase === "saving") {
    return "text";
  }
  if (phase === "refused") {
    return "refused";
  }
  return structuralPending ? "applying" : null;
}

function reasonsOf(tree: CanvasTree): string[] {
  if (tree.rootId === null) {
    return tree.issues.map((i) => i.message);
  }
  return tree.codeOnlyReasons;
}

function CanvasStatus({
  notice,
  saving,
  rendering,
}: {
  notice: string | null;
  saving: boolean;
  rendering: boolean;
}) {
  let text = notice;
  if (text === null && saving) {
    text = "Saving...";
  } else if (text === null && rendering) {
    text = "Rendering...";
  }
  return <output className="text-muted-foreground text-xs">{text}</output>;
}

function Centered({ children }: { children: ReactNode }) {
  return (
    <div className="flex h-full min-h-40 items-center justify-center">
      {children}
    </div>
  );
}

function Unavailable({
  title,
  reasons,
  notice,
  onOpenCode,
}: {
  title: string;
  reasons: string[];
  /** The canvas's notice, such as a text edit lost when the frame went away. */
  notice: CanvasNotice | null;
  onOpenCode: () => void;
}) {
  return (
    <div className="flex flex-1 items-center justify-center p-8">
      <div className="max-w-md space-y-3">
        <h2 className="font-medium text-base">{title}</h2>
        {notice ? (
          <output
            className={cn(
              "block text-sm",
              notice.tone === "error" && "text-destructive"
            )}
          >
            {notice.message}
          </output>
        ) : null}
        {reasons.length > 0 ? (
          <ul className="list-inside list-disc space-y-1 text-muted-foreground text-sm">
            {reasons.map((reason) => (
              <li key={reason}>{reason}</li>
            ))}
          </ul>
        ) : null}
        <Button onClick={onOpenCode} size="sm" variant="outline">
          <Code2 className="h-4 w-4" />
          Open in Code
        </Button>
      </div>
    </div>
  );
}
