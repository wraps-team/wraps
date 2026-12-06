/**
 * The client address recorded on an audit row.
 *
 * `x-source-ip` comes first: the Lambda handler sets it from API Gateway's
 * `requestContext.http.sourceIp` after copying the client's headers
 * (`lambda.ts`), so a client cannot supply it. Without it, the rightmost
 * `X-Forwarded-For` entry, the one the last proxy appended. Null when neither
 * header is present, never a placeholder.
 *
 * Every audit write takes its address from here; no route reads
 * `X-Forwarded-For` itself (`audit-ip-single-source.test.ts`).
 */
export function auditIp(request: Request): string | null {
  const sourceIp = request.headers.get("x-source-ip")?.trim();
  if (sourceIp) {
    return sourceIp;
  }
  const rightmost = request.headers
    .get("x-forwarded-for")
    ?.split(",")
    .at(-1)
    ?.trim();
  return rightmost ? rightmost : null;
}
