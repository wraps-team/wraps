// Outline panel checks with real gestures in the installed Firefox: picked-up rows against presses into the canvas,
// another window, the keyboard and a held drag.

import { check } from "../lib/checks.mjs";
import {
  DOWN,
  END,
  ESC,
  HOME,
  openGestures,
  pause,
  SPACE,
  UP,
} from "../lib/gestures.mjs";
import { blocksOf, moved, order, START, same } from "../lib/outline-tree.mjs";

const g = await openGestures("real-outline");
const {
  context,
  send,
  evaluate,
  inFrame,
  until,
  act,
  move,
  down,
  up,
  press,
  tap,
  byText,
  rows,
  rowBox,
  clickRow,
  canvasText,
  openOutline,
} = g;

const fresh = (label) => openOutline(`Outline real Firefox ${label}`);
const focusName = () =>
  evaluate(
    `(() => { const a = document.activeElement; if (!a || a === document.body) return "body"; if (a.getAttribute("role") === "treeitem") return "row " + a.textContent; return a.tagName + " " + (a.getAttribute("title") ?? a.textContent.trim().slice(0, 30)); })()`
  );
const grabbed = () =>
  evaluate(
    `document.querySelectorAll('[role="treeitem"][data-grabbed]').length`
  );
/** Drags `name` to just under the middle of the row `under`; `release: false` leaves it held. */
async function drag(name, under, release = true) {
  const from = await rowBox(name);
  const to = (await rowBox(under)).bottom - 3;
  const steps = [
    move(from.x, from.y, 0),
    down,
    move(from.x, from.y + 6),
  ];
  for (let i = 1; i <= 8; i++)
    steps.push(move(from.x, from.y + 6 + ((to - from.y - 6) * i) / 8), {
      type: "pause",
      duration: 30,
    });
  if (release) steps.push(up);
  await act(steps);
  await pause(600);
}
const sent = () =>
  evaluate(`window.__ops.flatMap((b) => b.ops).map((o) => o.op)`);
async function source() {
  const tab = await until("the Code tab", () =>
    evaluate(
      `(() => { const el = [...document.querySelectorAll('[role="tab"]')].find((e) => e.textContent.trim() === "Code"); if (!el) return null; const r = el.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`
    )
  );
  await g.pointer(tab.x, tab.y);
  await until(
    "the code editor",
    () => evaluate(`!!document.querySelector(".monaco-editor")`),
    90_000
  );
  await pause(5000);
  return g.savedSource();
}

await g.runCases({
  async "pick-up then canvas click"() {
    await fresh("leave");
    await clickRow("Text alpha");
    await tap(SPACE, DOWN);
    check(
      "pick-up: the rows show the step",
      same(await rows(), moved("5 Text alpha", 5)) && (await grabbed()) === 1,
      blocksOf(await rows())
    );
    await g.pressCanvas(await g.canvasPoint(byText("p", "charlie")));
    await pause(2000);
    check(
      "click into the canvas while picked up: the row goes back",
      same(await rows(), START) && (await grabbed()) === 0,
      blocksOf(await rows())
    );
    check(
      "click into the canvas while picked up: the outline takes no focus back",
      !(await focusName()).startsWith("row "),
      await focusName()
    );
    check(
      "click into the canvas while picked up: no op",
      (await sent()).length === 0,
      JSON.stringify(await sent())
    );
    await drag("Text alpha", "Text bravo");
    await until("the move", async () => (await sent()).length > 0, 30_000);
    await pause(5000);
    check(
      "dragging still works afterwards: one move",
      (await sent()).join() === "move" &&
        same(await rows(), moved("5 Text alpha", 5)),
      `${JSON.stringify(await sent())} ${blocksOf(await rows())}`
    );
    check(
      "drag: the moved row is selected and focused",
      (await focusName()) === "row Text alpha",
      await focusName()
    );
    check(
      "drag: the canvas highlights the moved block",
      (await canvasText()) === "alpha",
      await canvasText()
    );
    const code = order(await source());
    check(
      "drag: the Code view has the new order",
      code === "bravo alpha first a first b second a charlie delta",
      code
    );
  },
  async "window left then canvas click"() {
    await fresh("away");
    await evaluate(
      `(() => { window.__away = 0; window.addEventListener("blur", () => window.__away++); return true; })()`
    );
    await clickRow("Text alpha");
    await tap(SPACE, DOWN);
    const { context: other } = await send("browsingContext.create", {
      type: "window",
      background: false,
    });
    await send("browsingContext.activate", { context: other });
    await pause(1500);
    const away = await evaluate(`window.__away`);
    const stillUp = await grabbed();
    await send("browsingContext.activate", { context });
    await g.pressCanvas(await g.canvasPoint(byText("p", "charlie")));
    await pause(2000);
    await send("browsingContext.close", { context: other });
    check(
      "window left while picked up: the window did blur, and the row stayed up",
      away > 0 && stillUp === 1,
      `${away} blur(s), ${stillUp} up`
    );
    check(
      "then a click straight into the canvas: the row goes back, no op",
      same(await rows(), START) &&
        (await grabbed()) === 0 &&
        (await sent()).length === 0,
      `${blocksOf(await rows())} ${await focusName()}`
    );
    await drag("Text alpha", "Text bravo");
    await until("the move", async () => (await sent()).length > 0, 30_000);
    await pause(5000);
    check(
      "and dragging works after it: one move",
      (await sent()).join() === "move" &&
        same(await rows(), moved("5 Text alpha", 5)),
      `${JSON.stringify(await sent())} ${blocksOf(await rows())}`
    );
  },
  async "steps, Home and End"() {
    await fresh("stays-up");
    await clickRow("Text alpha");
    await tap(SPACE);
    const seen = [];
    for (const key of [DOWN, DOWN, DOWN, UP, END, HOME]) {
      await tap(key);
      await pause(400);
      seen.push(
        `${await grabbed()}@${(await rows()).findIndex((r) => r.endsWith("Text alpha"))}`
      );
    }
    check(
      "keyboard steps, End and Home: the row stays up through each",
      seen.every((s) => s.startsWith("1@")),
      seen.join(" ")
    );
    await tap(ESC);
    check(
      "keyboard steps, End and Home: Escape puts it back, no op",
      same(await rows(), START) && (await sent()).length === 0,
      blocksOf(await rows())
    );
  },
  async "keyboard move"() {
    await fresh("keys");
    await clickRow("Text bravo");
    await tap(SPACE, UP, SPACE);
    await until("the move", async () => (await sent()).length > 0, 30_000);
    await pause(5000);
    check(
      "keyboard: pick up, move, drop sends one move",
      (await sent()).join() === "move" &&
        same(await rows(), moved("5 Text bravo", 4)),
      `${JSON.stringify(await sent())} ${blocksOf(await rows())}`
    );
    check(
      "keyboard: the moved row is selected and focused",
      (await focusName()) === "row Text bravo",
      await focusName()
    );
  },
  async "typed name with a space"() {
    await fresh("typed");
    await clickRow("Text alpha");
    await g.type("text bravo");
    await pause(800);
    check(
      "typing a name with a space: focus moves to it, nothing picked up",
      (await focusName()) === "row Text bravo" && (await grabbed()) === 0,
      `${await focusName()} grabbed ${await grabbed()}`
    );
    check(
      "typing a name with a space: no op",
      (await sent()).length === 0 && same(await rows(), START)
    );
  },
  async "drag preview"() {
    await fresh("preview");
    await drag("Text first a", "Text second a", false);
    await g.screenshot("dragging");
    check(
      "held drag: one drag preview is on the page",
      (await evaluate(
        `document.querySelectorAll("[data-drag-preview]").length`
      )) === 1
    );
    await press(ESC);
    await act([up]);
    await pause(1500);
    check(
      "Escape during a drag: rows back, no op, no preview",
      same(await rows(), START) &&
        (await sent()).length === 0 &&
        (await evaluate(
          `document.querySelectorAll("[data-drag-preview]").length`
        )) === 0,
      blocksOf(await rows())
    );
  },
});
await g.finish();
