import { describe, expect, it } from "vitest";
import type { ContactWithMeta } from "../contacts";
import { contactCSVColumns } from "../csv-columns";

function topicsCell(topics: ContactWithMeta["topics"]) {
  const column = contactCSVColumns.find((c) => c.header === "Topics");
  return column?.accessor({ topics } as ContactWithMeta);
}

describe("contact CSV Topics column", () => {
  it("lists only the topics the contact is subscribed to", () => {
    expect(
      topicsCell([
        {
          topicId: "a",
          topicName: "Newsletter",
          status: "subscribed",
          subscribedAt: null,
        },
        {
          topicId: "b",
          topicName: "Left out",
          status: "unsubscribed",
          subscribedAt: null,
        },
        {
          topicId: "c",
          topicName: "Waiting",
          status: "pending",
          subscribedAt: null,
        },
      ])
    ).toBe("Newsletter");
  });

  it("is empty without topics", () => {
    expect(topicsCell(undefined)).toBe("");
  });
});
