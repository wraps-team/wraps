/**
 * Which broadcasts the reaper revives (real DB): a sending one without progress
 * for 30 minutes, and a paused one without a sign of life for 45 minutes,
 * whoever owns it.
 *
 * The sweep covers every organization in the database that other test files use
 * at the same time. So the rows exist only in a transaction that is rolled
 * back, the reaper runs in it, and only the jobs of these broadcasts count.
 */

import { awsAccount, batchSend, db, organization, tenant } from "@wraps/db";
import { sql } from "drizzle-orm";
import type { PgInsertValue } from "drizzle-orm/pg-core";
import { expect, it } from "vitest";
import { runBroadcastReaper } from "../workers/broadcast-reaper";

const PREFIX = `reaper-${crypto.randomUUID().slice(0, 8)}`;
const ORG = `${PREFIX}-org`;
const OTHER_ORG = `${PREFIX}-other`;
const TENANT = crypto.randomUUID();
const ACCOUNT = `${PREFIX}-aws`;

/** On the clock of the transaction, which is the one the reaper compares with. */
const minutesAgo = (minutes: number) =>
  sql`now() - make_interval(mins => ${minutes})`;

type Row = Partial<PgInsertValue<typeof batchSend>>;

const revived: Record<string, Row> = {
  "no chunk for 31 minutes": { lastChunkAt: minutesAgo(31) },
  "no chunk since the start 31 minutes ago": { startedAt: minutesAgo(31) },
  "no chunk and no start, made 31 minutes ago": { createdAt: minutesAgo(31) },
  "paused, last sign of life 46 minutes ago": {
    pausedReason: "daily_quota",
    pausedAt: minutesAgo(46),
  },
  "a tenant's": { tenantId: TENANT, lastChunkAt: minutesAgo(31) },
  "another organization's": {
    organizationId: OTHER_ORG,
    lastChunkAt: minutesAgo(31),
  },
};

const left: Record<string, Row> = {
  "a chunk 29 minutes ago": {
    lastChunkAt: minutesAgo(29),
    startedAt: minutesAgo(600),
    createdAt: minutesAgo(600),
  },
  "a start 29 minutes ago": {
    startedAt: minutesAgo(29),
    createdAt: minutesAgo(600),
  },
  "paused, last sign of life 44 minutes ago": {
    pausedReason: "daily_quota",
    pausedAt: minutesAgo(44),
    lastChunkAt: minutesAgo(600),
  },
  "paused without a time": {
    pausedReason: "daily_quota",
    lastChunkAt: minutesAgo(600),
  },
  "not started": { status: "scheduled", createdAt: minutesAgo(600) },
  finished: { status: "completed", lastChunkAt: minutesAgo(600) },
};

class Rollback extends Error {}

it("revives a stalled broadcast of any owner and leaves the others", async () => {
  const jobs: string[] = [];

  await db
    .transaction(async (tx) => {
      await tx.insert(organization).values(
        [ORG, OTHER_ORG].map((id) => ({
          id,
          name: id,
          slug: id,
          createdAt: new Date(),
        }))
      );
      await tx
        .insert(tenant)
        .values({ id: TENANT, organizationId: ORG, name: "Tenant" });
      await tx.insert(awsAccount).values({
        id: ACCOUNT,
        organizationId: ORG,
        name: "AWS",
        accountId: "123456789012",
        region: "us-east-1",
        roleArn: "arn:aws:iam::123456789012:role/wraps",
        externalId: ACCOUNT,
      });
      await tx.insert(batchSend).values(
        Object.entries({ ...revived, ...left }).map(([name, row]) => ({
          id: `${PREFIX} ${name}`,
          organizationId: ORG,
          awsAccountId: ACCOUNT,
          name,
          status: "processing" as const,
          totalRecipients: 2,
          ...row,
        }))
      );

      await runBroadcastReaper(tx as unknown as typeof db, {
        enqueue: async ({ batchId }) => {
          jobs.push(batchId);
        },
      });
      throw new Rollback();
    })
    .catch((error) => {
      if (!(error instanceof Rollback)) {
        throw error;
      }
    });

  expect(jobs.filter((id) => id.startsWith(PREFIX)).sort()).toEqual(
    Object.keys(revived)
      .map((name) => `${PREFIX} ${name}`)
      .sort()
  );
});
