import type { Template } from "@wraps/db";
import { toast } from "sonner";
import type { SaveSourceConflict } from "@/lib/save-source-payload";

// Keyed by the db type so a new origin fails to compile until it is named.
// Hosted MCP and template ops commit as "api".
const SOURCES: Record<NonNullable<Template["lastEditedFrom"]>, string> = {
  api: "the API or an agent",
  cli: "the CLI",
  dashboard: "another dashboard session",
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
    subject: "edits" | "ai";
    onLoadLatest: () => void;
    onOverwrite: () => void;
  }
) {
  const by = conflict.lastEditedFrom
    ? (SOURCES[conflict.lastEditedFrom as keyof typeof SOURCES] ??
      conflict.lastEditedFrom)
    : "Someone";
  const isAi = options.subject === "ai";
  const description = isAi
    ? `${capitalize(by)} saved a newer version since you last loaded or saved it. Load latest discards the AI's change; Overwrite replaces the newer version with it.`
    : `${capitalize(by)} saved a newer version since you last loaded or saved it. Your edits are not saved. Load latest discards them; Overwrite replaces the newer version with yours.`;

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
          const prompt = isAi
            ? "Discard the AI's change and load the latest version?"
            : "Discard your unsaved edits and load the latest version?";
          if (window.confirm(prompt)) {
            options.onLoadLatest();
          }
        },
      },
    }
  );
}

function capitalize(text: string) {
  return text.charAt(0).toUpperCase() + text.slice(1);
}
