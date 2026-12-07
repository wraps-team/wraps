/**
 * Build the request body for POST /api/[orgSlug]/emails/templates/[id]/save-source.
 *
 * Centralized so handleSave (manual save) and handleAIApply (AI apply)
 * can't drift — the AI path used to forget `variables` and `testData`,
 * silently wiping them on every apply.
 */

export type CompiledTemplateForSave = {
  compiledHtml: string;
  compiledText: string;
  variables: Array<{ name: string; fallback?: string }>;
  testData: Record<string, unknown>;
};

export type SaveSourcePayload = {
  source: string;
  compiledHtml: string;
  compiledText: string;
  variables: Array<{ name: string; fallback?: string }>;
  testData: Record<string, unknown>;
  ifMatch: string | null;
};

/**
 * `ifMatch` is the sourceHash the editor last loaded or saved. It is required
 * so a caller cannot forget it: the route treats a missing value as
 * last-write-wins, which silently overwrites a commit made elsewhere (MCP,
 * CLI). Pass `null` only when the row has no sourceHash yet.
 */
export function buildSaveSourcePayload(
  source: string,
  compiled: CompiledTemplateForSave,
  ifMatch: string | null
): SaveSourcePayload {
  return {
    ifMatch,
    source,
    compiledHtml: compiled.compiledHtml,
    compiledText: compiled.compiledText,
    variables: compiled.variables,
    testData: compiled.testData,
  };
}

export type SaveSourceConflict = {
  sourceHash: string | null;
  updatedAt: string;
  lastEditedFrom: string | null;
};

export type SaveSourceResult<T = { sourceHash?: string | null }> =
  | { kind: "ok"; template: T }
  | ({ kind: "conflict" } & SaveSourceConflict);

/**
 * POST the payload. A 409 resolves to `{ kind: "conflict" }` instead of
 * throwing, so callers cannot treat it as a generic failure and retry blindly.
 * Any other non-2xx throws with the server's message.
 */
export async function postSaveSource<T = { sourceHash?: string | null }>(
  orgSlug: string,
  templateId: string,
  payload: SaveSourcePayload
): Promise<SaveSourceResult<T>> {
  const resp = await fetch(
    `/api/${orgSlug}/emails/templates/${templateId}/save-source`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    }
  );
  if (resp.status === 409) {
    const data = await resp.json();
    return {
      kind: "conflict",
      sourceHash: data.sourceHash ?? null,
      updatedAt: data.updatedAt,
      lastEditedFrom: data.lastEditedFrom ?? null,
    };
  }
  if (!resp.ok) {
    const data = await resp.json();
    throw new Error(data.error || "Save failed");
  }
  const { template } = await resp.json();
  return { kind: "ok", template };
}
