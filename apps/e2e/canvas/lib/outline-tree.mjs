// The Outline panel as the outline and slash scenarios read it, with the fixture they both start from.
import { canvasFrame, inCanvas } from "./frame.mjs";

export const START = [
  "1 Html",
  "2 Tailwind",
  "3 Body",
  "4 Container",
  "5 Text alpha",
  "5 Text bravo",
  "5 Row",
  "6 Column",
  "7 Text first a",
  "7 Text first b",
  "6 Column",
  "7 Text second a",
  "5 Text charlie",
  "5 Button delta",
];
export const blocksOf = (list) =>
  list
    .slice(4)
    .map((r) => r.replace(/^\d+ /, ""))
    .join(" | ");
export const same = (a, b) => a.join("\n") === b.join("\n");
/** START with the row at `from` taken out and put back at `to`, at `level`. */
export function moved(from, to, level = null) {
  const list = [...START];
  const [row] = list.splice(START.indexOf(from), 1);
  list.splice(to, 0, level === null ? row : row.replace(/^\d+/, String(level)));
  return list;
}
/** The blocks' words in the order the source has them. */
export const order = (text) =>
  [
    ...text.matchAll(
      />\s*(alpha|bravo|first a|first b|second a|charlie|delta)\s*</g
    ),
  ]
    .map((m) => m[1])
    .join(" ");
export const START_ORDER = "alpha bravo first a first b second a charlie delta";

export function outlineTree(page) {
  const canvas = canvasFrame(page);
  const tree = () => page.getByRole("tree", { name: "Outline" });
  return {
    tree,
    item: (name) => tree().getByRole("treeitem", { name, exact: true }),
    /** Every row as `<level> <label>`. */
    rows: () =>
      tree()
        .getByRole("treeitem")
        .evaluateAll((els) =>
          els.map((e) => `${e.getAttribute("aria-level")} ${e.textContent}`)
        ),
    selected: () =>
      tree()
        .locator('[role="treeitem"][aria-selected="true"]')
        .evaluateAll((els) => els.map((e) => e.textContent).join()),
    focus: () =>
      page.evaluate(() => {
        const a = document.activeElement;
        if (!a || a === document.body) return "body";
        if (a.closest('[role="tree"]')) return `row ${a.textContent}`;
        return `${a.tagName} ${a.getAttribute("title") ?? a.textContent.trim().slice(0, 30)}`;
      }),
    highlighted: () =>
      inCanvas(() =>
        canvas
          .locator("[data-wraps-canvas-selected]")
          .evaluateAll((els) =>
            els.map((e) => e.textContent.trim().replace(/\s+/g, " ")).join()
          )
      ),
  };
}
