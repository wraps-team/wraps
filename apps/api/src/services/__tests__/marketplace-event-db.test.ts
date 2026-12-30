/**
 * Which subscription an AWS Marketplace event is applied to (real DB)
 *
 * Runs both queue consumers against real rows, because the choice is made by
 * the queries themselves. Mocked: Sentry, the logger and the welcome email.
 */

import type { SQSEvent } from "aws-lambda";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

const captureException = vi.hoisted(() => vi.fn());

vi.mock("../../lib/sentry", () => ({}));
vi.mock("@sentry/aws-serverless", () => ({
  captureException,
  wrapHandler: (fn: unknown) => fn,
}));
vi.mock("../../lib/logger", () => ({
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  flushLogger: () => Promise.resolve(),
}));
vi.mock("@wraps/email", () => ({
  generateMarketplaceLinkToken: vi.fn(),
  sendMarketplaceWelcomeEmail: vi.fn(),
}));

import { awsMarketplaceSubscription, db, eq } from "@wraps/db";
import {
  type BaseOrgIds,
  cleanupBaseOrg,
  seedBaseOrg,
} from "../../(ee)/__tests__/fixtures/real-db";
import { handler as deadLetterHandler } from "../../workers/marketplace-dlq-consumer";
import { handler as eventsHandler } from "../../workers/marketplace-events";

const TEST_PREFIX = "marketplace-event-db";
const ACCOUNT_ID = `${TEST_PREFIX}-account`;
const PRODUCT_CODE = `${TEST_PREFIX}-product`;
const EVENT_TIME = "2026-09-08T12:00:00Z";

const OLDER = new Date("2026-01-01T00:00:00Z");
const NEWER = new Date("2026-02-01T00:00:00Z");

let ids: BaseOrgIds;

const newLicenseArn = () =>
  `arn:aws:license-manager:us-east-1:000000000000:l-${crypto.randomUUID().replaceAll("-", "")}`;

async function seedSubscription(
  name: string,
  values: Partial<typeof awsMarketplaceSubscription.$inferInsert> = {}
) {
  const row = {
    id: `${TEST_PREFIX}-${name}`,
    licenseArn: newLicenseArn(),
    customerAwsAccountId: ACCOUNT_ID,
    productCode: PRODUCT_CODE,
    resolvedAt: OLDER,
    ...values,
  };
  await db.insert(awsMarketplaceSubscription).values(row);
  return row;
}

/** A License event; by default its license and agreement ids match no row. */
function licenseEvent(
  override: { licenseArn?: string; agreementId?: string } = {}
) {
  return {
    id: `${TEST_PREFIX}-event`,
    "detail-type": "License Updated - Manufacturer",
    source: "aws.agreement-marketplace",
    time: EVENT_TIME,
    detail: {
      agreement: { id: override.agreementId ?? `${TEST_PREFIX}-agmt-event` },
      product: { code: PRODUCT_CODE },
      license: { arn: override.licenseArn ?? newLicenseArn() },
      acceptor: { accountId: ACCOUNT_ID },
    },
  };
}

async function deliver(
  handler: typeof eventsHandler,
  event: ReturnType<typeof licenseEvent>
) {
  const batch = {
    Records: [{ messageId: "m1", body: JSON.stringify(event) }],
  } as SQSEvent;
  await handler(batch, {} as never, undefined as never);
}

/** Every subscription of the test account, as `{ id: { status, agreementId } }`. */
async function storedSubscriptions() {
  const rows = await db
    .select()
    .from(awsMarketplaceSubscription)
    .where(eq(awsMarketplaceSubscription.customerAwsAccountId, ACCOUNT_ID));
  return Object.fromEntries(
    rows.map(({ id, status, agreementId }) => [id, { status, agreementId }])
  );
}

const clearSubscriptions = () =>
  db
    .delete(awsMarketplaceSubscription)
    .where(eq(awsMarketplaceSubscription.customerAwsAccountId, ACCOUNT_ID));

const untouched = { status: "pending", agreementId: null };

describe("the subscription a Marketplace event is applied to", () => {
  beforeAll(async () => {
    ({ ids } = await seedBaseOrg(TEST_PREFIX));
  });

  beforeEach(async () => {
    captureException.mockReset();
    await clearSubscriptions();
  });

  afterAll(async () => {
    await clearSubscriptions();
    await cleanupBaseOrg(TEST_PREFIX);
  });

  it("is the only one of the account and product", async () => {
    const only = await seedSubscription("only", { organizationId: ids.org });
    const event = licenseEvent();

    await deliver(eventsHandler, event);

    expect(await storedSubscriptions()).toEqual({
      [only.id]: { status: "active", agreementId: event.detail.agreement.id },
    });
    expect(captureException).not.toHaveBeenCalled();
  });

  it("is the only one, also when it holds another agreement id", async () => {
    const only = await seedSubscription("only", {
      organizationId: ids.org,
      agreementId: `${TEST_PREFIX}-agmt-earlier`,
      status: "unsubscribed",
    });
    const event = licenseEvent();

    await deliver(eventsHandler, event);

    expect(await storedSubscriptions()).toEqual({
      [only.id]: { status: "active", agreementId: event.detail.agreement.id },
    });
    expect(captureException).not.toHaveBeenCalled();
  });

  it("is the newest one when all belong to one organization", async () => {
    const newest = await seedSubscription("newest", {
      organizationId: ids.org,
      resolvedAt: NEWER,
    });
    const older = await seedSubscription("older", { organizationId: ids.org });
    const event = licenseEvent();

    await deliver(eventsHandler, event);

    expect(await storedSubscriptions()).toEqual({
      [newest.id]: { status: "active", agreementId: event.detail.agreement.id },
      [older.id]: untouched,
    });
    expect(captureException).not.toHaveBeenCalled();
  });

  it("is the newest one when one has an organization and one has none", async () => {
    const newest = await seedSubscription("newest", { resolvedAt: NEWER });
    const linked = await seedSubscription("linked", {
      organizationId: ids.org,
    });
    const event = licenseEvent();

    await deliver(eventsHandler, event);

    expect(await storedSubscriptions()).toEqual({
      [newest.id]: { status: "active", agreementId: event.detail.agreement.id },
      [linked.id]: untouched,
    });
    expect(captureException).not.toHaveBeenCalled();
  });

  describe("when two organizations share the account and product", () => {
    let newest: Awaited<ReturnType<typeof seedSubscription>>;
    let older: Awaited<ReturnType<typeof seedSubscription>>;

    beforeEach(async () => {
      newest = await seedSubscription("newest", {
        organizationId: ids.org,
        resolvedAt: NEWER,
      });
      older = await seedSubscription("older", {
        organizationId: ids.otherOrg,
        agreementId: `${TEST_PREFIX}-agmt-older`,
      });
    });

    const olderUntouched = () => ({
      status: "pending",
      agreementId: older.agreementId,
    });

    it("is none of them, and one error names the event and the subscriptions", async () => {
      const event = licenseEvent();

      await deliver(eventsHandler, event);

      expect(await storedSubscriptions()).toEqual({
        [newest.id]: untouched,
        [older.id]: olderUntouched(),
      });
      expect(captureException).toHaveBeenCalledTimes(1);
      expect(captureException).toHaveBeenCalledWith(
        expect.any(Error),
        expect.objectContaining({
          extra: {
            eventId: event.id,
            detailType: event["detail-type"],
            eventTime: EVENT_TIME,
            arn: event.detail.license.arn,
            agreementId: event.detail.agreement.id,
            accountId: ACCOUNT_ID,
            productCode: PRODUCT_CODE,
            subscriptionIds: [newest.id, older.id],
          },
        })
      );
    });

    it("is none of them for a dead-lettered event", async () => {
      const event = licenseEvent();

      await deliver(deadLetterHandler, event);

      expect(await storedSubscriptions()).toEqual({
        [newest.id]: untouched,
        [older.id]: olderUntouched(),
      });
      expect(captureException).toHaveBeenCalledWith(
        expect.any(Error),
        expect.objectContaining({
          extra: expect.objectContaining({
            eventId: event.id,
            detailType: event["detail-type"],
            eventTime: EVENT_TIME,
            subscriptionIds: [newest.id, older.id],
          }),
        })
      );
    });

    it("is the one with the event's license", async () => {
      const event = licenseEvent({ licenseArn: older.licenseArn });

      await deliver(eventsHandler, event);

      expect(await storedSubscriptions()).toEqual({
        [newest.id]: untouched,
        [older.id]: {
          status: "active",
          agreementId: event.detail.agreement.id,
        },
      });
      expect(captureException).not.toHaveBeenCalled();
    });

    it("is the one with the event's agreement id", async () => {
      await deliver(
        eventsHandler,
        licenseEvent({ agreementId: older.agreementId ?? undefined })
      );

      expect(await storedSubscriptions()).toEqual({
        [newest.id]: untouched,
        [older.id]: { status: "active", agreementId: older.agreementId },
      });
      expect(captureException).not.toHaveBeenCalled();
    });
  });
});
