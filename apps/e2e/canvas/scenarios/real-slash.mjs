// Insert-menu checks with real gestures in the installed Firefox: what needs a real parent blur, and a real
// double-click. Firefox's quick find on / can't be checked here: headless Firefox has no quick find bar.

import { check } from "../lib/checks.mjs";
import { END, ENTER, ESC, openGestures, pause } from "../lib/gestures.mjs";

const g = await openGestures("real-slash");
const {
  evaluate,
  inFrame,
  until,
  act,
  move,
  down,
  up,
  press,
  type,
  byText,
  rows,
  clickRow,
  canvasText,
  openOutline,
} = g;

const fresh = (label) => openOutline(`Slash real Firefox ${label}`);
const sent = () =>
  evaluate("window.__ops.flatMap((b) => b.ops).map((o) => o.op)");

const MENU = `document.querySelector('[role="dialog"][aria-label="Insert block"]')`;
const menuOpen = () =>
  evaluate(`!!${MENU} && !${MENU}.hasAttribute("data-closed")`);
const at = () =>
  evaluate(
    `(() => { const a = document.activeElement; if (!a || a === document.body) return "body"; if (a.tagName === "IFRAME") return "frame"; if (a.getAttribute("aria-label") === "Search blocks") return "search"; if (a.getAttribute("role") === "treeitem") return "row " + a.textContent; return a.tagName + " " + (a.getAttribute("aria-label") ?? a.textContent.trim().slice(0, 30)); })()`
  );
const searched = () =>
  evaluate(
    `document.querySelector('[aria-label="Search blocks"]')?.value ?? null`
  );
const slash = async () => {
  await press("/");
  await pause(900);
  return menuOpen();
};
/** The menu's place against the selected block's, in the page's coordinates. */
async function under(name) {
  const b = await g.canvasBox(
    `document.querySelector("[data-wraps-canvas-selected]")`
  );
  const m = await evaluate(
    `(() => { const r = ${MENU}.getBoundingClientRect(); return { x: r.x, y: r.y }; })()`
  );
  const gap = m.y - (b.y + b.h);
  const left = m.x - b.x;
  check(
    name,
    gap >= -1 && gap <= 12 && Math.abs(left) <= 3,
    `gap ${gap.toFixed(1)}px, left ${left.toFixed(1)}px`
  );
}
/** Near its right edge: the toolbar over the selected block covers the left of the block above it. */
const clickBlock = async (text) => {
  await g.pressCanvas(await g.canvasPoint(byText("p", text), "right"));
  await until(
    `${text} selected`,
    async () => (await canvasText()) === text,
    15_000
  );
  await pause(500);
};

const undoOn = () =>
  evaluate(
    `(() => { const b = [...document.querySelectorAll("button")].find((e) => e.textContent.trim() === "Undo"); return !b.disabled && b.getAttribute("aria-disabled") !== "true"; })()`
  );
const editing = () =>
  inFrame(`!!document.querySelector('[contenteditable="true"]')`);
/** Focus is in the frame, and the next Enter opens the selected block's text. */
async function backInFrame(name) {
  await pause(900);
  const where = await at();
  check(
    `${name}: focus is in the frame`,
    !(await menuOpen()) && where === "frame",
    where
  );
  await press(ENTER);
  const opened = await until("the text edit", editing, 8000).catch(() => false);
  check(`${name}: the next Enter opens the text edit`, !!opened, await at());
  if (opened) {
    await press(ESC);
    await until(
      "the text edit to close",
      async () => !(await editing()),
      15_000
    );
    await pause(700);
  }
}
/** Picks "Text" from an open menu with the keyboard and waits for the render. */
async function pickText(name) {
  const before = (await sent()).length;
  await type("Text");
  await press(ENTER);
  await pause(700);
  check(
    `${name}: focus is in the frame right after the pick`,
    (await at()) === "frame",
    await at()
  );
  await until("the insert", async () => (await sent()).length > before, 30_000);
  await until(
    "the render",
    () =>
      inFrame(
        `document.querySelector("[data-wraps-canvas-selected]")?.textContent.trim() !== "alpha"`
      ),
    30_000
  );
  await pause(1500);
}

console.log("quick find: not run, headless Firefox has no quick find bar");

await g.runCases({
  async "focus back with Undo off"() {
    await fresh("undo-off");
    await clickBlock("alpha");
    check("Undo off: the menu opens", await slash(), await at());
    check("Undo off: Undo is disabled when the menu closes", !(await undoOn()));
    await press(ESC);
    await backInFrame("Undo off, Escape");
    check("Undo off: / opens again", await slash(), await at());
    await pickText("Undo off, pick");
    check(
      "Undo off, pick: one insert",
      (await sent()).join() === "insert",
      JSON.stringify(await sent())
    );
    await backInFrame("Undo off, pick");
  },
  async "focus back with Undo on"() {
    await fresh("undo-on");
    await clickBlock("alpha");
    await slash();
    await pickText("Undo on, first pick");
    const open = await slash();
    check(
      "Undo on: the menu opens with an edit to undo",
      open && (await undoOn()),
      `menu ${open}, undo ${await undoOn()}`
    );
    await press(ESC);
    await backInFrame("Undo on, Escape");
    check("Undo on: / opens again", await slash(), await at());
    check("Undo on: Undo is enabled when the menu closes", await undoOn());
    await pickText("Undo on, second pick");
    await backInFrame("Undo on, pick");
    check(
      "Undo on: two inserts and nothing undone",
      (await sent()).join() === "insert,insert",
      JSON.stringify(await sent())
    );
  },
  async "a press elsewhere keeps its focus"() {
    await fresh("elsewhere");
    await clickBlock("alpha");
    check("press elsewhere: the menu is open", await slash(), await at());
    await clickRow("Text bravo");
    await pause(1200);
    check(
      "press on an outline row: the menu closes and the row keeps focus",
      !(await menuOpen()) && (await at()) === "row Text bravo",
      await at()
    );
    await clickBlock("alpha");
    await slash();
    const blank = await evaluate(
      `(() => { const r = [...document.querySelectorAll("button")].find((e) => e.textContent.trim() === "Mobile").getBoundingClientRect(); return { x: r.right + 120, y: r.y + r.height / 2 }; })()`
    );
    await g.pointer(blank.x, blank.y);
    await pause(1200);
    check(
      "press on empty space: the menu closes and focus is not sent to the frame",
      !(await menuOpen()) && (await at()) !== "frame",
      await at()
    );
  },
  async "from the canvas"() {
    await fresh("frame");
    await clickBlock("alpha");
    check(
      "canvas click: focus is in the frame",
      (await at()) === "frame",
      await at()
    );
    check("canvas: / opens the menu", await slash(), await at());
    check(
      "canvas: focus is in the search",
      (await at()) === "search",
      await at()
    );
    await under("canvas: the menu is under the block");
    await type("But");
    await pause(500);
    check(
      "canvas: typing goes into the search",
      (await searched()) === "But",
      `${await searched()}`
    );
    await press(ENTER);
    await until("the insert", async () => (await sent()).length > 0, 30_000);
    await pause(6000);
    const list = await rows();
    check(
      "canvas: one insert after the block",
      (await sent()).join() === "insert" &&
        list[4] === "5 Text alpha" &&
        list[5].startsWith("5 Button"),
      `${JSON.stringify(await sent())} ${list.slice(4).join(" | ")}`
    );
    check(
      "canvas: menu closed, focus back in the frame",
      !(await menuOpen()) && (await at()) === "frame",
      await at()
    );
    const again = await slash();
    check(
      "canvas: / again with no click opens after the insert",
      again,
      await at()
    );
    if (again) await under("canvas: that menu is under the new block");
    await press(ESC);
    await pause(800);
    check(
      "canvas: Escape gives the frame focus back",
      !(await menuOpen()) && (await at()) === "frame",
      await at()
    );
    check("canvas: a second / reopens", await slash(), await at());
    await press(ESC);
    await pause(800);
    check(
      "canvas: still one op",
      (await sent()).length === 1,
      JSON.stringify(await sent())
    );
  },
  async "from an outline row"() {
    await fresh("row");
    await clickRow("Text alpha");
    check("row: / opens the menu", await slash(), await at());
    await under("row: the menu is under the block");
    await press(ESC);
    await pause(800);
    check(
      "row: Escape gives the row focus back",
      !(await menuOpen()) && (await at()) === "row Text alpha",
      await at()
    );
    await slash();
    await type("Divi");
    await press(ENTER);
    await until("the insert", async () => (await sent()).length > 0, 30_000);
    await pause(6000);
    const list = await rows();
    check(
      "row: one insert, focus on the new block's row",
      (await sent()).join() === "insert" &&
        list[5].startsWith("5 Hr") &&
        (await at()) === `row ${list[5].slice(2)}`,
      `${list.slice(4).join(" | ")} / ${await at()}`
    );
  },
  async "click away"() {
    await fresh("away");
    await clickRow("Text alpha");
    check("click away: the menu is open", await slash(), await at());
    // Pressed near its right edge: the menu covers the left of the blocks under it.
    await g.pressCanvas(await g.canvasPoint(byText("p", "charlie"), "right"));
    await pause(1500);
    check(
      "click away: the menu closes and focus stays in the frame",
      !(await menuOpen()) && (await at()) === "frame",
      await at()
    );
    check("click away: the next / opens", await slash(), await at());
    await under("click away: under the clicked block");
    await press(ESC);
    await pause(800);
    check(
      "click away: the clicked block is selected, no edit",
      (await canvasText()) === "charlie" && (await sent()).length === 0,
      `${await canvasText()} ${JSON.stringify(await sent())}`
    );
  },
  async "text edit"() {
    await fresh("text");
    const p = await g.canvasPoint(byText("p", "bravo"));
    await g.overCanvas(p);
    // Both presses in one command: that is what Firefox reads as a double-click.
    await act([move(p.x, p.y, 0), down, up, down, up]);
    const opened = await until("the text edit", editing, 30_000).catch(
      () => false
    );
    check("double-click: a real double-click opens the text editor", !!opened);
    await pause(1500);
    await press(END);
    await type(" and/or");
    await pause(1000);
    const typed = await inFrame(
      `document.querySelector('[contenteditable="true"]').textContent`
    );
    check(
      "text edit: / is typed into the text, no menu",
      typed.includes("and/or") && !(await menuOpen()),
      `"${typed}"`
    );
  },
});
await g.finish();
