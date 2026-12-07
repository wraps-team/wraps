import { toast } from "sonner";
import type { SaveSourceConflict } from "@/lib/save-source-payload";

const SOURCES: Record<string, string> = {
  mcp: "an agent",
  cli: "the CLI",
  dashboard: "another dashboard session",
};

/**
 * Tell the person the template changed since they loaded it, and let them
 * choose. Nothing is overwritten or retried until they click "Overwrite".
 */
export function showSaveConflictToast(
  conflict: SaveSourceConflict,
  actions: { onLoadLatest: () => void; onOverwrite: () => void }
) {
  const by = conflict.lastEditedFrom
    ? (SOURCES[conflict.lastEditedFrom] ?? conflict.lastEditedFrom)
    : "someone else";
  toast.warning("This template changed elsewhere", {
    description: `It was edited by ${by} after you opened it. Your edits are still here and were not saved.`,
    duration: Number.POSITIVE_INFINITY,
    action: { label: "Overwrite", onClick: actions.onOverwrite },
    cancel: { label: "Load latest", onClick: actions.onLoadLatest },
  });
}
