import * as cdk from "aws-cdk-lib";
import { Template } from "aws-cdk-lib/assertions";
import { describe, expect, it } from "vitest";
import { WrapsEmail } from "./email.js";
import type { WrapsEmailProps } from "./types.js";

/**
 * Turning open or click tracking off must leave OPEN / CLICK out of the SES
 * event destination: SES adds the pixel and rewrites links only while the
 * configuration set is subscribed to them. `storeHistory: false` keeps the
 * history Lambda (and its asset bundling) out of synth.
 */
function eventTypes(props: WrapsEmailProps): string[] {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");
  new WrapsEmail(stack, "Email", props);
  const template = Template.fromStack(stack);
  const destinations = template.findResources(
    "AWS::SES::ConfigurationSetEventDestination"
  );
  const dest = Object.values(destinations)[0] as {
    Properties: { EventDestination: { MatchingEventTypes: string[] } };
  };
  return dest.Properties.EventDestination.MatchingEventTypes;
}

const all = [
  "send",
  "delivery",
  "open",
  "click",
  "bounce",
  "complaint",
  "reject",
  "renderingFailure",
  "deliveryDelay",
  "subscription",
];
const ALL = [
  "SEND",
  "DELIVERY",
  "OPEN",
  "CLICK",
  "BOUNCE",
  "COMPLAINT",
  "REJECT",
  "RENDERING_FAILURE",
  "DELIVERY_DELAY",
  "SUBSCRIPTION",
] as const;

describe("WrapsEmail: tracking choice reaches the event destination", () => {
  it("drops open when tracking.opens is false", () => {
    const types = eventTypes({
      tracking: { opens: false },
      events: { types: [...ALL], storeHistory: false },
    });
    expect(types).toEqual(all.filter((t) => t !== "open"));
  }, 30_000);

  it("drops click when tracking.clicks is false", () => {
    const types = eventTypes({
      tracking: { clicks: false },
      events: { types: [...ALL], storeHistory: false },
    });
    expect(types).toEqual(all.filter((t) => t !== "click"));
  }, 30_000);

  it("drops both when tracking.enabled is false", () => {
    const types = eventTypes({
      tracking: { enabled: false },
      events: { types: [...ALL], storeHistory: false },
    });
    expect(types).toEqual(all.filter((t) => t !== "open" && t !== "click"));
  }, 30_000);

  it("keeps every type with opens and clicks on, in order", () => {
    const types = eventTypes({
      events: { types: [...ALL], storeHistory: false },
    });
    expect(types).toEqual(all);
  }, 30_000);

  it("fails naming both settings when nothing is left", () => {
    expect(() =>
      eventTypes({
        tracking: { opens: false },
        events: { types: ["OPEN"], storeHistory: false },
      })
    ).toThrow(
      /events\.types[\s\S]*tracking\.opens|tracking\.opens[\s\S]*events\.types/
    );
  }, 30_000);
});
