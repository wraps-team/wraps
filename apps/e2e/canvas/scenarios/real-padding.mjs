// Padding grips with real gestures in the installed Firefox: pointer capture over the canvas frame and outside its
// pane, focus taken out of the frame for a drag and given back, and real double-clicks past the grips.

import { check } from "../lib/checks.mjs";
import { ESC, openGestures, pause } from "../lib/gestures.mjs";

const g = await openGestures("real-padding");
const { evaluate, inFrame, until, act, move, down, up, press, byText } = g;

/** The Section holding "section": a table, whose padding is around the text. */
const SECTION = `${byText("p", "section")}?.closest("table")`;
const INTRO = byText("p", "intro");

async function fresh(label) {
  const id = await g.createTemplate({
    fixtureName: "padding-tailwind",
    name: `Padding real Firefox ${label} ${Date.now().toString(36)}`,
    subject: "Padding",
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
const selectedText = () =>
  inFrame(
    `document.querySelector("[data-wraps-canvas-selected]")?.textContent.trim() ?? null`
  );
const srcdoc = () =>
  evaluate(
    `document.querySelector('iframe[title="Template canvas"]').getAttribute("srcdoc")`
  );
const rendered = (side) =>
  inFrame(
    `parseFloat(getComputedStyle(document.querySelector("[data-wraps-canvas-selected]")).padding${side})`
  );
const shownValue = () =>
  evaluate(
    `document.querySelector('[data-slot="padding-value"]')?.textContent ?? null`
  );
const menuOpen = () =>
  evaluate(
    `(() => { const m = document.querySelector('[role="dialog"][aria-label="Insert block"]'); return !!m && !m.hasAttribute("data-closed"); })()`
  );
const editing = () =>
  inFrame(`!!document.querySelector('[contenteditable="true"]')`);

/** The middle of a grip, once it takes the pointer. */
async function grip(side) {
  await until(`the ${side} grip`, () =>
    evaluate(
      `(() => { const e = document.querySelector('[data-slot="padding-grip"][data-side="${side}"]'); return !!e && getComputedStyle(e).pointerEvents === "auto"; })()`
    )
  );
  return evaluate(
    `(() => { const r = document.querySelector('[data-slot="padding-grip"][data-side="${side}"]').getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`
  );
}

/** A click in the canvas on the Section's padding, which leaves focus in the frame. */
async function pickSection() {
  const b = await g.canvasBox(SECTION);
  await g.pressCanvas({ x: b.x + 6, y: b.y + 6 });
  await until(
    "the Section selected",
    async () => (await selectedText()) === "section",
    15_000
  );
  await pause(600);
}

/** Presses the grip and travels to `to`, leaving the button down. */
async function holding(side, to) {
  const from = await grip(side);
  await act([move(from.x, from.y, 0), down]);
  await act([move(...to(from), 200)]);
  await pause(300);
}

const oneOp = (n) =>
  until("the write", async () => (await sent()).length >= n, 30_000);
/** The render after the write is in the frame, with its geometry. */
const landed = async (side, px) => {
  await until("the render", async () => (await rendered(side)) === px, 30_000);
  await pause(1500);
};

async function doubleClick(x, y) {
  await act([move(x, y, 0), down, up, down, up]);
}

await g.runCases({
  async drag() {
    await fresh("drag");
    await pickSection();
    check(
      "drag: a click in the canvas leaves focus in the frame",
      (await at()) === "frame",
      await at()
    );
    const old = await srcdoc();
    await holding("top", (p) => [p.x, p.y + 14]);
    const shown = await shownValue();
    check(
      "drag: the number follows over the frame, with focus out of it",
      shown === "24px" && (await at()) === "body",
      `${shown}, ${await at()}`
    );
    // The window's blur ends a drag, and taking focus from the frame at the press must not count as one.
    await pause(1000);
    check(
      "drag: it is still on a second later",
      (await shownValue()) === "24px",
      `${await shownValue()}`
    );
    await act([up]);
    await oneOp(1);
    await landed("Top", 24);
    const ops = await sent();
    check(
      "drag: the release writes the number shown, once",
      ops.length === 1 &&
        ops[0].key === "paddingTop" &&
        ops[0].value === "24px",
      JSON.stringify(ops.map((o) => `${o.key} ${o.value}`))
    );
    check(
      "drag: focus is back in the frame",
      (await at()) === "frame",
      await at()
    );
    await press("/");
    await pause(900);
    check(
      "drag: / then opens the insert menu, in the new document",
      (await menuOpen()) && (await srcdoc()) !== old,
      await at()
    );
    await press(ESC);
  },

  async escape() {
    await fresh("escape");
    await pickSection();
    await holding("top", (p) => [p.x, p.y + 30]);
    const shown = await shownValue();
    await press(ESC);
    await pause(300);
    const gone = (await shownValue()) === null;
    await act([up]);
    await pause(1500);
    check(
      "escape: it ends the drag, and the release sends nothing",
      shown === "40px" && gone && (await sent()).length === 0,
      `shown ${shown}, label gone ${gone}, ${(await sent()).length} op(s)`
    );
    check(
      "escape: focus is back in the frame",
      (await at()) === "frame",
      await at()
    );
    const p = await grip("top");
    await act([move(p.x, p.y, 0), down, up]);
    await pause(1500);
    check(
      "escape: a press without movement sends nothing",
      (await sent()).length === 0,
      `${(await sent()).length} op(s)`
    );
  },

  async outside() {
    await fresh("outside");
    await pickSection();
    const frame = await g.frameBox();
    // Over the inspector, well outside the canvas pane.
    await holding("left", () => [frame.x - 250, frame.y + 300]);
    const shown = await shownValue();
    await act([up]);
    await pause(2500);
    const ops = await sent();
    check(
      "outside: released outside the pane it writes the number shown",
      ops.length === 1 && ops[0].value === shown,
      `shown ${shown}, wrote ${JSON.stringify(ops.map((o) => `${o.key} ${o.value}`))}`
    );
  },

  async double() {
    await fresh("double");
    await pickSection();
    const intro = await g.canvasBox(INTRO);
    const near = { x: intro.x + intro.w / 2, y: intro.y + 2 };
    await g.overCanvas(near);
    await doubleClick(near.x, near.y);
    const opened = await until("the text edit", editing, 15_000).catch(
      () => false
    );
    check(
      "double: near the top middle of an unselected Text it opens the edit",
      !!opened && (await selectedText()) === "intro",
      `${await selectedText()}`
    );
    await press(ESC);
    await until(
      "the text edit to close",
      async () => !(await editing()),
      15_000
    );
    await grip("top");
    const box = await g.canvasBox(INTRO);
    await doubleClick(box.x + box.w / 2, box.y + box.h / 2);
    check(
      "double: in the middle of a selected one-line Text it opens the edit",
      !!(await until("the text edit", editing, 15_000).catch(() => false))
    );
    await press(ESC);
    await pause(700);
    check("double: no edit", (await sent()).length === 0);
  },
});
await g.finish();
