import type { Template } from "@wraps/db";
import { toast } from "sonner";
import type { SaveSourceConflict } from "@/lib/save-source-payload";

// Keyed by the db type so a new origin fails to compile until it is named.
// Hosted MCP and template ops commit as "api".
// "dashboard" can be this person's own earlier save (a restore, a late AI
// apply), so it names the place, not another session.
const SOURCES: Record<NonNullable<Template["lastEditedFrom"]>, string> = {
  api: "the API or an agent",
  cli: "the CLI",
  dashboard: "the dashboard",
};

const conflictToastId = (templateId: string) => `save-conflict-${templateId}`;

export function dismissSaveConflictToast(templateId: string) {
  toast.dismiss(conflictToastId(templateId));
}

/**
 * Tell the person the template changed since they last loaded or saved it, and
 * let them choose. Nothing is overwritten or retried until they click
 * "Overwrite". "Load latest" confirms here so no caller can skip the prompt.
 * A stable id makes a repeat conflict replace the toast instead of stacking.
 */
export function showSaveConflictToast(
  conflict: SaveSourceConflict,
  options: {
    templateId: string;
    /** "ai-from-code-tab": an AI apply that conflicted after a switch to the code tab. */
    subject: "edits" | "ai" | "ai-from-code-tab";
    onLoadLatest: () => void;
    onOverwrite: () => void;
  }
) {
  const by = conflict.lastEditedFrom
    ? (SOURCES[conflict.lastEditedFrom as keyof typeof SOURCES] ??
      conflict.lastEditedFrom)
    : null;
  const saved = by
    ? `A newer version was saved from ${by} since you last loaded or saved it.`
    : "A newer version was saved since you last loaded or saved it.";
  const isAi = options.subject !== "edits";
  const description = isAi
    ? `${saved} Load latest discards the AI's change; Overwrite replaces the newer version with it.`
    : `${saved} Your edits are not saved. Load latest discards them; Overwrite replaces the newer version with yours.`;
  const prompts = {
    edits: "Discard your unsaved edits and load the latest version?",
    ai: "Discard the AI's change and load the latest version?",
    "ai-from-code-tab":
      "Discard the AI's change and any unsaved edits in the code tab, and load the latest version?",
  };

  toast.warning(
    isAi ? "The AI's change wasn't applied" : "This template changed elsewhere",
    {
      id: conflictToastId(options.templateId),
      description,
      duration: Number.POSITIVE_INFINITY,
      action: { label: "Overwrite", onClick: options.onOverwrite },
      cancel: {
        label: "Load latest",
        onClick: () => {
          if (window.confirm(prompts[options.subject])) {
            options.onLoadLatest();
          }
        },
      },
    }
  );
}
