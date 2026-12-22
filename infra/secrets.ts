export const axiomToken = new sst.Secret("AxiomToken");
export const sentryDsn = new sst.Secret("SentryDsn");

/** Sentry settings every platform Lambda gets. */
export const sentryEnv = {
  SENTRY_DSN: sentryDsn.value,
  SENTRY_ENVIRONMENT: $app.stage,
  // The tested commit, passed by deploy-api.yml; absent on local deploys.
  ...(process.env.SENTRY_RELEASE
    ? { SENTRY_RELEASE: process.env.SENTRY_RELEASE }
    : {}),
};

// Signs the realtime connect tickets (HS256). No placeholder: an unset secret
// fails the deploy. Never reuse UNSUBSCRIBE_SECRET for this.
export const realtimeTicketSecret = new sst.Secret("RealtimeTicketSecret");
