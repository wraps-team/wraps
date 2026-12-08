/**
 * The `ifMatch` that means "the stored template has no source yet". A
 * template created empty has no sourceHash, and a null `ifMatch` is
 * last-write-wins, so its first save could overwrite a source written
 * elsewhere in the meantime. This value can't collide with a hex sha256.
 *
 * Served alone as `@wraps/template-store/if-match` so the browser can import
 * it without the store. This module must not import anything.
 */
export const IF_MATCH_EMPTY = "empty";
