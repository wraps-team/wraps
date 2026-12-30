import type { WorkflowStep } from "@wraps/db";
import { describe, expect, it } from "vitest";
import { blankUnknownReferences } from "../(ee)/workflow-references";

const step = (
  config: WorkflowStep["config"],
  extra: Partial<WorkflowStep> = {}
): WorkflowStep => ({
  id: `step-${config.type}`,
  type: config.type,
  name: config.type,
  position: { x: 0, y: 0 },
  config,
  ...extra,
});

/** A flow that holds `id` in every place a workflow stores a reference. */
const flow = (id: string) => [
  step({
    type: "trigger",
    triggerType: "segment_entry",
    segmentId: id,
    topicId: id,
  }),
  step(
    { type: "send_email", templateId: id, subject: "Hello" },
    { cascadeChannels: [{ type: "email", templateId: id }] }
  ),
  step({ type: "send_sms", templateId: id }),
  step({ type: "subscribe_topic", topicId: id, channel: "email" }),
  step({ type: "unsubscribe_topic", topicId: id, channel: "email" }),
  step({ type: "delay", amount: 1, unit: "days" }),
];

const lists = (...ids: string[]) => {
  const rows = ids.map((id) => ({ id }));
  return { template: rows, topic: rows, segment: rows };
};

describe("blankUnknownReferences", () => {
  it("empties ids the organization doesn't have", () => {
    expect(blankUnknownReferences(flow("invented"), lists("real"), [])).toEqual(
      flow("")
    );
    expect(blankUnknownReferences(flow("invented"), lists(), [])).toEqual(
      flow("")
    );
  });

  it("keeps ids the organization has", () => {
    expect(blankUnknownReferences(flow("real"), lists("real"), [])).toEqual(
      flow("real")
    );
  });

  it("keeps ids the current workflow already holds", () => {
    const current = flow("pushed-slug");

    expect(
      blankUnknownReferences(flow("pushed-slug"), lists("real"), current)
    ).toEqual(current);
  });

  it("leaves a kind alone when its list hasn't loaded", () => {
    const steps = [
      step({ type: "send_email", templateId: "invented" }),
      step({ type: "subscribe_topic", topicId: "invented", channel: "email" }),
    ];

    expect(
      blankUnknownReferences(steps, { template: undefined, topic: [] }, [])
    ).toEqual([
      steps[0],
      step({ type: "subscribe_topic", topicId: "", channel: "email" }),
    ]);
  });
});
