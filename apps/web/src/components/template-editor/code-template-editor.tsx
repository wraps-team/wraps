"use client";

import { useQueryClient } from "@tanstack/react-query";
import type { EmailType, Template } from "@wraps/db";
import {
  ResizableHandle,
  ResizablePanel,
  ResizablePanelGroup,
} from "@wraps/ui/components/ui/resizable";
import dynamic from "next/dynamic";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useMemo, useState } from "react";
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
import type { CompileResult } from "@/lib/compile-template";
import { renderForPreview } from "@/lib/handlebars";
import {
  buildSaveSourcePayload,
  postSaveSource,
} from "@/lib/save-source-payload";
import { cn } from "@/lib/utils";
import { useTemplateStore } from "@/stores/template-store";
import { CodeTemplateAIPanel } from "./code-template-ai-panel";
import { CodeTemplatePreview } from "./code-template-preview";
import {
  CodeTemplateToolbar,
  type CodeTemplateView,
} from "./code-template-toolbar";
import { EditorErrorBoundary } from "./editor-error-boundary";
import { showSaveConflictToast } from "./save-conflict-toast";
import type { SaveStatus } from "./save-status-indicator";
import { VersionHistoryPanel } from "./version-history-panel";

const CodeTemplateCodeView = dynamic(
  () => import("./code-template-code-view").then((m) => m.CodeTemplateCodeView),
  { ssr: false }
);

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
  const [view, setView] = useState<CodeTemplateView>("design");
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

  // The sourceHash this editor last loaded or saved. Every save sends it as
  // `ifMatch`, so a commit made elsewhere (MCP, CLI) is refused with a 409
  // instead of being overwritten. It deliberately does not follow `template`
  // prop refreshes: those can carry someone else's commit.
  const [heldHash, setHeldHash] = useState<string | null>(
    template.sourceHash ?? null
  );
  // Bumped by "Load latest" to remount the code view with fresh state.
  const [codeViewKey, setCodeViewKey] = useState(0);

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
  }, [duplicateMutation, templateId, router, orgSlug]);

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

  // Handle source save from code editor or AI
  const handleSourceSaved = useCallback(
    (saved?: Pick<Template, "sourceHash">) => {
      // Hold the saved row's hash so the next autosave doesn't 409 against itself
      if (saved) {
        setHeldHash(saved.sourceHash ?? null);
      }
      // Invalidate template query cache to refresh data
      queryClient.invalidateQueries({
        queryKey: templateKeys.detail(orgSlug, templateId),
      });
      setSaveStatus("saved");
      setLastSavedAt(new Date());
    },
    [queryClient, orgSlug, templateId]
  );

  // Conflict action: refetch the template and drop local edits
  const handleLoadLatest = useCallback(async () => {
    try {
      const latest = await queryClient.fetchQuery({
        queryKey: templateKeys.detail(orgSlug, templateId),
        queryFn: async () => {
          const response = await fetch(
            `/api/${orgSlug}/emails/templates/${templateId}`
          );
          if (!response.ok) {
            throw new Error("Failed to load template");
          }
          return response.json() as Promise<Template>;
        },
        staleTime: 0,
      });
      setHeldHash(latest.sourceHash ?? null);
      setCodeViewKey((k) => k + 1);
      setSaveStatus("saved");
      toast.success("Loaded the latest version");
    } catch (error) {
      toast.error("Failed to load the latest version", {
        description: error instanceof Error ? error.message : "Unknown error",
      });
    }
  }, [queryClient, orgSlug, templateId]);

  // Handle AI "Apply" — save source and update preview
  const handleAIApply = useCallback(
    async (
      source: string,
      compiled: CompileResult,
      ifMatchOverride?: string | null
    ) => {
      setSaveStatus("saving");
      try {
        const result = await postSaveSource<Template>(
          orgSlug,
          templateId,
          buildSaveSourcePayload(
            source,
            compiled,
            ifMatchOverride === undefined ? heldHash : ifMatchOverride
          )
        );

        if (result.kind === "conflict") {
          setSaveStatus("error");
          showSaveConflictToast(result, {
            onOverwrite: () =>
              handleAIApply(source, compiled, result.sourceHash),
            onLoadLatest: handleLoadLatest,
          });
          return;
        }

        setHeldHash(result.template.sourceHash ?? null);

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
        toast.success("Template applied");
      } catch (error) {
        setSaveStatus("error");
        toast.error("Failed to apply template", {
          description: error instanceof Error ? error.message : "Unknown error",
        });
      }
    },
    [orgSlug, templateId, queryClient, heldHash, handleLoadLatest]
  );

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
            onSendTest={() => setShowSendTestModal(true)}
            onSubjectChange={handleSubjectChange}
            onToggleVersionHistory={() => setShowVersionHistory((v) => !v)}
            onUnpublish={handleUnpublish}
            onViewChange={setView}
            orgSlug={orgSlug}
            previewText={previewText}
            saveStatus={saveStatus}
            showVersionHistory={showVersionHistory}
            subject={subject}
            template={template}
            view={view}
          />

          {/* Content Area: left panel swaps, right panel (preview) stays mounted */}
          <div className="flex min-h-0 flex-1 overflow-hidden">
            <ResizablePanelGroup className="flex-1" direction="horizontal">
              {/* Left Panel: AI chat or Monaco editor */}
              <ResizablePanel defaultSize={50} minSize={30}>
                {view === "design" ? (
                  <CodeTemplateAIPanel
                    aiConversationId={template.aiConversationId ?? null}
                    currentSource={template.source ?? ""}
                    onApply={handleAIApply}
                    orgSlug={orgSlug}
                    templateId={templateId}
                  />
                ) : (
                  <CodeTemplateCodeView
                    ifMatch={heldHash}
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

            {/* Version History Sidebar — outside ResizablePanelGroup to avoid dynamic panel issues */}
            {showVersionHistory && (
              <div className="h-full w-72 shrink-0 overflow-y-auto">
                <VersionHistoryPanel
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
