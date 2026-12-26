"use client";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { EmailType, Template } from "@wraps/db";
import {
  ResizableHandle,
  ResizablePanel,
  ResizablePanelGroup,
} from "@wraps/ui/components/ui/resizable";
import dynamic from "next/dynamic";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import type { SenderDefaults } from "@/actions/organizations";
import { getSenderDefaultsAction } from "@/actions/organizations";
import { DeleteConfirmDialog } from "@/components/delete-confirm-dialog";
import {
  templateKeys,
  useDeleteTemplate,
  useDuplicateTemplate,
  usePublishTemplate,
  useUnpublishTemplate,
  useUpdateTemplate,
} from "@/hooks/use-template-queries";
import { type CompileResult, compileTemplate } from "@/lib/compile-template";
import { renderForPreview } from "@/lib/handlebars";
import {
  buildSaveSourcePayload,
  type CompiledTemplateForSave,
  ifMatchFor,
  postSaveSource,
} from "@/lib/save-source-payload";
import { BLANK_EMAIL_SOURCE } from "@/lib/starter-templates";
import { cn } from "@/lib/utils";
import { useTemplateStore } from "@/stores/template-store";
import {
  canvasKeys,
  EDITOR_TIMEOUT_MS,
  fetchTree,
  isVisualEditable,
  TreeError,
} from "./canvas/canvas-api";
import type { FlushResult } from "./canvas/use-canvas-editor";
import {
  type AIApplyOutcome,
  CodeTemplateAIPanel,
} from "./code-template-ai-panel";
import type { EditBase } from "./code-template-code-view";
import { CodeTemplatePreview } from "./code-template-preview";
import {
  CodeTemplateToolbar,
  type CodeTemplateView,
} from "./code-template-toolbar";
import { EditorErrorBoundary } from "./editor-error-boundary";
import { EmptyTemplateView } from "./empty-template-view";
import {
  dismissSaveConflictToast,
  showSaveConflictToast,
} from "./save-conflict-toast";
import type { SaveStatus } from "./save-status-indicator";
import { VersionHistoryPanel } from "./version-history-panel";

const CodeTemplateCodeView = dynamic(
  () => import("./code-template-code-view").then((m) => m.CodeTemplateCodeView),
  { ssr: false }
);

const CanvasView = dynamic(
  () => import("./canvas/canvas-view").then((m) => m.CanvasView),
  { ssr: false }
);

/** The wait before the second try of a first tree read that got no answer. */
const TREE_RETRY_MS = 500;

/**
 * Whether a tree read failed without saying anything about the template: no
 * reply, a 5xx, a 429 or a 200 that didn't parse. Any other failure is the
 * API's answer about it.
 */
const unansweredRead = (error: unknown) =>
  error instanceof TreeError &&
  (error.status === 0 ||
    error.status === 200 ||
    error.status === 429 ||
    error.status >= 500);

/** The rollout editor's tabs: the legacy editor shows the toolbar's default two. */
const VIEWS: CodeTemplateView[] = ["visual", "design", "code"];

const SendTestModal = dynamic(
  () => import("./send-test-modal").then((m) => m.SendTestModal),
  { ssr: false }
);

const SuccessCelebration = dynamic(
  () => import("./success-celebration").then((m) => m.SuccessCelebration),
  { ssr: false }
);

type CodeTemplateEditorProps = {
  orgSlug: string;
  templateId: string;
  template: Template;
  className?: string;
};

export function CodeTemplateEditor({
  orgSlug,
  templateId,
  template,
  className,
}: CodeTemplateEditorProps) {
  const router = useRouter();
  const queryClient = useQueryClient();
  // The template's tree decides the first view once: Visual when it can be
  // edited visually, else Design. A tab the person picked always wins. A read
  // that got no answer is made once more before it counts.
  const [chosenView, setChosenView] = useState<CodeTemplateView | null>(null);
  const tree = useQuery({
    queryKey: canvasKeys.tree(orgSlug, templateId, null),
    queryFn: () => fetchTree(orgSlug, templateId, null),
    retry: (failures, error) => failures < 1 && unansweredRead(error),
    retryDelay: TREE_RETRY_MS,
    refetchOnWindowFocus: false,
  });
  useEffect(() => {
    // Not `isFetched`: that counts a failed read from before the editor was
    // opened again, while this one is still out.
    if (chosenView === null && !tree.isPending) {
      setChosenView(isVisualEditable(tree.data) ? "visual" : "design");
      if (tree.data === undefined && unansweredRead(tree.error)) {
        toast.error("Couldn't open the visual editor", {
          description: "Select the Visual tab to try again.",
        });
      }
    }
  }, [chosenView, tree.isPending, tree.data, tree.error]);
  // Design shows until then. A press or key in its panel picks it, so a tree
  // that arrives later can't take away what was typed there.
  const view = chosenView ?? "design";
  const pickDesign = () => setChosenView((picked) => picked ?? "design");
  // The empty state's blank save, and a ref the view switch reads.
  const [startingBlank, setStartingBlank] = useState(false);
  const startingBlankRef = useRef(false);
  // The Visual view's keep-now, set while it is mounted.
  const canvasFlushRef = useRef<(() => Promise<FlushResult>) | null>(null);
  const [showSendTestModal, setShowSendTestModal] = useState(false);
  const [showVersionHistory, setShowVersionHistory] = useState(false);
  const [showCelebration, setShowCelebration] = useState(false);
  const [saveStatus, setSaveStatus] = useState<SaveStatus>("saved");
  const [lastSavedAt, setLastSavedAt] = useState<Date | undefined>(undefined);
  const [subject, setSubject] = useState(template.subject ?? "");
  const [previewText, setPreviewText] = useState(template.previewText ?? "");
  const [emailType, setEmailType] = useState<EmailType>(
    template.emailType ?? "marketing"
  );

  // The source and sourceHash this editor last loaded or saved, held together.
  // It moves only on this session's own events (a save, an AI apply, Load
  // latest, a restore), never on a refetched `template`: a commit made
  // elsewhere surfaces as a 409 on the next save, with Load latest to take it.
  const [base, setBase] = useState<EditBase>({
    source: template.source ?? null,
    hash: template.sourceHash ?? null,
  });
  // Bumped to remount the code view from the current base.
  const [codeViewKey, setCodeViewKey] = useState(0);

  // Every place the base moves to a server-confirmed source goes through here:
  // the kept source is then no longer behind it.
  const adoptBase = useCallback((next: EditBase) => {
    setBase(next);
    keptNotLoadedRef.current = false;
  }, []);

  // Set when a Visual keep landed but the kept source couldn't be reloaded
  // (cleared when `reloadBase` succeeds), and the retry that reloads it.
  const keptNotLoadedRef = useRef(false);
  const reloadKeptRef = useRef<(() => Promise<boolean>) | null>(null);

  // Set while "Save failed" stands for a refused text edit the island still
  // holds (an exit stopped on it), and only then.
  const textHeldErrorRef = useRef(false);
  // The "Save failed" showing is from a view switch or another exit's keep.
  const keepFailedRef = useRef(false);

  /**
   * Keeps the Visual view's open draft, when it is mounted. False when the
   * draft is still open (a 429, a failure, or a conflict that dropped it), when
   * an edit it waited behind was dropped with its turn, or when a kept source
   * still isn't loaded: the status shows the error and the canvas keeps its
   * message up.
   */
  const keepCanvasDraft = useCallback(async () => {
    if (keptNotLoadedRef.current && !(await reloadKeptRef.current?.())) {
      toast.error("Saved, but couldn't load the saved version", {
        description: "Try again.",
      });
      return false;
    }
    const flush = canvasFlushRef.current;
    if (!flush) {
      return true;
    }
    setSaveStatus("saving");
    const left = await flush();
    textHeldErrorRef.current = left === "text";
    keepFailedRef.current = left !== "saved";
    if (left === "saved") {
      setSaveStatus((s) => (s === "saving" ? "saved" : s));
    } else {
      setSaveStatus("error");
    }
    return left === "saved";
  }, []);

  // A refused text edit ended: discarded or saved, nothing it held is
  // unsaved, so the "Save failed" it caused clears; lost with its frame, it
  // stays.
  const clearRefusedSaveStatus = useCallback((lost: boolean) => {
    const held = textHeldErrorRef.current;
    textHeldErrorRef.current = false;
    if (held && !lost) {
      setSaveStatus((s) => (s === "error" ? "saved" : s));
    }
  }, []);

  // Every change since was undone, so that "Save failed" no longer stands for
  // anything, unless a kept source still isn't loaded or a text edit is held.
  const clearKeepFailure = useCallback(() => {
    const failed = keepFailedRef.current;
    keepFailedRef.current = false;
    if (failed && !(textHeldErrorRef.current || keptNotLoadedRef.current)) {
      setSaveStatus((s) => (s === "error" ? "saved" : s));
    }
  }, []);

  // A conflict toast acts on the tab that raised it: dismiss it when the tab
  // changes or the editor goes away. Leaving Visual keeps its draft first, so
  // the next view starts from the kept source; if it didn't land, stay.
  const handleViewChange = useCallback(
    async (next: CodeTemplateView) => {
      // Code mounts on the text held now, and a conflict's "Load latest" would
      // drop what was typed there: stay until the blank save settles.
      const waitsForBlank = () => next !== "visual" && startingBlankRef.current;
      // A click on the tab already picked changes nothing.
      if (next === chosenView || waitsForBlank()) {
        return;
      }
      dismissSaveConflictToast(templateId);
      if (next !== "visual" && !(await keepCanvasDraft())) {
        return;
      }
      // The save may have started while the keep waited.
      if (waitsForBlank()) {
        return;
      }
      setChosenView(next);
    },
    [chosenView, templateId, keepCanvasDraft]
  );
  useEffect(() => () => dismissSaveConflictToast(templateId), [templateId]);

  // Initialize brand kit selection from persisted template data
  const { setSelectedBrandKitId } = useTemplateStore((state) => state.actions);
  useEffect(() => {
    if (template.brandKitId) {
      setSelectedBrandKitId(template.brandKitId);
    }
  }, [template.brandKitId, setSelectedBrandKitId]);

  // Shared preview HTML state — stays mounted across tab switches.
  // Holds the *raw* compiled HTML with `{{var}}` placeholders intact;
  // we run Handlebars over it just before passing to the iframe.
  const [previewHtml, setPreviewHtml] = useState(template.compiledHtml ?? "");

  // Sync preview when template data changes externally (e.g. AI apply updates cache)
  useEffect(() => {
    setPreviewHtml(template.compiledHtml ?? "");
  }, [template.compiledHtml]);

  // Stable, narrowed view of template.testData. The DB schema types this as
  // `Record<string, unknown> | null` so we coerce nulls to a stable empty
  // object reference. Without the memo, an inline `?? EMPTY_OBJECT` would
  // still work, but using useMemo here means downstream consumers (the
  // SendTestModal preview deps, the renderedPreviewHtml memo) only re-run
  // when the underlying jsonb value actually changes.
  const stableTestData = useMemo(
    () => (template.testData ?? {}) as Record<string, unknown>,
    [template.testData]
  );

  // Stable, narrowed view of template.variables. The jsonb column is typed
  // as `Record<string, unknown>[]` in Drizzle, so we narrow each row to
  // `{ name: string; fallback?: string }` at the boundary. Rows missing a
  // string `name` are dropped — they would render an unusable input
  // otherwise. The narrowing happens once per template change, not per render.
  const stableTemplateVariables = useMemo(() => {
    const raw = (template.variables ?? []) as unknown[];
    const narrowed: Array<{ name: string; fallback?: string }> = [];
    for (const entry of raw) {
      if (typeof entry !== "object" || entry === null) {
        continue;
      }
      const obj = entry as Record<string, unknown>;
      if (typeof obj.name !== "string" || obj.name.length === 0) {
        continue;
      }
      const item: { name: string; fallback?: string } = { name: obj.name };
      if (typeof obj.fallback === "string") {
        item.fallback = obj.fallback;
      }
      narrowed.push(item);
    }
    return narrowed;
  }, [template.variables]);

  // Render Handlebars conditionals and variable substitutions using the
  // template's exported testData so the iframe matches what recipients see.
  const renderedPreviewHtml = useMemo(
    () => renderForPreview(previewHtml, stableTestData),
    [previewHtml, stableTestData]
  );

  // Sender defaults for test email modal
  const [senderDefaults, setSenderDefaults] = useState<SenderDefaults | null>(
    null
  );
  useEffect(() => {
    getSenderDefaultsAction(orgSlug)
      .then((result) => {
        if (result.success) {
          setSenderDefaults(result.defaults);
        }
      })
      .catch(() => {});
  }, [orgSlug]);

  // Mutations
  const updateMutation = useUpdateTemplate(orgSlug, templateId);
  const publishMutation = usePublishTemplate(orgSlug, templateId);
  const unpublishMutation = useUnpublishTemplate(orgSlug, templateId);
  const deleteMutation = useDeleteTemplate(orgSlug);
  const duplicateMutation = useDuplicateTemplate(orgSlug);

  // Handle subject/preview/emailType changes
  const handleSubjectChange = useCallback(
    (newSubject: string, newPreviewText: string, newEmailType: EmailType) => {
      setSubject(newSubject);
      setPreviewText(newPreviewText);
      setEmailType(newEmailType);

      const updates: {
        subject?: string;
        previewText?: string;
        emailType?: EmailType;
      } = {};
      if (newSubject !== template.subject) {
        updates.subject = newSubject;
      }
      if (newPreviewText !== template.previewText) {
        updates.previewText = newPreviewText;
      }
      if (newEmailType !== template.emailType) {
        updates.emailType = newEmailType;
      }
      if (Object.keys(updates).length > 0) {
        updateMutation.mutate(updates);
      }
    },
    [template.subject, template.previewText, template.emailType, updateMutation]
  );

  // Handle publish
  const handlePublish = useCallback(async () => {
    const isFirstPublish = template.status === "DRAFT";
    // Publish what the canvas shows: its open draft is kept first.
    if (!(await keepCanvasDraft())) {
      return;
    }
    try {
      // Save subject first if changed
      if (subject !== template.subject) {
        await updateMutation.mutateAsync({ subject });
      }

      const result = await publishMutation.mutateAsync({});

      toast.success(
        isFirstPublish
          ? "Template published to AWS SES"
          : "Template updated on AWS SES",
        { description: result.message }
      );

      if (isFirstPublish) {
        setShowCelebration(true);
      }
    } catch (error) {
      toast.error("Failed to publish template", {
        description: error instanceof Error ? error.message : "Unknown error",
      });
    }
  }, [
    updateMutation,
    subject,
    publishMutation,
    template.status,
    template.subject,
    keepCanvasDraft,
  ]);

  // Handle unpublish
  const handleUnpublish = useCallback(async () => {
    try {
      const result = await unpublishMutation.mutateAsync();
      toast.success("Template unpublished", {
        description: result.message,
      });
    } catch (error) {
      toast.error("Failed to unpublish template", {
        description: error instanceof Error ? error.message : "Unknown error",
      });
    }
  }, [unpublishMutation]);

  // Handle duplicate
  const handleDuplicate = useCallback(async () => {
    // Duplicate copies the stored source: keep the open Visual draft first.
    if (!(await keepCanvasDraft())) {
      return;
    }
    try {
      const duplicated = await duplicateMutation.mutateAsync(templateId);
      toast.success("Template duplicated", {
        description: `Created "${duplicated.name}"`,
      });
      router.push(`/${orgSlug}/emails/templates/${duplicated.id}`);
    } catch (error) {
      toast.error("Failed to duplicate template", {
        description: error instanceof Error ? error.message : "Unknown error",
      });
    }
  }, [keepCanvasDraft, duplicateMutation, templateId, router, orgSlug]);

  // Handle delete
  const [deleteDialogOpen, setDeleteDialogOpen] = useState(false);

  const handleDeleteConfirm = useCallback(async () => {
    try {
      await deleteMutation.mutateAsync(templateId);
      toast.success("Template deleted");
      router.push(`/${orgSlug}/emails/templates`);
    } catch (error) {
      toast.error("Failed to delete template", {
        description: error instanceof Error ? error.message : "Unknown error",
      });
    }
  }, [deleteMutation, templateId, router, orgSlug]);

  // Handle rename
  const handleRename = useCallback(
    async (name: string, description?: string) => {
      try {
        await updateMutation.mutateAsync({ name, description });
        toast.success("Template renamed");
      } catch (error) {
        toast.error("Failed to rename template", {
          description: error instanceof Error ? error.message : "Unknown error",
        });
      }
    },
    [updateMutation]
  );

  // Handle source save from the code editor
  const handleSourceSaved = useCallback(
    (saved: { source: string; sourceHash: string | null }) => {
      // Hold the saved row so the next autosave doesn't 409 against itself
      adoptBase({ source: saved.source, hash: saved.sourceHash });
      // Invalidate template query cache to refresh data
      queryClient.invalidateQueries({
        queryKey: templateKeys.detail(orgSlug, templateId),
      });
      setSaveStatus("saved");
      setLastSavedAt(new Date());
    },
    [queryClient, orgSlug, templateId, adoptBase]
  );

  // The template row as it is now, which also refreshes the `template` prop.
  // Bounded like the canvas's own calls: a Visual keep, and a text edit's
  // save behind it, wait on this. A timeout also aborts the request, so the
  // next reload sends a new one instead of joining the hung one.
  const fetchLatest = useCallback(async () => {
    const queryKey = templateKeys.detail(orgSlug, templateId);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        queryClient.cancelQueries({ queryKey, exact: true });
        reject(new Error("Timed out loading the template"));
      }, EDITOR_TIMEOUT_MS);
    });
    return Promise.race([
      queryClient.fetchQuery({
        queryKey,
        queryFn: async ({ signal }) => {
          const response = await fetch(
            `/api/${orgSlug}/emails/templates/${templateId}`,
            { signal }
          );
          if (!response.ok) {
            throw new Error("Failed to load template");
          }
          return response.json() as Promise<Template>;
        },
        staleTime: 0,
      }),
      timedOut,
    ]).finally(() => clearTimeout(timer));
  }, [queryClient, orgSlug, templateId]);

  // Refetch the template and move the base to it. Source and hash come from
  // the same response, and the code view remounts from them.
  const reloadBase = useCallback(async () => {
    const latest = await fetchLatest();
    adoptBase({
      source: latest.source ?? null,
      hash: latest.sourceHash ?? null,
    });
    setCodeViewKey((k) => k + 1);
  }, [fetchLatest, adoptBase]);

  // A Visual keep changed the stored source: follow it, so Code, the AI panel
  // and the preview don't work from the source before it.
  // Resolves false when the kept source couldn't be reloaded: the flush then
  // fails, so a view switch doesn't open Code on the old source.
  const handleCanvasKept = useCallback(async () => {
    try {
      await reloadBase();
      queryClient.invalidateQueries({
        queryKey: templateKeys.detail(orgSlug, templateId),
      });
      // A refused text edit the island still holds isn't saved by a keep.
      if (!textHeldErrorRef.current) {
        setSaveStatus("saved");
      }
      setLastSavedAt(new Date());
      return true;
    } catch {
      keptNotLoadedRef.current = true;
      // This "Save failed" stands for the kept source, not a held text edit:
      // the edit ending doesn't clear it.
      textHeldErrorRef.current = false;
      setSaveStatus("error");
      return false;
    }
  }, [reloadBase, queryClient, orgSlug, templateId]);
  reloadKeptRef.current = handleCanvasKept;

  // Conflict action: refetch the template and drop local edits.
  const handleLoadLatest = useCallback(async () => {
    try {
      await reloadBase();
      setSaveStatus("saved");
      toast.success("Loaded the latest version");
    } catch (error) {
      toast.error("Failed to load the latest version", {
        description: error instanceof Error ? error.message : "Unknown error",
      });
    }
  }, [reloadBase]);

  // A restore from version history replaces the source: follow it, edits included
  const handleRestored = useCallback(
    (restored: Template) => {
      adoptBase({
        source: restored.source ?? null,
        hash: restored.sourceHash ?? null,
      });
      setCodeViewKey((k) => k + 1);
    },
    [adoptBase]
  );

  // Save a whole source compiled here (an AI apply, the blank start): the base
  // and the cached template follow the saved row. A conflict is handed back;
  // any other failure throws.
  const saveCompiledSource = useCallback(
    async (
      source: string,
      compiled: CompiledTemplateForSave,
      ifMatch: string | null
    ) => {
      setSaveStatus("saving");
      try {
        const result = await postSaveSource<Template>(
          orgSlug,
          templateId,
          buildSaveSourcePayload(source, compiled, ifMatch)
        );

        if (result.kind === "conflict") {
          setSaveStatus("error");
          return result;
        }

        adoptBase({ source, hash: result.template.sourceHash ?? null });

        // Optimistically update the cache so preview refreshes immediately
        queryClient.setQueryData(
          templateKeys.detail(orgSlug, templateId),
          (old: Template | undefined) =>
            old
              ? {
                  ...old,
                  source,
                  sourceHash: result.template.sourceHash ?? old.sourceHash,
                  compiledHtml: compiled.compiledHtml,
                  variables: compiled.variables,
                  testData: compiled.testData,
                  lastEditedFrom: "dashboard",
                  updatedAt: new Date(),
                }
              : old
        );

        setSaveStatus("saved");
        setLastSavedAt(new Date());
        return { kind: "ok" as const };
      } catch (error) {
        setSaveStatus("error");
        throw error;
      }
    },
    [orgSlug, templateId, queryClient, adoptBase]
  );

  // Handle AI "Apply": save source and update preview. `ifMatch` is the hash
  // the proposal was generated against (or a 409's, for Overwrite). A conflict
  // is handed back to the panel, which owns the proposal and its toast.
  const handleAIApply = useCallback(
    async (
      source: string,
      compiled: CompileResult,
      ifMatch: string | null
    ): Promise<AIApplyOutcome> => {
      try {
        const result = await saveCompiledSource(source, compiled, ifMatch);
        if (result.kind === "ok") {
          toast.success("Template applied");
        }
        return result;
      } catch (error) {
        toast.error("Failed to apply template", {
          description: error instanceof Error ? error.message : "Unknown error",
        });
        return { kind: "error" };
      }
    },
    [saveCompiledSource]
  );

  // A template created without a source (Design with AI, the API, MCP) has no
  // tree for Visual to show, and the empty state's button writes the first
  // one. It is empty only with no HTML either: a save would replace HTML
  // written without a source. save-source refuses tiptap templates.
  const hasSource = base.source !== null || (template.source ?? null) !== null;
  const isEmpty =
    !(hasSource || template.compiledHtml) && template.sourceFormat !== "tiptap";
  const handleStartBlank = useCallback(async () => {
    startingBlankRef.current = true;
    setStartingBlank(true);
    try {
      const compiled = await compileTemplate(BLANK_EMAIL_SOURCE);
      // HTML can be written without a source since this row was loaded, which
      // ifMatch "empty" does not see. Read right before the save.
      const latest = await fetchLatest();
      if (!latest.source && latest.compiledHtml) {
        return;
      }
      const result = await saveCompiledSource(
        BLANK_EMAIL_SOURCE,
        compiled,
        ifMatchFor(base)
      );
      if (result.kind === "conflict") {
        // A source was written elsewhere since this one loaded empty.
        showSaveConflictToast(result, {
          templateId,
          subject: "blank",
          onLoadLatest: handleLoadLatest,
        });
      }
    } catch (error) {
      toast.error("Failed to save", {
        description: error instanceof Error ? error.message : "Unknown error",
      });
    } finally {
      startingBlankRef.current = false;
      setStartingBlank(false);
    }
  }, [base, fetchLatest, saveCompiledSource, templateId, handleLoadLatest]);

  return (
    <>
      <EditorErrorBoundary>
        <div
          className={cn(
            "flex h-[calc(100dvh-var(--header-height)-1rem)] flex-col bg-background md:h-[calc(100dvh-var(--header-height)-1.5rem)]",
            className
          )}
        >
          {/* Toolbar */}
          <CodeTemplateToolbar
            emailType={emailType}
            isPublishing={
              publishMutation.isPending || unpublishMutation.isPending
            }
            lastSavedAt={lastSavedAt}
            onDelete={() => setDeleteDialogOpen(true)}
            onDuplicate={handleDuplicate}
            onPublish={handlePublish}
            onRename={handleRename}
            onSendTest={async () => {
              if (await keepCanvasDraft()) {
                setShowSendTestModal(true);
              }
            }}
            onSubjectChange={handleSubjectChange}
            onToggleVersionHistory={() => setShowVersionHistory((v) => !v)}
            onUnpublish={handleUnpublish}
            onViewChange={handleViewChange}
            orgSlug={orgSlug}
            previewText={previewText}
            saveStatus={saveStatus}
            showVersionHistory={showVersionHistory}
            subject={subject}
            template={template}
            view={view}
            views={VIEWS}
          />

          {/* Content Area: Visual replaces both panels (inspector + canvas);
              otherwise the left panel swaps and the preview stays mounted */}
          <div className="flex min-h-0 flex-1 overflow-hidden">
            {view === "visual" ? (
              <CanvasView
                emptyState={
                  isEmpty ? (
                    <EmptyTemplateView
                      onOpenCode={() => handleViewChange("code")}
                      onStart={handleStartBlank}
                      starting={startingBlank}
                    />
                  ) : undefined
                }
                flushRef={canvasFlushRef}
                hasSource={hasSource}
                onKept={handleCanvasKept}
                onNothingToKeep={clearKeepFailure}
                onOpenCode={() => handleViewChange("code")}
                onRefusedTextEnded={clearRefusedSaveStatus}
                orgSlug={orgSlug}
                templateId={templateId}
              />
            ) : (
              <ResizablePanelGroup className="flex-1" direction="horizontal">
                {/* Left Panel: AI chat or Monaco editor */}
                <ResizablePanel defaultSize={50} minSize={30}>
                  {view === "design" ? (
                    <div
                      className="contents"
                      onKeyDownCapture={pickDesign}
                      onPointerDownCapture={pickDesign}
                    >
                      <CodeTemplateAIPanel
                        aiConversationId={template.aiConversationId ?? null}
                        currentHash={ifMatchFor(base)}
                        currentSource={base.source ?? ""}
                        onApply={handleAIApply}
                        onLoadLatest={handleLoadLatest}
                        orgSlug={orgSlug}
                        templateId={templateId}
                      />
                    </div>
                  ) : (
                    <CodeTemplateCodeView
                      base={base}
                      key={codeViewKey}
                      onLoadLatest={handleLoadLatest}
                      onPreviewUpdate={setPreviewHtml}
                      onSourceSaved={handleSourceSaved}
                      orgSlug={orgSlug}
                      template={template}
                      templateId={templateId}
                    />
                  )}
                </ResizablePanel>

                <ResizableHandle withHandle />

                {/* Right Panel: always-mounted preview */}
                <ResizablePanel defaultSize={50} minSize={25}>
                  <CodeTemplatePreview html={renderedPreviewHtml} />
                </ResizablePanel>
              </ResizablePanelGroup>
            )}

            {/* Version History Sidebar — outside ResizablePanelGroup to avoid dynamic panel issues */}
            {showVersionHistory && (
              <div className="h-full w-72 shrink-0 overflow-y-auto">
                <VersionHistoryPanel
                  onRestored={handleRestored}
                  orgSlug={orgSlug}
                  templateId={templateId}
                />
              </div>
            )}
          </div>

          {/* Send Test Modal — pass compiled HTML + variables + testData so the modal can render
              variable inputs, seed defaults, and produce a real preview via
              Handlebars (matching what recipients see at send time).
              stableTestData / stableTemplateVariables are memoized at the top
              of this component so prop references stay stable across renders
              — without that, the modal's variableDefaults memo + form-reset
              effect would re-fire on every parent render and wipe user input. */}
          <SendTestModal
            compiledHtml={previewHtml}
            defaultFrom={senderDefaults?.defaultFrom}
            defaultFromName={senderDefaults?.defaultFromName}
            isOpen={showSendTestModal}
            onClose={() => setShowSendTestModal(false)}
            orgSlug={orgSlug}
            templateId={templateId}
            templateTestData={stableTestData}
            templateVariables={stableTemplateVariables}
          />
        </div>
      </EditorErrorBoundary>

      <DeleteConfirmDialog
        description="Are you sure you want to delete this template? This action cannot be undone."
        loading={deleteMutation.isPending}
        onConfirm={handleDeleteConfirm}
        onOpenChange={setDeleteDialogOpen}
        open={deleteDialogOpen}
        title="Delete Template"
      />

      <SuccessCelebration
        message="Template published!"
        onComplete={() => setShowCelebration(false)}
        show={showCelebration}
      />
    </>
  );
}
