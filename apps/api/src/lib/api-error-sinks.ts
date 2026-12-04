/**
 * Incident sinks for the API error handler. Sentry and PostHog always fire
 * together, so they are one dependency from the handler's point of view.
 */

import * as Sentry from "@sentry/aws-serverless";
import type { ApiErrorContext, ApiErrorSinks } from "./error-handler";
import { log } from "./logger";
import { getPostHogClient } from "./posthog";

/**
 * Report a 5xx. Sentry gets the full context. PostHog gets an `api_error`
 * event with codes and the registered route pattern only: never the raw path or the
 * URL (path segments and query strings carry
 * customer data), the error message (Drizzle errors carry bound params) or
 * the stack.
 */
export function captureApiError(error: Error, context: ApiErrorContext) {
  Sentry.captureException(error, { extra: { ...context } });
  const { organizationId } = context;
  getPostHogClient().capture({
    distinctId: organizationId ?? "api",
    event: "api_error",
    properties: {
      route: context.route,
      method: context.method,
      status: context.status,
      error_type: error.name || "Error",
      ...(organizationId ? { organization_id: organizationId } : {}),
    },
    ...(organizationId ? { groups: { organization: organizationId } } : {}),
  });
}

export const apiErrorSinks: ApiErrorSinks = {
  log,
  captureException: captureApiError,
};
