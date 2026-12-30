import type * as Database from "@wraps/db";

type MockedModule = Pick<
  typeof Database,
  | "checkSegmentUsable"
  | "findBroadcastSummary"
  | "findBroadcastWithTenant"
  | "listAudienceChunk"
  | "recordEmailSentToContacts"
  | "setBroadcastStatus"
  | "updateBroadcastProgress"
> & { db: unknown };

/**
 * For a `vi.mock("@wraps/db")` that spreads the real module and replaces `db`:
 * runs the broadcast workers' repository functions against that `db`. The real
 * functions build the queries, so a test sees each table read, `SET` and
 * `WHERE` exactly as it reaches the database.
 */
export function withBroadcastQueries<T extends Record<string, unknown>>(
  mocked: T
): T {
  const real = mocked as unknown as MockedModule;
  const client = real.db as typeof Database.db;
  return {
    ...mocked,
    checkSegmentUsable: (scope, segmentId) =>
      real.checkSegmentUsable(scope, segmentId, client),
    findBroadcastSummary: (id, scope) =>
      real.findBroadcastSummary(id, scope, client),
    findBroadcastWithTenant: (id, organizationId) =>
      real.findBroadcastWithTenant(id, organizationId, client),
    listAudienceChunk: (scope, channel, options) =>
      real.listAudienceChunk(scope, channel, options, client),
    recordEmailSentToContacts: (contactIds, scope) =>
      real.recordEmailSentToContacts(contactIds, scope, client),
    setBroadcastStatus: (id, scope, values) =>
      real.setBroadcastStatus(id, scope, values, client),
    updateBroadcastProgress: (id, scope, values) =>
      real.updateBroadcastProgress(id, scope, values, client),
  } satisfies Omit<MockedModule, "db"> & T;
}
