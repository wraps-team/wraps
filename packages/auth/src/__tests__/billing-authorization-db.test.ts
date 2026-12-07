/**
 * Billing sessions for an org are opened on the org's own Stripe customer, and
 * a customer that pays for more than one org is managed only by its payer.
 *
 * One Stripe customer can pay for several orgs (one payer, many workspaces).
 * An admin of one of those orgs manages that org's plan, but a billing portal,
 * cancel, upgrade or restore session would open the payer's customer, which
 * also bills the payer's other orgs. Those requests are refused unless the
 * caller is the payer. New subscriptions get a customer of the org's own.
 *
 * Driven through `auth.handler` with real sessions and the real DB. Only the
 * outbound boundaries are mocked: the Stripe client, the email client and
 * PostHog. Nothing here reaches Stripe.
 */

import { db } from "@wraps/db";
import {
  member,
  organization,
  subscription,
  user,
} from "@wraps/db/schema/auth";
import { eq, like } from "drizzle-orm";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

const { stripeMock, stripeSubsByCustomer, listOf } = vi.hoisted(() => {
  // `subscriptionPlans` reads its price ids when `../index` loads.
  process.env.STRIPE_STARTER_PRICE_ID = "price_billing_auth_starter";
  process.env.STRIPE_GROWTH_PRICE_ID = "price_billing_auth_growth";

  // The plugin both awaits `subscriptions.list(...)` and iterates it.
  const listOf = (data: Record<string, unknown>[]) => ({
    data,
    // biome-ignore lint/suspicious/noThenProperty: mirrors Stripe's thenable list
    then: (
      resolve: (value: { data: Record<string, unknown>[] }) => unknown,
      reject?: (reason: unknown) => unknown
    ) => Promise.resolve({ data }).then(resolve, reject),
    async *[Symbol.asyncIterator]() {
      yield* data;
    },
  });

  return {
    listOf,
    stripeSubsByCustomer: new Map<string, Record<string, unknown>[]>(),
    stripeMock: {
      customers: {
        search: vi.fn(),
        create: vi.fn(),
        list: vi.fn(),
        retrieve: vi.fn(),
        update: vi.fn(),
      },
      subscriptions: {
        list: vi.fn(),
        retrieve: vi.fn(),
        update: vi.fn(),
        cancel: vi.fn(),
      },
      prices: { retrieve: vi.fn(), list: vi.fn() },
      checkout: { sessions: { create: vi.fn() } },
      billingPortal: { sessions: { create: vi.fn() } },
      subscriptionSchedules: {
        list: vi.fn(),
        retrieve: vi.fn(),
        release: vi.fn(),
      },
      webhooks: { constructEventAsync: vi.fn() },
    },
  };
});

vi.mock("stripe", () => ({
  default: class FakeStripe {
    constructor() {
      // biome-ignore lint/correctness/noConstructorReturn: the shared double
      return stripeMock;
    }
  },
}));
vi.mock("@wraps/email", () => ({ getWrapsClient: vi.fn() }));
vi.mock("posthog-node", () => ({ PostHog: vi.fn() }));
// Wraps' own event handling (emails, workflow events) is out of scope here.
vi.mock("../stripe-webhooks", () => ({ onStripeEvent: vi.fn() }));

const ORIGIN = "http://localhost:3000";
const PAYER_MUST_MANAGE =
  "The paying member must manage billing for this organization";
const PREFIX = "billing-auth-db";
const stamp = Date.now();
const key = (name: string) => `${PREFIX}-${stamp}-${name}`;
const password = "a-long-unbreached-test-passphrase-8d1e";

const customers = {
  payer: `cus_${PREFIX}_${stamp}_payer`,
  adminOfB: `cus_${PREFIX}_${stamp}_admin_b`,
  soloPayer: `cus_${PREFIX}_${stamp}_solo_payer`,
  soloAdmin: `cus_${PREFIX}_${stamp}_solo_admin`,
  orgD: `cus_${PREFIX}_${stamp}_org_d`,
  reusedPayer: `cus_${PREFIX}_${stamp}_reused_payer`,
  reusedAdmin: `cus_${PREFIX}_${stamp}_reused_admin`,
  created: `cus_${PREFIX}_${stamp}_created`,
};
const stripeSubs = {
  A: `sub_${PREFIX}_${stamp}_a`,
  B: `sub_${PREFIX}_${stamp}_b`,
  solo: `sub_${PREFIX}_${stamp}_solo`,
  D: `sub_${PREFIX}_${stamp}_d`,
  reused: `sub_${PREFIX}_${stamp}_reused`,
  checkout: `sub_${PREFIX}_${stamp}_checkout`,
};
const orgs = {
  A: key("org-a"),
  B: key("org-b"),
  solo: key("org-solo"),
  free: key("org-free"),
  C: key("org-c"),
  D: key("org-d"),
  reused: key("org-reused"),
};

let auth: typeof import("../index").auth;
const cookies: Record<string, string> = {};
const userIds: Record<string, string> = {};

/** Sign up through better-auth and keep only the session-token cookie. */
async function signUp(name: string): Promise<void> {
  const { headers, response } = await auth.api.signUpEmail({
    body: { email: `${key(name)}@example.com`, password, name },
    returnHeaders: true,
  });
  const ctx = await auth.$context;
  const tokenName = ctx.authCookies.sessionToken.name;
  const pair = (headers as Headers)
    .getSetCookie()
    .map((c) => c.split(";")[0] ?? "")
    .find((c) => c.startsWith(`${tokenName}=`));
  if (!pair) {
    throw new Error("sign-up set no session cookie");
  }
  cookies[name] = pair;
  userIds[name] = response.user.id;
}

async function post(
  as: string,
  path: string,
  body: Record<string, unknown>,
  query = ""
): Promise<{ status: number; json: Record<string, unknown> }> {
  const res = await auth.handler(
    new Request(`${ORIGIN}/api/auth${path}${query}`, {
      method: "POST",
      headers: {
        origin: ORIGIN,
        "content-type": "application/json",
        cookie: cookies[as] ?? "",
      },
      body: JSON.stringify(body),
    })
  );
  const text = await res.text();
  return { status: res.status, json: text ? JSON.parse(text) : {} };
}

function stripeSubscription(id: string, customer: string, status = "active") {
  return {
    id,
    customer,
    status,
    cancel_at: null,
    cancel_at_period_end: false,
    schedule: null,
    items: {
      data: [
        {
          id: `si_${id}`,
          current_period_start: 1_767_225_600,
          current_period_end: 1_769_904_000,
          price: {
            id: process.env.STRIPE_STARTER_PRICE_ID,
            recurring: { usage_type: "licensed" },
          },
          quantity: 1,
        },
      ],
    },
  };
}

function resetStripe() {
  const m = stripeMock;
  stripeSubsByCustomer.clear();
  stripeSubsByCustomer.set(customers.payer, [
    stripeSubscription(stripeSubs.A, customers.payer),
    stripeSubscription(stripeSubs.B, customers.payer),
  ]);
  stripeSubsByCustomer.set(customers.soloPayer, [
    stripeSubscription(stripeSubs.solo, customers.soloPayer),
  ]);
  stripeSubsByCustomer.set(customers.reusedPayer, [
    stripeSubscription(stripeSubs.reused, customers.reusedPayer),
  ]);
  const all = () => [...stripeSubsByCustomer.values()].flat();

  m.customers.search.mockReset().mockResolvedValue({ data: [] });
  m.customers.list.mockReset().mockImplementation(() => listOf([]));
  m.customers.create
    .mockReset()
    .mockImplementation(async (params: Record<string, unknown>) => ({
      id: customers.created,
      ...params,
    }));
  m.customers.retrieve
    .mockReset()
    .mockImplementation(async (id: string) => ({ id, name: "" }));
  m.customers.update
    .mockReset()
    .mockImplementation(async (id: string) => ({ id }));
  m.subscriptions.list
    .mockReset()
    .mockImplementation((params: { customer: string }) =>
      listOf(stripeSubsByCustomer.get(params.customer) ?? [])
    );
  m.subscriptions.retrieve
    .mockReset()
    .mockImplementation(async (id: string) => {
      const found = all().find((s) => s.id === id);
      if (!found) {
        throw Object.assign(new Error("No such subscription"), {
          code: "resource_missing",
        });
      }
      return found;
    });
  m.subscriptions.update
    .mockReset()
    .mockImplementation(async (id: string) => ({ id }));
  m.subscriptions.cancel.mockReset().mockImplementation(async (id: string) => {
    for (const s of all()) {
      if (s.id === id) {
        s.status = "canceled";
      }
    }
    return { id, status: "canceled" };
  });
  m.prices.retrieve.mockReset().mockImplementation(async (id: string) => ({
    id,
    recurring: { usage_type: "licensed" },
  }));
  m.prices.list.mockReset().mockResolvedValue({ data: [] });
  m.checkout.sessions.create.mockReset().mockResolvedValue({
    id: "cs_test",
    url: "https://checkout.stripe.test/session",
  });
  m.billingPortal.sessions.create.mockReset().mockResolvedValue({
    url: "https://billing.stripe.test/session",
  });
  m.subscriptionSchedules.list.mockReset().mockResolvedValue({ data: [] });
  m.subscriptionSchedules.retrieve.mockReset();
  m.subscriptionSchedules.release.mockReset();
  m.webhooks.constructEventAsync
    .mockReset()
    .mockImplementation(async (payload: string) => JSON.parse(payload));
}

const stripe = () => stripeMock;

async function cleanup() {
  await db.delete(organization).where(like(organization.id, `${PREFIX}-%`));
  await db.delete(user).where(like(user.email, `${PREFIX}-%`));
}

async function seedSubscriptions() {
  await db.delete(subscription).where(like(subscription.id, `${PREFIX}-%`));
  const now = new Date();
  const paid = (
    org: string,
    customer: string,
    stripeSubscriptionId: string,
    extra: Partial<typeof subscription.$inferInsert> = {}
  ) => ({
    id: `${org}-sub`,
    plan: "starter",
    referenceId: org,
    stripeCustomerId: customer,
    stripeSubscriptionId,
    status: "active",
    createdAt: now,
    updatedAt: now,
    ...extra,
  });
  await db.insert(subscription).values([
    paid(orgs.A, customers.payer, stripeSubs.A),
    // Pending cancel, so the payer can restore it.
    paid(orgs.B, customers.payer, stripeSubs.B, { cancelAtPeriodEnd: true }),
    paid(orgs.solo, customers.soloPayer, stripeSubs.solo),
    {
      id: `${orgs.free}-sub`,
      plan: "free",
      referenceId: orgs.free,
      stripeCustomerId: null,
      stripeSubscriptionId: null,
      status: "active",
      createdAt: now,
      updatedAt: now,
    },
    // A free row that a checkout reused: it names the subscription, not the
    // customer.
    {
      id: `${orgs.reused}-sub`,
      plan: "starter",
      referenceId: orgs.reused,
      stripeCustomerId: null,
      stripeSubscriptionId: stripeSubs.reused,
      status: "active",
      createdAt: now,
      updatedAt: now,
    },
  ]);
}

async function rowCustomer(rowId: string): Promise<string | null> {
  const [row] = await db
    .select({ stripeCustomerId: subscription.stripeCustomerId })
    .from(subscription)
    .where(eq(subscription.id, rowId));
  return row?.stripeCustomerId ?? null;
}

describe("organization billing through the Stripe plugin", () => {
  beforeAll(async () => {
    ({ auth } = await import("../index"));
    await cleanup();
    // payer pays for A and B on one customer; adminB administers B only.
    // soloPayer pays for one org that soloAdmin also administers.
    for (const name of [
      "payer",
      "adminB",
      "soloPayer",
      "soloAdmin",
      "freeAdmin",
      "ownerC",
      "ownerD",
      "reusedPayer",
      "reusedAdmin",
    ]) {
      await signUp(name);
    }
    const setCustomer = (name: string, stripeCustomerId: string) =>
      db
        .update(user)
        .set({ stripeCustomerId })
        .where(eq(user.id, userIds[name] ?? ""));
    await setCustomer("payer", customers.payer);
    await setCustomer("adminB", customers.adminOfB);
    await setCustomer("soloPayer", customers.soloPayer);
    await setCustomer("soloAdmin", customers.soloAdmin);
    await setCustomer("reusedPayer", customers.reusedPayer);
    await setCustomer("reusedAdmin", customers.reusedAdmin);

    const now = new Date();
    await db.insert(organization).values(
      Object.values(orgs).map((id) => ({
        id,
        name: id,
        slug: id,
        createdAt: now,
      }))
    );
    const membership = (org: string, name: string, role: string) => ({
      id: `${org}-${name}`,
      organizationId: org,
      userId: userIds[name] ?? "",
      role,
      createdAt: now,
    });
    await db
      .insert(member)
      .values([
        membership(orgs.A, "payer", "owner"),
        membership(orgs.B, "payer", "owner"),
        membership(orgs.B, "adminB", "admin"),
        membership(orgs.solo, "soloPayer", "owner"),
        membership(orgs.solo, "soloAdmin", "admin"),
        membership(orgs.free, "freeAdmin", "owner"),
        membership(orgs.C, "ownerC", "owner"),
        membership(orgs.D, "ownerD", "owner"),
        membership(orgs.reused, "reusedPayer", "owner"),
        membership(orgs.reused, "reusedAdmin", "admin"),
      ]);
  }, 120_000);

  afterAll(cleanup);

  beforeEach(async () => {
    resetStripe();
    await seedSubscriptions();
    await db
      .update(organization)
      .set({ stripeCustomerId: null })
      .where(like(organization.id, `${PREFIX}-%`));
  });

  const returnUrl = `${ORIGIN}/settings/billing`;
  const upgradeUrls = {
    successUrl: `${ORIGIN}/settings/billing?subscribed=true`,
    cancelUrl: returnUrl,
  };

  describe("a customer that pays for another org is managed only by its payer", () => {
    const refused: [string, string, () => Record<string, unknown>][] = [
      [
        "billing portal",
        "/subscription/billing-portal",
        () => ({
          referenceId: orgs.B,
          customerType: "organization",
          returnUrl,
        }),
      ],
      [
        "cancel",
        "/subscription/cancel",
        () => ({
          referenceId: orgs.B,
          customerType: "organization",
          returnUrl,
        }),
      ],
      [
        "cancel without an explicit customer type",
        "/subscription/cancel",
        () => ({ referenceId: orgs.B, returnUrl }),
      ],
      [
        "restore",
        "/subscription/restore",
        () => ({ referenceId: orgs.B, customerType: "organization" }),
      ],
      [
        "restore without an explicit customer type",
        "/subscription/restore",
        () => ({ referenceId: orgs.B }),
      ],
      [
        "upgrade of the existing subscription",
        "/subscription/upgrade",
        () => ({
          referenceId: orgs.B,
          plan: "growth",
          subscriptionId: stripeSubs.B,
          ...upgradeUrls,
        }),
      ],
    ];

    it.each(refused)(
      "an admin who is not the payer is refused: %s",
      async (_name, path, body) => {
        const res = await post("adminB", path, body());

        expect(res.status).toBe(403);
        expect(res.json.message).toBe(PAYER_MUST_MANAGE);
        expect(stripe().billingPortal.sessions.create).not.toHaveBeenCalled();
        expect(stripe().checkout.sessions.create).not.toHaveBeenCalled();
        expect(stripe().customers.create).not.toHaveBeenCalled();
        expect(stripe().subscriptions.update).not.toHaveBeenCalled();
      }
    );

    it("an admin who is not the payer is refused when the org's row lacks its customer", async () => {
      await db
        .update(subscription)
        .set({ stripeCustomerId: null })
        .where(eq(subscription.id, `${orgs.B}-sub`));

      const res = await post("adminB", "/subscription/billing-portal", {
        referenceId: orgs.B,
        customerType: "organization",
        returnUrl,
      });

      expect(res.status).toBe(403);
      expect(res.json.message).toBe(PAYER_MUST_MANAGE);
      expect(stripe().billingPortal.sessions.create).not.toHaveBeenCalled();
    });

    it("the payer opens the billing portal on their customer", async () => {
      const res = await post("payer", "/subscription/billing-portal", {
        referenceId: orgs.B,
        customerType: "organization",
        returnUrl,
      });

      expect(res.status).toBe(200);
      expect(stripe().billingPortal.sessions.create).toHaveBeenCalledWith(
        expect.objectContaining({ customer: customers.payer })
      );
    });

    it("the payer cancels", async () => {
      const res = await post("payer", "/subscription/cancel", {
        referenceId: orgs.B,
        customerType: "organization",
        returnUrl,
      });

      expect(res.status).toBe(200);
      expect(stripe().billingPortal.sessions.create).toHaveBeenCalledWith(
        expect.objectContaining({
          customer: customers.payer,
          flow_data: expect.objectContaining({ type: "subscription_cancel" }),
        })
      );
    });

    it("the payer restores", async () => {
      const res = await post("payer", "/subscription/restore", {
        referenceId: orgs.B,
        customerType: "organization",
      });

      expect(res.status).toBe(200);
    });
  });

  describe("a customer that pays for one org is managed by that org's admins", () => {
    it("an admin opens the billing portal on the org's subscription customer, not their own", async () => {
      const res = await post("soloAdmin", "/subscription/billing-portal", {
        referenceId: orgs.solo,
        customerType: "organization",
        returnUrl,
      });

      expect(res.status).toBe(200);
      expect(stripe().billingPortal.sessions.create).toHaveBeenCalledWith(
        expect.objectContaining({ customer: customers.soloPayer })
      );
    });

    it("an admin cancels", async () => {
      const res = await post("soloAdmin", "/subscription/cancel", {
        referenceId: orgs.solo,
        customerType: "organization",
        returnUrl,
      });

      expect(res.status).toBe(200);
      expect(stripe().billingPortal.sessions.create).toHaveBeenCalledWith(
        expect.objectContaining({ customer: customers.soloPayer })
      );
    });

    it.each(["active", "trialing"])(
      "a plan change on a %s subscription updates it on its existing customer",
      async (status) => {
        await db
          .update(subscription)
          .set({ status })
          .where(eq(subscription.id, `${orgs.solo}-sub`));
        const [stripeSub] = stripeSubsByCustomer.get(customers.soloPayer) ?? [];
        if (stripeSub) {
          stripeSub.status = status;
        }

        const res = await post("soloAdmin", "/subscription/upgrade", {
          referenceId: orgs.solo,
          plan: "growth",
          subscriptionId: stripeSubs.solo,
          ...upgradeUrls,
        });

        expect(res.status).toBe(200);
        expect(stripe().customers.create).not.toHaveBeenCalled();
        expect(stripe().checkout.sessions.create).not.toHaveBeenCalled();
        expect(stripe().billingPortal.sessions.create).toHaveBeenCalledWith(
          expect.objectContaining({
            customer: customers.soloPayer,
            flow_data: expect.objectContaining({
              subscription_update_confirm: expect.objectContaining({
                subscription: stripeSubs.solo,
              }),
            }),
          })
        );
      }
    );
  });

  describe("new subscriptions are billed to the org's own customer", () => {
    it("an org with no subscription gets a customer of its own at checkout", async () => {
      const res = await post("ownerC", "/subscription/upgrade", {
        referenceId: orgs.C,
        customerType: "organization",
        plan: "growth",
        ...upgradeUrls,
      });

      expect(res.status).toBe(200);
      expect(stripe().customers.create).toHaveBeenCalledTimes(1);
      expect(stripe().customers.create).toHaveBeenCalledWith(
        expect.objectContaining({
          metadata: expect.objectContaining({
            organizationId: orgs.C,
            customerType: "organization",
          }),
        })
      );
      expect(stripe().checkout.sessions.create).toHaveBeenCalledWith(
        expect.objectContaining({ customer: customers.created }),
        undefined
      );
      const [row] = await db
        .select({ stripeCustomerId: organization.stripeCustomerId })
        .from(organization)
        .where(eq(organization.id, orgs.C));
      expect(row?.stripeCustomerId).toBe(customers.created);
    });

    it("an admin upgrades a free org onto the org's own customer", async () => {
      const res = await post("freeAdmin", "/subscription/upgrade", {
        referenceId: orgs.free,
        customerType: "organization",
        plan: "growth",
        ...upgradeUrls,
      });

      expect(res.status).toBe(200);
      expect(stripe().customers.create).toHaveBeenCalledWith(
        expect.objectContaining({
          metadata: expect.objectContaining({ organizationId: orgs.free }),
        })
      );
      expect(stripe().checkout.sessions.create).toHaveBeenCalledWith(
        expect.objectContaining({ customer: customers.created }),
        undefined
      );
    });

    it("an org that already pays is not given a second customer", async () => {
      const res = await post("soloPayer", "/subscription/upgrade", {
        referenceId: orgs.solo,
        customerType: "organization",
        plan: "growth",
        ...upgradeUrls,
      });

      expect(res.status).toBe(400);
      expect(res.json.message).toBe(
        "This organization already has a subscription. Change its plan instead of starting a new one."
      );
      expect(stripe().customers.create).not.toHaveBeenCalled();
      expect(stripe().checkout.sessions.create).not.toHaveBeenCalled();
      const [row] = await db
        .select({ stripeCustomerId: organization.stripeCustomerId })
        .from(organization)
        .where(eq(organization.id, orgs.solo));
      expect(row?.stripeCustomerId).toBeNull();
    });

    it("an org that already pays is not given a second customer when the mode is in the query string", async () => {
      const res = await post(
        "soloPayer",
        "/subscription/upgrade",
        { referenceId: orgs.solo, plan: "growth", ...upgradeUrls },
        "?customerType=organization"
      );

      expect(res.status).toBe(400);
      expect(res.json.message).toBe(
        "This organization already has a subscription. Change its plan instead of starting a new one."
      );
      expect(stripe().customers.create).not.toHaveBeenCalled();
      expect(stripe().checkout.sessions.create).not.toHaveBeenCalled();
    });

    it.each([
      ["an org that already pays", () => orgs.solo, "soloAdmin"],
      ["an org with no subscription", () => orgs.C, "ownerC"],
    ])(
      "an upgrade on %s that names neither the org's subscription nor the org's own customer is refused",
      async (_name, org, as) => {
        const res = await post(as, "/subscription/upgrade", {
          referenceId: org(),
          plan: "growth",
          ...upgradeUrls,
        });

        expect(res.status).toBe(400);
        expect(res.json.message).toBe(
          "This page is out of date. Reload the page and try again to change the plan."
        );
        expect(stripe().customers.create).not.toHaveBeenCalled();
        expect(stripe().checkout.sessions.create).not.toHaveBeenCalled();
        expect(stripe().billingPortal.sessions.create).not.toHaveBeenCalled();
      }
    );
  });

  describe("a paid row reused from the free plan, with no customer recorded", () => {
    it("a plan change updates the subscription in place on the customer Stripe bills", async () => {
      const res = await post("reusedAdmin", "/subscription/upgrade", {
        referenceId: orgs.reused,
        plan: "growth",
        subscriptionId: stripeSubs.reused,
        ...upgradeUrls,
      });

      expect(res.status).toBe(200);
      expect(stripe().customers.create).not.toHaveBeenCalled();
      expect(stripe().checkout.sessions.create).not.toHaveBeenCalled();
      expect(stripe().billingPortal.sessions.create).toHaveBeenCalledWith(
        expect.objectContaining({
          customer: customers.reusedPayer,
          flow_data: expect.objectContaining({
            subscription_update_confirm: expect.objectContaining({
              subscription: stripeSubs.reused,
            }),
          }),
        })
      );
      expect(await rowCustomer(`${orgs.reused}-sub`)).toBe(
        customers.reusedPayer
      );
    });

    it("Manage Billing opens the customer Stripe bills", async () => {
      const res = await post("reusedAdmin", "/subscription/billing-portal", {
        referenceId: orgs.reused,
        customerType: "organization",
        returnUrl,
      });

      expect(res.status).toBe(200);
      expect(stripe().billingPortal.sessions.create).toHaveBeenCalledWith(
        expect.objectContaining({ customer: customers.reusedPayer })
      );
    });

    it("a failed Stripe read refuses the billing action and writes nothing", async () => {
      stripeMock.subscriptions.retrieve.mockRejectedValue(
        new Error("Stripe is unavailable")
      );

      const res = await post("reusedAdmin", "/subscription/billing-portal", {
        referenceId: orgs.reused,
        customerType: "organization",
        returnUrl,
      });

      expect(res.status).toBeGreaterThanOrEqual(400);
      expect(stripe().billingPortal.sessions.create).not.toHaveBeenCalled();
      expect(await rowCustomer(`${orgs.reused}-sub`)).toBeNull();
    });

    it("the org is not given a customer of its own", async () => {
      const res = await post("reusedPayer", "/subscription/upgrade", {
        referenceId: orgs.reused,
        customerType: "organization",
        plan: "growth",
        ...upgradeUrls,
      });

      expect(res.status).toBe(400);
      expect(stripe().customers.create).not.toHaveBeenCalled();
      expect(stripe().checkout.sessions.create).not.toHaveBeenCalled();
    });
  });

  it("the customer backfill writes nothing on a dry run and records Stripe's customer with apply", async () => {
    const { backfillSubscriptionCustomers } = await import(
      "../subscription-customer"
    );
    const client = stripeMock as unknown as Parameters<
      typeof backfillSubscriptionCustomers
    >[0];
    const expected = [
      {
        rowId: `${orgs.reused}-sub`,
        organizationId: orgs.reused,
        stripeSubscriptionId: stripeSubs.reused,
        stripeCustomerId: customers.reusedPayer,
      },
    ];

    const dryRun = await backfillSubscriptionCustomers(client, {
      apply: false,
      organizationIds: [orgs.reused, orgs.free],
    });
    expect(dryRun).toEqual(expected);
    expect(await rowCustomer(`${orgs.reused}-sub`)).toBeNull();

    const applied = await backfillSubscriptionCustomers(client, {
      apply: true,
      organizationIds: [orgs.reused, orgs.free],
    });
    expect(applied).toEqual(expected);
    expect(await rowCustomer(`${orgs.reused}-sub`)).toBe(customers.reusedPayer);
  });

  it("a completed checkout records the customer Stripe billed over a stale one", async () => {
    const stale = `cus_${PREFIX}_${stamp}_stale`;
    await db
      .update(subscription)
      .set({ stripeCustomerId: stale })
      .where(eq(subscription.id, `${orgs.free}-sub`));
    stripeSubsByCustomer.set(customers.created, [
      stripeSubscription(stripeSubs.checkout, customers.created),
    ]);
    const event = {
      id: "evt_checkout_stale",
      type: "checkout.session.completed",
      data: {
        object: {
          id: "cs_test",
          mode: "subscription",
          subscription: stripeSubs.checkout,
          customer: customers.created,
          client_reference_id: orgs.free,
          metadata: {
            subscriptionId: `${orgs.free}-sub`,
            referenceId: orgs.free,
          },
        },
      },
    };

    const res = await auth.handler(
      new Request(`${ORIGIN}/api/auth/stripe/webhook`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "stripe-signature": "t=1,v1=test",
        },
        body: JSON.stringify(event),
      })
    );

    expect(res.status).toBe(200);
    expect(await rowCustomer(`${orgs.free}-sub`)).toBe(customers.created);
  });

  it("a completed checkout records the customer on the row it reused", async () => {
    stripeSubsByCustomer.set(customers.created, [
      stripeSubscription(stripeSubs.checkout, customers.created),
    ]);
    const event = {
      id: "evt_checkout",
      type: "checkout.session.completed",
      data: {
        object: {
          id: "cs_test",
          mode: "subscription",
          subscription: stripeSubs.checkout,
          customer: customers.created,
          client_reference_id: orgs.free,
          metadata: {
            subscriptionId: `${orgs.free}-sub`,
            referenceId: orgs.free,
          },
        },
      },
    };

    const res = await auth.handler(
      new Request(`${ORIGIN}/api/auth/stripe/webhook`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "stripe-signature": "t=1,v1=test",
        },
        body: JSON.stringify(event),
      })
    );

    expect(res.status).toBe(200);
    const [row] = await db
      .select({
        stripeCustomerId: subscription.stripeCustomerId,
        stripeSubscriptionId: subscription.stripeSubscriptionId,
      })
      .from(subscription)
      .where(eq(subscription.id, `${orgs.free}-sub`));
    expect(row).toEqual({
      stripeCustomerId: customers.created,
      stripeSubscriptionId: stripeSubs.checkout,
    });
  });

  it("an org billed on its own customer deletes once its subscriptions are canceled", async () => {
    await db
      .update(organization)
      .set({ stripeCustomerId: customers.orgD })
      .where(eq(organization.id, orgs.D));
    await db.insert(subscription).values({
      id: `${orgs.D}-sub`,
      plan: "starter",
      referenceId: orgs.D,
      stripeCustomerId: customers.orgD,
      stripeSubscriptionId: stripeSubs.D,
      status: "active",
    });
    stripeSubsByCustomer.set(customers.orgD, [
      stripeSubscription(stripeSubs.D, customers.orgD),
    ]);

    const res = await post("ownerD", "/organization/delete", {
      organizationId: orgs.D,
    });

    expect(res.status).toBe(200);
    expect(stripe().subscriptions.cancel).toHaveBeenCalledWith(stripeSubs.D);
    // The plugin's own delete check read the org customer's subscriptions.
    expect(stripe().subscriptions.list).toHaveBeenCalledWith(
      expect.objectContaining({ customer: customers.orgD, status: "all" })
    );
    const rows = await db
      .select({ id: organization.id })
      .from(organization)
      .where(eq(organization.id, orgs.D));
    expect(rows).toHaveLength(0);
  });
});
