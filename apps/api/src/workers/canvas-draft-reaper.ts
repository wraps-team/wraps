/**
 * Canvas Draft Reaper Worker
 *
 * Scheduled Lambda, every 15 minutes in production: keeps (or, when it can't
 * be kept, discards) dashboard canvas drafts idle for over an hour. See
 * services/canvas-draft-reaper.ts.
 */

// Initialize Sentry before all other imports
import "../lib/sentry";

import { withMonitor, wrapHandler } from "@sentry/aws-serverless";
import { closeDbConnection } from "@wraps/db";
import type { Context, Handler } from "aws-lambda";
import { flushLogger, log } from "../lib/logger";
import { reapIdleCanvasDrafts } from "../services/canvas-draft-reaper";
import { CRON_MONITOR_DEFAULTS, CRON_MONITORS } from "./cron-monitors";

/** Stop taking drafts once less than this much of the Lambda's time is left. */
const STOP_BEFORE_TIMEOUT_MS = 30_000;

export const handler: Handler = wrapHandler(
  async (_event: unknown, context: Context) =>
    withMonitor(
      "canvas-draft-reaper",
      async () => {
        try {
          // A keep compiles in the renderer. Without it the compile is
          // refused and the keep still saves, uncompiled: fail the run
          // instead so the monitor shows it.
          if (!process.env.TEMPLATE_RENDERER_FUNCTION) {
            throw new Error(
              "TEMPLATE_RENDERER_FUNCTION is required: keeps compile in the renderer"
            );
          }
          const counts = await reapIdleCanvasDrafts({
            now: new Date(),
            deadline:
              Date.now() +
              context.getRemainingTimeInMillis() -
              STOP_BEFORE_TIMEOUT_MS,
          });
          log.info("[canvas-draft-reaper] Run complete", counts);
        } finally {
          await flushLogger();
          // See closeDbConnection's doc comment: a warm container between
          // runs would otherwise keep the Neon compute active.
          await closeDbConnection();
        }
      },
      { ...CRON_MONITOR_DEFAULTS, ...CRON_MONITORS["canvas-draft-reaper"] }
    )
);
