"use client";

import MonacoEditor from "@monaco-editor/react";
import type { Template } from "@wraps/db";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@wraps/ui/components/ui/tooltip";
import {
  AlertTriangle,
  Check,
  Copy,
  Download,
  Loader2,
  RotateCcw,
  Save,
} from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { compileTemplate } from "@/lib/compile-template";
import {
  buildSaveSourcePayload,
  postSaveSource,
} from "@/lib/save-source-payload";
import { configureMonacoForReactEmail } from "./monaco-react-email";
import {
  dismissSaveConflictToast,
  showSaveConflictToast,
} from "./save-conflict-toast";

const STARTER_SOURCE = `import { Body, Container, Head, Html, Tailwind, Text } from "@react-email/components";

export default function Email() {
  return (
    <Html>
      <Head />
      <Tailwind>
        <Body className="bg-background font-sans">
          <Container className="mx-auto max-w-[600px] py-10">
            <Text className="text-foreground text-base">
              Start writing your email here.
            </Text>
          </Container>
        </Body>
      </Tailwind>
    </Html>
  );
}
`;

/** A source and the sourceHash that describes it. */
export type EditBase = { source: string | null; hash: string | null };

type CodeTemplateCodeViewProps = {
  template: Template;
  orgSlug: string;
  templateId: string;
  /**
   * The source and sourceHash the editor last loaded or saved. The view keeps
   * its own copy as the base of the person's edits: it adopts a new one only
   * while it has no edits, and every save sends its copy's hash as `ifMatch`.
   */
  base: EditBase;
  onSourceSaved?: (saved: {
    source: string;
    sourceHash: string | null;
  }) => void;
  /** Refetch the template and remount this view, discarding local edits. */
  onLoadLatest: () => void;
  onPreviewUpdate: (html: string) => void;
};

const sourceOf = (base: EditBase) => base.source ?? STARTER_SOURCE;

export function CodeTemplateCodeView({
  template,
  orgSlug,
  templateId,
  base,
  onSourceSaved,
  onLoadLatest,
  onPreviewUpdate,
}: CodeTemplateCodeViewProps) {
  const [copied, setCopied] = useState(false);
  const [isSaving, setIsSaving] = useState(false);
  // The edited text and the base it was edited from, in one state, so every
  // update sees both and a save always sends a hash that describes the text's
  // starting point.
  const [doc, setDoc] = useState(() => ({ text: sourceOf(base), base }));
  const editedSource = doc.text;
  const [compileError, setCompileError] = useState<string | null>(null);
  const [previewError, setPreviewError] = useState<string | null>(null);
  // Set on a 409: autosave stays off until a save succeeds or the person
  // chooses Load latest / Overwrite.
  const [conflicted, setConflicted] = useState(false);

  const originalSource = sourceOf(doc.base);
  const filePath = template.cliProjectPath ?? "template.tsx";

  const hasChanges = editedSource !== originalSource;

  // A new base from the editor (this session's save or AI apply) is adopted,
  // source and hash together, only while there are no edits. With edits both
  // stay, so the next save conflicts instead of overwriting.
  const { source: nextSource, hash: nextHash } = base;
  useEffect(() => {
    setDoc((current) => {
      if (
        current.base.source === nextSource &&
        current.base.hash === nextHash
      ) {
        return current;
      }
      if (current.text !== sourceOf(current.base)) {
        return current;
      }
      const next = { source: nextSource, hash: nextHash };
      return { text: sourceOf(next), base: next };
    });
  }, [nextSource, nextHash]);

  // The conflict toast acts on this view's edits; it can't outlive the view.
  useEffect(() => () => dismissSaveConflictToast(templateId), [templateId]);

  // Copy source to clipboard
  const handleCopy = async () => {
    const textToCopy = editedSource || originalSource;
    try {
      await navigator.clipboard.writeText(textToCopy);
      setCopied(true);
      toast.success("Code copied to clipboard");
      setTimeout(() => setCopied(false), 2000);
    } catch {
      toast.error("Failed to copy to clipboard");
    }
  };

  // Download source file
  const handleDownload = () => {
    const filename = filePath.split("/").pop() ?? "template.tsx";
    const textToDownload = editedSource || originalSource;
    const blob = new Blob([textToDownload], { type: "text/plain" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
    toast.success(`Downloaded ${filename}`);
  };

  // Discard changes
  const handleDiscard = () => {
    setConflicted(false);
    setDoc((current) => ({ ...current, text: sourceOf(current.base) }));
    setCompileError(null);
    setPreviewError(null);
    onPreviewUpdate(template.compiledHtml ?? "");
  };

  // Save: compile then save. `ifMatchOverride` is only passed by the
  // conflict toast's Overwrite action.
  const handleSave = useCallback(
    async (ifMatchOverride?: string | null) => {
      const { text, base: editBase } = doc;
      if (!hasChanges || isSaving) {
        return;
      }

      setIsSaving(true);
      setCompileError(null);

      try {
        // Step 1: Compile in-browser (no server-side code execution)
        const compiled = await compileTemplate(text);

        // Step 2: Save
        const result = await postSaveSource<Template>(
          orgSlug,
          templateId,
          buildSaveSourcePayload(
            text,
            compiled,
            ifMatchOverride === undefined ? editBase.hash : ifMatchOverride
          )
        );

        if (result.kind === "conflict") {
          setConflicted(true);
          showSaveConflictToast(result, {
            templateId,
            subject: "edits",
            onOverwrite: () => handleSaveRef.current(result.sourceHash),
            onLoadLatest,
          });
          return;
        }

        setConflicted(false);
        const savedHash = result.template.sourceHash ?? null;
        // The saved text is the new base; anything typed since stays an edit
        setDoc((current) => ({
          ...current,
          base: { source: text, hash: savedHash },
        }));

        // Update preview via parent
        onPreviewUpdate(compiled.compiledHtml);

        toast.success("Template saved");

        // Notify parent
        onSourceSaved?.({ source: text, sourceHash: savedHash });
      } catch (error) {
        const message =
          error instanceof Error ? error.message : "Failed to save";
        if (message.includes("Cannot require")) {
          const hint =
            "This template uses shared components. Push changes via CLI: wraps email templates push";
          setCompileError(hint);
          toast.error("Cannot save in browser", { description: hint });
        } else {
          setCompileError(message);
          toast.error("Failed to save", { description: message });
        }
      } finally {
        setIsSaving(false);
      }
    },
    [
      hasChanges,
      isSaving,
      doc,
      orgSlug,
      templateId,
      onSourceSaved,
      onLoadLatest,
      onPreviewUpdate,
    ]
  );

  // The conflict toast outlives the render that created it; it must call the
  // latest handleSave, not a stale closure.
  const handleSaveRef = useRef(handleSave);
  handleSaveRef.current = handleSave;

  // Cmd+S keyboard shortcut
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key === "s") {
        e.preventDefault();
        handleSave();
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [handleSave]);

  // Show stored compiled HTML on initial mount (avoids recompiling CLI-pushed templates
  // that use shared components the browser compiler can't resolve)
  const initializedRef = useRef(false);
  useEffect(() => {
    if (!initializedRef.current && template.compiledHtml) {
      initializedRef.current = true;
      onPreviewUpdate(template.compiledHtml);
    }
  }, [template.compiledHtml, onPreviewUpdate]);

  // Live preview: debounced compile as you type
  const previewTimerRef = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => {
    if (!(editedSource && initializedRef.current)) {
      return;
    }
    // Skip recompiling if source hasn't changed from the stored version
    if (editedSource === originalSource) {
      return;
    }

    clearTimeout(previewTimerRef.current);
    previewTimerRef.current = setTimeout(async () => {
      try {
        const compiled = await compileTemplate(editedSource);
        onPreviewUpdate(compiled.compiledHtml);
        setPreviewError(null);
      } catch (error) {
        const message =
          error instanceof Error ? error.message : "Compile error";
        if (message.includes("Cannot require")) {
          setPreviewError(
            "This template uses shared components that can only be compiled via CLI. Push changes with: wraps email templates push"
          );
        } else {
          setPreviewError(message);
        }
      }
    }, 1000);

    return () => clearTimeout(previewTimerRef.current);
  }, [editedSource, originalSource, onPreviewUpdate]);

  // Auto-save: 1 minute after last source change
  const autoSaveTimerRef = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => {
    if (!hasChanges || isSaving || conflicted) {
      return;
    }

    clearTimeout(autoSaveTimerRef.current);
    autoSaveTimerRef.current = setTimeout(() => {
      handleSave();
    }, 60_000);

    return () => clearTimeout(autoSaveTimerRef.current);
  }, [hasChanges, isSaving, conflicted, handleSave]);

  return (
    <div className="flex h-full flex-col">
      {/* Editor Header */}
      <div className="flex items-center justify-between border-b bg-muted/30 px-3 py-2">
        <div className="flex items-center gap-2 text-muted-foreground text-sm">
          <span className="font-mono text-xs">{filePath}</span>
          {hasChanges && (
            <span className="rounded bg-warning/10 px-1.5 py-0.5 text-warning text-xs">
              Modified
            </span>
          )}
        </div>
        <div className="flex items-center gap-1">
          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                className="h-8"
                disabled={!hasChanges || isSaving}
                onClick={() => handleSave()}
                size="sm"
                variant="default"
              >
                {isSaving ? (
                  <Loader2 className="mr-1 h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Save className="mr-1 h-3.5 w-3.5" />
                )}
                Save
              </Button>
            </TooltipTrigger>
            <TooltipContent>Save changes (Cmd+S)</TooltipContent>
          </Tooltip>

          {hasChanges && (
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  className="h-8"
                  disabled={isSaving}
                  onClick={handleDiscard}
                  size="sm"
                  variant="outline"
                >
                  <RotateCcw className="mr-1 h-3.5 w-3.5" />
                  Discard
                </Button>
              </TooltipTrigger>
              <TooltipContent>Discard changes</TooltipContent>
            </Tooltip>
          )}

          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                onClick={handleCopy}
                size="icon-sm"
                variant={copied ? "secondary" : "ghost"}
              >
                {copied ? (
                  <Check className="h-3.5 w-3.5" />
                ) : (
                  <Copy className="h-3.5 w-3.5" />
                )}
              </Button>
            </TooltipTrigger>
            <TooltipContent>
              {copied ? "Copied!" : "Copy to clipboard"}
            </TooltipContent>
          </Tooltip>

          <Tooltip>
            <TooltipTrigger asChild>
              <Button onClick={handleDownload} size="icon-sm" variant="ghost">
                <Download className="h-3.5 w-3.5" />
              </Button>
            </TooltipTrigger>
            <TooltipContent>Download file</TooltipContent>
          </Tooltip>
        </div>
      </div>

      {/* Compile Error Banner (save errors — red) */}
      {compileError && (
        <div className="flex items-start gap-2 border-b bg-destructive/10 px-3 py-2">
          <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-destructive" />
          <p className="text-destructive text-xs">{compileError}</p>
        </div>
      )}

      {/* Preview Error Banner (live preview errors — amber) */}
      {previewError && !compileError && (
        <div className="flex items-start gap-2 border-b bg-warning/10 px-3 py-2">
          <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-warning" />
          <p className="text-warning text-xs">{previewError}</p>
        </div>
      )}

      {/* Monaco Editor */}
      <div className="flex-1 overflow-hidden">
        <MonacoEditor
          beforeMount={configureMonacoForReactEmail}
          defaultLanguage="typescript"
          height="100%"
          language="typescript"
          onChange={(value) => {
            if (value !== undefined) {
              setDoc((current) => ({ ...current, text: value }));
            }
          }}
          options={{
            automaticLayout: true,
            fontSize: 13,
            fontFamily: "JetBrains Mono, Menlo, Monaco, monospace",
            lineNumbers: "on",
            minimap: { enabled: false },
            padding: { top: 16, bottom: 16 },
            readOnly: false,
            scrollBeyondLastLine: false,
            wordWrap: "on",
            tabSize: 2,
            renderLineHighlight: "line",
            cursorStyle: "line",
            cursorBlinking: "blink",
          }}
          path="template.tsx"
          theme="vs-dark"
          value={editedSource}
        />
      </div>

      {/* Footer */}
      <div className="border-t bg-muted/30 px-3 py-2">
        <p className="text-muted-foreground text-xs">
          Press{" "}
          <kbd className="rounded border bg-muted px-1 font-mono text-[10px]">
            Cmd+S
          </kbd>{" "}
          to save
        </p>
      </div>
    </div>
  );
}
