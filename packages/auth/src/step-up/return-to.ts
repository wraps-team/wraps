/**
 * Where `/step-up/complete` may send the browser back to: a path on our own
 * origin, never anything a browser could read as another host.
 */

/** Backslash or an ASCII control character (browsers strip or reinterpret them). */
function hasUnsafeChar(value: string): boolean {
  for (const char of value) {
    const code = char.charCodeAt(0);
    if (char === "\\" || code <= 0x1f || code === 0x7f) {
      return true;
    }
  }
  return false;
}

/**
 * Returns the `pathname + search` to store, or null to refuse. Rejects a
 * backslash or control character in the raw value or after one decode, any
 * value not starting with a single `/` (so `evil` can't resolve relative to
 * `/api/auth/`), anything that resolves off `baseURL`'s origin, and any
 * normalised result that isn't a single-`/` path.
 */
export function safeReturnTo(raw: string, baseURL: string): string | null {
  let decoded: string;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    return null;
  }
  if (hasUnsafeChar(raw) || hasUnsafeChar(decoded)) {
    return null;
  }
  if (!raw.startsWith("/") || raw.startsWith("//")) {
    return null;
  }
  let url: URL;
  try {
    url = new URL(raw, baseURL);
  } catch {
    return null;
  }
  if (url.origin !== new URL(baseURL).origin) {
    return null;
  }
  // Check what we store, not only what we got: dot segments normalise
  // `/.//evil.com` to `//evil.com`, which a browser reads as another host.
  const out = url.pathname + url.search;
  if (!out.startsWith("/") || out.startsWith("//") || out.includes("\\")) {
    return null;
  }
  return out;
}
