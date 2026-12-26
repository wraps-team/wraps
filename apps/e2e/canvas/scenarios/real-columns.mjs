// A column grip with real gestures in the installed Firefox: pointer capture over the canvas frame, focus taken out of
// the frame for a drag and given back, and one Undo.

import { check } from "../lib/checks.mjs";
import { openGestures, pause } from "../lib/gestures.mjs";

const g = await openGestures("real-columns");
const { evaluate, inFrame, until, act, move, down, up, byText } = g;

/** The cell holding "pad a": a Column with padding of its own to press on. */
const CELL = `${byText("p", "pad a")}?.closest("td")`;

async function fresh(label) {
  const id = await g.createTemplate({
    fixtureName: "columns-tailwind",
    name: `Columns real Firefox ${label} ${Date.now().toString(36)}`,
    subject: "Columns",
  });
  console.log(`== ${label} ${id}`);
  await g.open(id);
  await until("the outline", async () => (await g.rows()).length > 5, 120_000);
  await g.untilCanvas(`document.body.textContent.includes("intro")`);
  await pause(8000);
  await g.watchOps();
}

const sent = () => evaluate("window.__ops.flatMap((b) => b.ops)");
const at = () =>
  evaluate(
    `(() => { const a = document.activeElement; if (!a || a === document.body) return "body"; if (a.tagName === "IFRAME") return "frame"; return a.tagName + " " + (a.getAttribute("aria-label") ?? ""); })()`
  );
/** The widths of the cells in the padded Row, in percent of their sum. */
const shares = () =>
  inFrame(
    `(() => { const w = [...${CELL}.closest("tr").children].map((td) => td.getBoundingClientRect().width); const sum = w.reduce((a, b) => a + b, 0); return w.map((x) => Math.round(1000 * x / sum) / 10); })()`
  );
const shownValue = () =>
  evaluate(
    `document.querySelector('[data-slot="column-value"]')?.textContent ?? null`
  );
const undoButton = `[...document.querySelectorAll("button")].find((b) => b.textContent.trim() === "Undo")`;

/** A place near the top of the grip, above the padding grip in the middle of the Column's side, once it takes the pointer. */
async function grip() {
  await until("the column grip", () =>
    evaluate(
      `(() => { const e = document.querySelector('[data-slot="column-grip"]'); return !!e && getComputedStyle(e).pointerEvents === "auto"; })()`
    )
  );
  return evaluate(
    `(() => { const r = document.querySelector('[data-slot="column-grip"]').getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + Math.max(6, r.height * 0.2) }; })()`
  );
}

await g.runCases({
  async drag() {
    await fresh("drag");
    // A click in the Column's own padding, which leaves focus in the frame.
    await evaluate(
      `document.querySelector('iframe[title="Template canvas"]').scrollIntoView({ block: "end" })`
    );
    await pause(600);
    const cell = await g.canvasBox(CELL);
    await g.pressCanvas({ x: cell.x + 3, y: cell.y + 3 });
    await until(
      "the Column selected",
      () => inFrame(`${CELL}.hasAttribute("data-wraps-canvas-selected")`),
      15_000
    );
    await pause(600);
    check(
      "drag: a click in the canvas leaves focus in the frame",
      (await at()) === "frame",
      await at()
    );
    const before = await shares();
    const from = await grip();
    await act([move(from.x, from.y, 0), down]);
    await act([move(from.x + 58, from.y, 200)]);
    await pause(300);
    const shown = await shownValue();
    check(
      "drag: both widths follow over the frame, with focus out of it",
      !!shown && (await at()) === "body",
      `${shown}, ${await at()}`
    );
    // The window's blur ends a drag, and taking focus from the frame at the press must not count as one.
    await pause(1000);
    check(
      "drag: it is still on a second later",
      (await shownValue()) === shown,
      `${await shownValue()}`
    );
    await act([up]);
    await until("the write", async () => (await sent()).length >= 1, 30_000);
    await until(
      "the render",
      async () => (await shares())[0] > before[0] + 5,
      30_000
    );
    await pause(500);
    const ops = await sent();
    const widths = ops[0]?.widths ?? [];
    const after = await shares();
    check(
      "drag: the release writes the widths shown, once",
      ops.length === 1 &&
        ops[0].op === "setColumns" &&
        shown.replace(/\s+/g, " ").trim() === `${widths[0]}% / ${widths[1]}%` &&
        Math.abs(after[0] - widths[0]) <= 1,
      `${shown}, ${JSON.stringify(ops.map((o) => `${o.op} ${o.widths}`))}, ${after}`
    );
    check(
      "drag: focus is back in the frame",
      (await at()) === "frame",
      await at()
    );
    // Undo goes off 5 s after the edit: pressed as soon as it is on.
    await until("Undo on", () => evaluate(`!${undoButton}.disabled`), 10_000);
    const button = await evaluate(
      `(() => { const r = ${undoButton}.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`
    );
    await g.pointer(button.x, button.y);
    const back = await until(
      "the widths back",
      async () => {
        const now = await shares();
        return Math.abs(now[0] - before[0]) <= 0.5 ? now : null;
      },
      30_000
    ).catch(() => null);
    check(
      "drag: one Undo takes both widths back",
      !!back,
      `${after} -> ${back ?? (await shares())}, was ${before}`
    );
  },

  async beside() {
    await fresh("beside");
    // The first Row, whose second Column has no padding: its text starts on the edge.
    await g.clickRow("Row");
    await grip();
    const text = byText("p", "two b");
    const cell = await g.canvasBox(`${text}?.closest("td")`);
    const words = await g.canvasBox(text);
    const near = { x: cell.x + 6, y: words.y + words.h / 2 };
    await g.overCanvas(near);
    await act([move(near.x, near.y, 0), down, up, down, up]);
    const opened = await until(
      "the text edit",
      () => inFrame(`!!document.querySelector('[contenteditable="true"]')`),
      15_000
    ).catch(() => false);
    check(
      "beside: with the Row selected, a double-click 6px inside a Column's left edge opens its text",
      !!opened && (await g.canvasText()) === "two b",
      `${await g.canvasText()}`
    );
    await pause(500);
    check("beside: no edit", (await sent()).length === 0);
  },
});
await g.finish();
