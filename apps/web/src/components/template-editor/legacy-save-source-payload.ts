// Legacy save-source body for orgs outside the `template-editor` rollout.
// Delete this file when `template-editor` goes GA.

import {
  buildSaveSourcePayload,
  type CompiledTemplateForSave,
} from "@/lib/save-source-payload";

/**
 * The body the code tab sent before saves carried `ifMatch`: no `ifMatch` key,
 * so the route saves last-write-wins as it did then.
 */
export function buildLegacySaveSourcePayload(
  source: string,
  compiled: CompiledTemplateForSave
) {
  const { ifMatch: _ifMatch, ...legacyPayload } = buildSaveSourcePayload(
    source,
    compiled,
    null
  );
  return legacyPayload;
}
