import { describe, expect, it } from "vitest";
import { lineDiff } from "../line-diff.js";

const lines = (n: number) =>
  Array.from({ length: n }, (_, i) => `line ${i + 1}`);

/** The diff's two sides, rebuilt from its hunks over the old text. */
function apply(before: string, diff: string[]): string {
  const old = before.split("\n");
  const out: string[] = [];
  let at = 0;
  for (const line of diff) {
    const header = /^@@ -(\d+)/.exec(line);
    if (header) {
      const start = Number(header[1]) - 1;
      out.push(...old.slice(at, start));
      at = start;
    } else if (line.startsWith("+")) {
      out.push(line.slice(1));
    } else {
      expect(old[at]).toBe(line.slice(1));
      if (line.startsWith(" ")) {
        out.push(old[at]);
      }
      at += 1;
    }
  }
  return [...out, ...old.slice(at)].join("\n");
}

describe("lineDiff", () => {
  it("is empty for equal text", () => {
    expect(lineDiff("a\nb\n", "a\nb\n")).toEqual([]);
  });

  it("shows changed lines with three lines of context", () => {
    const before = lines(20);
    const after = [...before];
    after[9] = "changed";

    expect(lineDiff(before.join("\n"), after.join("\n"))).toEqual([
      "@@ -7,7 +7,7 @@",
      " line 7",
      " line 8",
      " line 9",
      "-line 10",
      "+changed",
      " line 11",
      " line 12",
      " line 13",
    ]);
  });

  it.each([
    ["two far hunks", lines(30), (a: string[]) => ["x", ...a, "y"]],
    [
      "inserts and removals",
      lines(12),
      (a: string[]) => [a[0], "new", ...a.slice(3, 8), ...a.slice(9)],
    ],
    ["everything", lines(4), () => ["p", "q"]],
    ["from nothing", [""], () => ["p", "q", ""]],
  ])("rebuilds the new text: %s", (_name, before, change) => {
    const old = before.join("\n");
    const next = change(before).join("\n");
    expect(apply(old, lineDiff(old, next))).toBe(next);
  });
});
