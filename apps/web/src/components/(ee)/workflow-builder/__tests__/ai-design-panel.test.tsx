/**
 * Applying an AI-made flow keeps the ids the organization has and empties the
 * rest, each checked against its own list.
 * @vitest-environment jsdom
 */

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen } from "@testing-library/react";
import { beforeAll, expect, it, vi } from "vitest";

const chat = vi.hoisted(() => ({ messages: [] as unknown[] }));
vi.mock("@ai-sdk/react", () => ({
  useChat: () => ({ messages: chat.messages, status: "ready" }),
}));
vi.mock("@/hooks/use-ai-usage", () => ({
  useAiUsage: () => ({}),
  getAiUsageQueryKey: () => [],
}));
vi.mock("@/hooks/use-template-queries", () => ({
  useTemplates: () => ({ data: [{ id: "own-template" }] }),
}));

import { AIDesignPanel } from "../ai-design-panel";
import { useWorkflowStore } from "../use-workflow-store";
import { WorkflowDataProvider } from "../workflow-data-context";

beforeAll(() => {
  Element.prototype.scrollIntoView ??= vi.fn();
});

it("keeps known template, topic and segment ids and empties unknown ones", async () => {
  const configs = [
    { type: "trigger", triggerType: "segment_entry", segmentId: "own-segment" },
    { type: "send_email", templateId: "own-template" },
    { type: "send_email", templateId: "invented" },
    { type: "subscribe_topic", topicId: "own-topic", channel: "email" },
    { type: "subscribe_topic", topicId: "invented", channel: "email" },
  ];
  const steps = configs.map((config, index) => ({
    id: `step-${index}`,
    type: config.type,
    name: config.type,
    position: { x: 0, y: index * 100 },
    config,
  }));
  const flow = JSON.stringify({ steps, transitions: [] });
  chat.messages = [
    {
      id: "answer",
      role: "assistant",
      parts: [{ type: "text", text: `\`\`\`json\n${flow}\n\`\`\`` }],
    },
  ];
  render(
    <QueryClientProvider client={new QueryClient()}>
      <WorkflowDataProvider
        segments={[{ id: "own-segment", name: "Segment" }]}
        topics={[{ id: "own-topic", name: "Topic" }]}
        workflowId="workflow"
      >
        <AIDesignPanel orgSlug="org" workflowId="workflow" />
      </WorkflowDataProvider>
    </QueryClientProvider>
  );

  fireEvent.click(await screen.findByRole("button", { name: /apply/i }));

  const applied = useWorkflowStore.getState().getWorkflowDefinition().steps;
  expect(applied.map((step) => step.config)).toEqual([
    configs[0],
    configs[1],
    { ...configs[2], templateId: "" },
    configs[3],
    { ...configs[4], topicId: "" },
  ]);
});
