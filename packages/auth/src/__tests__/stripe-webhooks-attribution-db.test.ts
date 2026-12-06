/**
 * Stripe webhooks act on the org whose subscription the event names.
 *
 * One Stripe customer can pay for several orgs (one payer, many workspaces),
 * so the customer id alone does not identify an org. The invoice and the
 * checkout session both carry the subscription id, which belongs to exactly
 * one org. The customer id is used only when its live subscriptions all
 * belong to one org.
 *
 * Real DB. Only the outbound boundaries are mocked: the email client, the
 * inbox notifier, the Stripe client, the Platform API client and PostHog.
 */

import { db } from "@wraps/db";
import {
  member,
  organization,
  subscription,
  user,
} from "@wraps/db/schema/auth";
import { eq, like } from "drizzle-orm";
import type Stripe from "stripe";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

const { sendTemplate, notifyOrg, retrieveSubscription } = vi.hoisted(() => ({
  sendTemplate: vi.fn(),
  notifyOrg: vi.fn(),
  retrieveSubscription: vi.fn(),
}));

vi.mock("@wraps/email", () => ({
  getWrapsClient: vi.fn(async () => ({ sendTemplate })),
}));
vi.mock("../notify", () => ({ notifyOrg }));
vi.mock("../index", () => ({
  stripeClient: { subscriptions: { retrieve: retrieveSubscription } },
}));
vi.mock("@wraps.dev/client", () => ({
  createPlatformClient: vi.fn(() => ({
    POST: vi.fn(async () => ({ data: {}, error: null })),
  })),
}));
vi.mock("@wraps/analytics", () => ({ getPostHogClient: () => null }));

const { handleCheckoutCompleted, handlePaymentFailed } = await import(
  "../stripe-webhooks"
);

const PREFIX = "stripe-attr-db";
const stamp = Date.now();
const key = (name: string) => `${PREFIX}-${stamp}-${name}`;

// The payer owns both orgs; each org also has an admin of its own.
const ids = {
  payer: key("payer"),
  adminA: key("admin-a"),
  adminB: key("admin-b"),
  soloOwner: key("solo-owner"),
  orgA: key("org-a"),
  orgB: key("org-b"),
  orgSolo: key("org-solo"),
  subRowA: key("sub-a"),
  subRowB: key("sub-b"),
  subRowSoloAbandoned: key("sub-solo-abandoned"),
  subRowSolo: key("sub-solo"),
  sharedCustomer: `cus_${PREFIX}_${stamp}_shared`,
  soloCustomer: `cus_${PREFIX}_${stamp}_solo`,
  stripeSubA: `sub_${PREFIX}_${stamp}_a`,
  stripeSubB: `sub_${PREFIX}_${stamp}_b`,
  stripeSubSolo: `sub_${PREFIX}_${stamp}_solo`,
};
const emailOf = (userId: string) => `${userId}@example.com`;

const orgs = {
  A: {
    orgId: ids.orgA,
    rowId: ids.subRowA,
    stripeSub: ids.stripeSubA,
    ownAdmin: ids.adminA,
    otherAdmin: ids.adminB,
  },
  B: {
    orgId: ids.orgB,
    rowId: ids.subRowB,
    stripeSub: ids.stripeSubB,
    ownAdmin: ids.adminB,
    otherAdmin: ids.adminA,
  },
} as const;

async function cleanup() {
  await db.delete(organization).where(like(organization.id, `${PREFIX}-%`));
  await db.delete(user).where(like(user.email, `${PREFIX}-%`));
}

async function seed() {
  const now = new Date();
  await db.insert(user).values(
    [ids.payer, ids.adminA, ids.adminB, ids.soloOwner].map((id) => ({
      id,
      name: id,
      email: emailOf(id),
      emailVerified: true,
      createdAt: now,
      updatedAt: now,
    }))
  );
  await db.insert(organization).values(
    [ids.orgA, ids.orgB, ids.orgSolo].map((id) => ({
      id,
      name: id,
      slug: id,
      createdAt: now,
    }))
  );
  const membership = (orgId: string, userId: string, role: string) => ({
    id: `${orgId}-${userId}`,
    organizationId: orgId,
    userId,
    role,
    createdAt: now,
  });
  await db
    .insert(member)
    .values([
      membership(ids.orgA, ids.payer, "owner"),
      membership(ids.orgB, ids.payer, "owner"),
      membership(ids.orgA, ids.adminA, "admin"),
      membership(ids.orgB, ids.adminB, "admin"),
      membership(ids.orgSolo, ids.soloOwner, "owner"),
    ]);
  await db.insert(subscription).values([
    {
      id: ids.subRowA,
      plan: "pro",
      referenceId: ids.orgA,
      stripeCustomerId: ids.sharedCustomer,
      stripeSubscriptionId: ids.stripeSubA,
      status: "active",
      annual: false,
    },
    {
      id: ids.subRowB,
      plan: "pro",
      referenceId: ids.orgB,
      stripeCustomerId: ids.sharedCustomer,
      stripeSubscriptionId: ids.stripeSubB,
      status: "active",
      annual: false,
    },
    // A single-org payer can hold more than one row on its customer: an
    // abandoned checkout leaves an incomplete row next to the live one.
    {
      id: ids.subRowSoloAbandoned,
      plan: "pro",
      referenceId: ids.orgSolo,
      stripeCustomerId: ids.soloCustomer,
      status: "incomplete",
    },
    {
      id: ids.subRowSolo,
      plan: "pro",
      referenceId: ids.orgSolo,
      stripeCustomerId: ids.soloCustomer,
      stripeSubscriptionId: ids.stripeSubSolo,
      status: "active",
    },
  ]);
}

function invoice(
  customer: string,
  fields: Record<string, unknown> = {}
): Stripe.Invoice {
  return {
    id: key("in"),
    customer,
    amount_due: 2900,
    currency: "usd",
    hosted_invoice_url: "https://invoice.example.test/1",
    ...fields,
  } as unknown as Stripe.Invoice;
}

function viaParent(stripeSub: string) {
  return { parent: { subscription_details: { subscription: stripeSub } } };
}

const emailedTo = () =>
  sendTemplate.mock.calls.map(([arg]) => (arg as { to: string }).to).sort();

async function annualOf(rowId: string) {
  const [row] = await db
    .select({ annual: subscription.annual })
    .from(subscription)
    .where(eq(subscription.id, rowId));
  return row?.annual;
}

describe("Stripe webhook org attribution (real DB)", () => {
  beforeAll(async () => {
    await cleanup();
    await seed();
  }, 60_000);
  afterAll(cleanup);

  beforeEach(() => {
    sendTemplate.mockReset().mockResolvedValue(undefined);
    notifyOrg.mockReset().mockResolvedValue([]);
    retrieveSubscription.mockReset().mockResolvedValue({
      items: { data: [{ price: { recurring: { interval: "year" } } }] },
    });
  });

  it.each([
    ["A", orgs.A],
    ["B", orgs.B],
  ] as const)(
    "a payment-failed invoice for org %s's subscription notifies only that org's admins",
    async (_label, target) => {
      const result = await handlePaymentFailed(
        invoice(ids.sharedCustomer, viaParent(target.stripeSub))
      );

      expect(result.success).toBe(true);
      expect(emailedTo()).toEqual(
        [emailOf(ids.payer), emailOf(target.ownAdmin)].sort()
      );
      expect(emailedTo()).not.toContain(emailOf(target.otherAdmin));
      expect(notifyOrg).toHaveBeenCalledWith(
        expect.objectContaining({ organizationId: target.orgId })
      );
    }
  );

  it("a payment-failed invoice with a top-level subscription id notifies that subscription's org", async () => {
    await handlePaymentFailed(
      invoice(ids.sharedCustomer, { subscription: ids.stripeSubB })
    );
    expect(emailedTo()).toEqual(
      [emailOf(ids.payer), emailOf(ids.adminB)].sort()
    );
  });

  it.each([
    ["A", orgs.A],
    ["B", orgs.B],
  ] as const)(
    "a completed checkout for org %s's subscription updates only that org's row",
    async (_label, target) => {
      const other = target.orgId === ids.orgA ? orgs.B : orgs.A;
      await db
        .update(subscription)
        .set({ annual: false })
        .where(like(subscription.id, `${PREFIX}-%`));

      const result = await handleCheckoutCompleted({
        mode: "subscription",
        customer: ids.sharedCustomer,
        subscription: target.stripeSub,
        amount_total: 29_000,
        currency: "usd",
      } as unknown as Stripe.Checkout.Session);

      expect(result.success).toBe(true);
      expect(await annualOf(target.rowId)).toBe(true);
      expect(await annualOf(other.rowId)).toBe(false);
    }
  );

  it("an invoice naming no subscription is skipped when its customer pays for several orgs", async () => {
    const result = await handlePaymentFailed(invoice(ids.sharedCustomer));

    expect(result.success).toBe(false);
    expect(sendTemplate).not.toHaveBeenCalled();
    expect(notifyOrg).not.toHaveBeenCalled();
  });

  it("an invoice naming an unknown subscription is skipped when its customer pays for several orgs", async () => {
    const result = await handlePaymentFailed(
      invoice(ids.sharedCustomer, viaParent(`sub_${PREFIX}_${stamp}_unknown`))
    );

    expect(result.success).toBe(false);
    expect(sendTemplate).not.toHaveBeenCalled();
  });

  it("an invoice naming no subscription reaches the org when its customer's live subscriptions are all that org's", async () => {
    const result = await handlePaymentFailed(invoice(ids.soloCustomer));

    expect(result.success).toBe(true);
    expect(emailedTo()).toEqual([emailOf(ids.soloOwner)]);
  });
});
