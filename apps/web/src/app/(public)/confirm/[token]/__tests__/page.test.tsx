import { ownScope } from "@wraps/db";
import { generateConfirmationToken } from "@wraps/email";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  createPublicPageFixture,
  NOT_FOUND,
} from "@/app/(public)/__tests__/public-page-fixture";
import ConfirmPage, { generateMetadata } from "../page";

// `next/font/google` only works in a Next build.
vi.mock("@/lib/preference-theme/fonts", () => ({
  getPreferenceFont: () => null,
}));

const PLAIN_METADATA = {
  title: "Confirm Subscription",
  description: "Confirm your email subscription",
};
const CONFIRM_BUTTON = "By confirming, you agree to receive emails";

const fixture = createPublicPageFixture();
let orgId: string;
let otherOrgId: string;

const propsFor = async (contactId: string, topicId: string) => ({
  params: Promise.resolve({
    token: await generateConfirmationToken(contactId, orgId, topicId),
  }),
});

async function renderPage(contactId: string, topicId: string) {
  return renderToStaticMarkup(
    await ConfirmPage(await propsFor(contactId, topicId))
  );
}

beforeAll(async () => {
  orgId = (await fixture.organization("main")).id;
  otherOrgId = (await fixture.organization("other")).id;
});

afterAll(() => fixture.cleanup());

describe("the confirm page of an organization's own contact", () => {
  let contactId: string;
  let news: { id: string; name: string };

  beforeAll(async () => {
    contactId = await fixture.contact(ownScope(orgId), "reader", {
      email: "subscriber@example.com",
    });
    news = await fixture.topic(ownScope(orgId), "news", {
      description: "Weekly product news",
      doubleOptIn: true,
    });
  });

  it("asks to confirm a pending subscription", async () => {
    await fixture.link(contactId, news.id, { status: "pending" });

    const html = await renderPage(contactId, news.id);

    expect(html).toContain(news.name);
    expect(html).toContain("Weekly product news");
    expect(html).toContain("s***r@example.com");
    expect(html).not.toContain("subscriber@example.com");
    expect(html).toContain(CONFIRM_BUTTON);
  });

  it("asks to confirm when there is no subscription yet", async () => {
    const topic = await fixture.topic(ownScope(orgId), "no-link");

    expect(await renderPage(contactId, topic.id)).toContain(CONFIRM_BUTTON);
  });

  it("asks to confirm a subscription that was never confirmed", async () => {
    const topic = await fixture.topic(ownScope(orgId), "unconfirmed");
    await fixture.link(contactId, topic.id, { status: "subscribed" });

    expect(await renderPage(contactId, topic.id)).toContain(CONFIRM_BUTTON);
  });

  it("says that a confirmed subscription is already there", async () => {
    const topic = await fixture.topic(ownScope(orgId), "confirmed");
    await fixture.link(contactId, topic.id, {
      status: "subscribed",
      confirmedAt: new Date(),
    });

    const html = await renderPage(contactId, topic.id);

    expect(html).toContain("Already Subscribed");
    expect(html).not.toContain(CONFIRM_BUTTON);
  });

  it("answers 404 for a contact of another organization", async () => {
    const foreign = await fixture.contact(ownScope(otherOrgId), "foreign", {
      email: "foreign@example.com",
    });

    await expect(renderPage(foreign, news.id)).rejects.toMatchObject(NOT_FOUND);
  });

  it("answers 404 for a topic of another organization", async () => {
    const foreign = await fixture.topic(ownScope(otherOrgId), "foreign");

    await expect(renderPage(contactId, foreign.id)).rejects.toMatchObject(
      NOT_FOUND
    );
  });

  it("titles the page with the topic's name", async () => {
    expect(await generateMetadata(await propsFor(contactId, news.id))).toEqual({
      ...PLAIN_METADATA,
      title: `Confirm Subscription - ${news.name}`,
    });
  });

  it("has the plain title when the topic is gone", async () => {
    expect(
      await generateMetadata(await propsFor(contactId, "no-such-topic"))
    ).toEqual(PLAIN_METADATA);
  });
});

describe("the confirm page with a token that isn't valid", () => {
  const params = () => ({ params: Promise.resolve({ token: "not-a-token" }) });

  it("says that the link expired", async () => {
    expect(renderToStaticMarkup(await ConfirmPage(params()))).toContain(
      "Link Expired"
    );
  });

  it("has the plain title", async () => {
    expect(await generateMetadata(params())).toEqual({
      title: "Confirm Subscription",
    });
  });
});
