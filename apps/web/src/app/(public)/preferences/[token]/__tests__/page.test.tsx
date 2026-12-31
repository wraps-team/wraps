import { ownScope } from "@wraps/db";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  createPublicPageFixture,
  NOT_FOUND,
  type OrganizationWithTenants,
} from "@/app/(public)/__tests__/public-page-fixture";
import { generateUnsubscribeToken } from "@/lib/unsubscribe-token";
import PreferencesPage, { generateMetadata } from "../page";

// `next/font/google` only works in a Next build.
vi.mock("@/lib/preference-theme/fonts", () => ({
  getPreferenceFont: () => null,
}));

const fixture = createPublicPageFixture();
let org: { id: string; name: string };
let otherOrg: { id: string; name: string };

const propsFor = async (contactId: string, organizationId: string) => ({
  params: Promise.resolve({
    token: await generateUnsubscribeToken(contactId, organizationId),
  }),
});

async function renderPage(contactId: string, organizationId = org.id) {
  return renderToStaticMarkup(
    await PreferencesPage(await propsFor(contactId, organizationId))
  );
}

/** The state of the checkbox next to `text`, or "not shown". */
function checkbox(html: string, text: string) {
  const label = html.split("<label").find((part) => part.includes(text));
  if (!label) {
    return "not shown";
  }
  if (label.includes("Pending confirmation")) {
    return "pending";
  }
  return label.includes('checked=""') ? "ticked" : "not ticked";
}

beforeAll(async () => {
  org = await fixture.organization("main");
  otherOrg = await fixture.organization("other");
});

afterAll(() => fixture.cleanup());

describe("the preference page of an organization's own contact", () => {
  it("lists the organization's public topics with the contact's subscriptions", async () => {
    const scope = ownScope(org.id);
    const contactId = await fixture.contact(scope, "reader", {
      email: "reader@example.com",
    });
    const subscribed = await fixture.topic(scope, "subscribed", {
      description: "Weekly product news",
    });
    const pending = await fixture.topic(scope, "pending", {
      doubleOptIn: true,
    });
    const left = await fixture.topic(scope, "left");
    const neverJoined = await fixture.topic(scope, "never-joined");
    const hidden = await fixture.topic(scope, "hidden", { public: false });
    const foreign = await fixture.topic(ownScope(otherOrg.id), "foreign");
    await fixture.link(contactId, subscribed.id, { status: "subscribed" });
    await fixture.link(contactId, pending.id, { status: "pending" });
    await fixture.link(contactId, left.id, { status: "unsubscribed" });
    await fixture.link(contactId, hidden.id, { status: "subscribed" });

    const html = await renderPage(contactId);

    expect({
      subscribed: checkbox(html, subscribed.name),
      pending: checkbox(html, pending.name),
      left: checkbox(html, left.name),
      neverJoined: checkbox(html, neverJoined.name),
      hidden: checkbox(html, hidden.name),
      foreign: checkbox(html, foreign.name),
    }).toEqual({
      subscribed: "ticked",
      pending: "pending",
      left: "not ticked",
      neverJoined: "not ticked",
      hidden: "not shown",
      foreign: "not shown",
    });
    expect(html).toContain("Weekly product news");
  });

  it("shows the masked address and never the full one", async () => {
    const contactId = await fixture.contact(ownScope(org.id), "masked", {
      email: "subscriber@example.com",
    });

    const html = await renderPage(contactId);

    expect(html).toContain("s***r@example.com");
    expect(html).not.toContain("subscriber@example.com");
  });

  it("shows the text message consent and the preferred channel", async () => {
    const smsOrg = await fixture.organization("sms");
    await fixture.smsAccount(smsOrg.id);
    const contactId = await fixture.contact(ownScope(smsOrg.id), "sms", {
      email: "texts@example.com",
      phone: "+15550001234",
      smsStatus: "opted_in",
      preferredChannel: "sms",
    });

    const html = await renderPage(contactId, smsOrg.id);

    expect(checkbox(html, "•••• 1234")).toBe("ticked");
    expect(checkbox(html, ">SMS<")).toBe("ticked");
    expect(checkbox(html, ">Email<")).toBe("not ticked");
  });

  it("tells an unsubscribed contact so instead of listing topics", async () => {
    const contactId = await fixture.contact(ownScope(org.id), "gone", {
      email: "gone@example.com",
      emailStatus: "unsubscribed",
    });

    const html = await renderPage(contactId);

    expect(html).toContain(`any more emails from ${org.name}`);
    expect(html).not.toContain("<label");
  });

  it("answers 404 for a contact of another organization", async () => {
    const contactId = await fixture.contact(ownScope(otherOrg.id), "foreign", {
      email: "foreign@example.com",
    });

    await expect(renderPage(contactId, org.id)).rejects.toMatchObject(
      NOT_FOUND
    );
  });

  it("titles the page with the organization's name", async () => {
    expect(
      await generateMetadata(await propsFor("any-contact", org.id))
    ).toEqual({
      title: `Email Preferences - ${org.name}`,
      description: "Manage your email subscription preferences",
    });
  });
});

describe("the preference page in an organization with tenants", () => {
  let shared: OrganizationWithTenants;

  beforeAll(async () => {
    shared = await fixture.organizationWithTenants();
  });

  /** The state of each scope's topic on the page of `contactId`. */
  async function topicsOnPage(contactId: string) {
    const { own, a, b } = shared;
    const html = await renderPage(contactId, own.scope.organizationId);
    return {
      own: checkbox(html, own.topic.name),
      a: checkbox(html, a.topic.name),
      b: checkbox(html, b.topic.name),
    };
  }

  it.each([
    { status: "subscribed", shown: "ticked" },
    { status: "pending", shown: "pending" },
  ])(
    "lists only the tenant's topic, $shown when it is $status",
    async ({ status, shown }) => {
      const { a } = shared;
      const contactId = await fixture.contact(a.scope, `a-${status}`, {
        email: "reader@example.com",
      });
      await fixture.link(contactId, a.topic.id, { status });

      expect(await topicsOnPage(contactId)).toEqual({
        own: "not shown",
        a: shown,
        b: "not shown",
      });
    }
  );

  it("lists only the organization's own topic for its own contact", async () => {
    const { own } = shared;
    const contactId = await fixture.contact(own.scope, "own", {
      email: "reader@example.com",
    });
    await fixture.link(contactId, own.topic.id, { status: "subscribed" });

    expect(await topicsOnPage(contactId)).toEqual({
      own: "ticked",
      a: "not shown",
      b: "not shown",
    });
  });
});

describe("the preference page with a token that isn't valid", () => {
  const params = () => ({ params: Promise.resolve({ token: "not-a-token" }) });

  it("says that the link expired", async () => {
    expect(renderToStaticMarkup(await PreferencesPage(params()))).toContain(
      "Link Expired"
    );
  });

  it("has the plain title", async () => {
    expect(await generateMetadata(params())).toEqual({
      title: "Email Preferences",
    });
  });
});
