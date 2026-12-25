// Inspector checks with real gestures in the installed Firefox: a press on another block with a value typed but not
// sent, and where focus lands after a column width is set.
import { check } from "../lib/checks.mjs";
import { openGestures, pause, TAB } from "../lib/gestures.mjs";

const g = await openGestures("real-inspector");
const { evaluate, inFrame, until, byText, type } = g;

/** The field labelled `label`, as a page expression. */
const field = (label) =>
  `[...document.querySelectorAll("label")].filter((l) => l.textContent === ${JSON.stringify(label)}).map((l) => document.getElementById(l.htmlFor))[0]`;
/** Scrolls only the sidebar to the field, and presses it. */
async function clickField(label) {
  const box = await until(`the ${label} field`, () =>
    evaluate(
      `(() => { const el = ${field(label)}; if (!el) return null; let pane = el.parentElement; while (pane && getComputedStyle(pane).overflowY !== "auto") pane = pane.parentElement; if (pane) { const p = pane.getBoundingClientRect(); pane.scrollTop += el.getBoundingClientRect().y - (p.y + p.height / 2); } const r = el.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`
    )
  );
  await g.pointer(box.x, box.y);
}

const COLUMN = `[...document.querySelectorAll("td[data-node-id]")].find((e) => e.textContent.trim() === "Column button")`;
const heading = () =>
  evaluate(`document.querySelector("h2")?.textContent ?? ""`);
async function clickCanvas(find, title, at) {
  await g.pressCanvas(await g.canvasPoint(find, at));
  await until(
    `the ${title} inspector`,
    async () => (await heading()).toLowerCase() === title.toLowerCase(),
    30_000
  );
}

async function fresh(label) {
  const id = await g.createTemplate({
    fixtureName: "align-plain",
    name: `Real Firefox ${label} ${Date.now().toString(36)}`,
    subject: "Alignment",
  });
  console.log(`== ${label} ${id}`);
  await g.open(id);
  await g.untilCanvas(byText("p", "Padded text"));
  await pause(8000);
  await g.watchOps();
}
const sent = () =>
  evaluate(
    `window.__ops.flatMap((b) => b.ops).map((o) => o.op + " " + (o.key ?? o.name ?? "widths") + "=" + (o.value ?? o.widths))`
  );
const padding = (find) => inFrame(`getComputedStyle(${find}).paddingTop`);

async function blockSwitch() {
  await fresh("A");
  await clickCanvas(byText("a", "Section button"), "Button");
  await clickField("Padding");
  await type("24");
  const typed = await evaluate(`${field("Padding")}.value`);
  // Near its right edge: the toolbar over the selected Button covers the left of the block above.
  await clickCanvas(byText("p", "Padded text"), "Text", "right");
  await pause(6000);
  const ops = await sent();
  const [first, second] = [
    await padding(byText("a", "Section button")),
    await padding(byText("p", "Padded text")),
  ];
  check(
    "A: clicking another block commits the typed Padding to the first block only, in one edit",
    typed === "24" &&
      ops.join() === "setStyle padding=24px" &&
      first === "24px" &&
      second === "0px",
    `typed ${typed} button ${first} text ${second} ${JSON.stringify(ops)}`
  );
}

async function columnWidth(how) {
  await fresh(`C ${how}`);
  await clickCanvas(COLUMN, "Column", "right");
  await clickField("Column 1 width");
  await g.selectAll();
  await type("60");
  if (how === "tab") await type(TAB);
  else await clickField("Column 2 width");
  await until("the edit", async () => (await sent()).length > 0);
  await pause(5000);
  const where = () =>
    evaluate(
      `(() => { const a = document.activeElement; return a === document.body ? "body" : (document.querySelector('label[for="' + a.id + '"]')?.textContent ?? a.tagName); })()`
    );
  const at = await where();
  await type("30");
  const value = await evaluate(`${field("Column 2 width")}.value`);
  check(
    `C (${how}): focus is in Column 2 width after the edit lands`,
    at === "Column 2 width",
    `focus ${at}`
  );
  check(
    `C (${how}): typing straight away lands in Column 2 width`,
    value === "30",
    `value ${value}`
  );
  check(
    `C (${how}): the selection stays on the Column`,
    (await heading()).toLowerCase() === "column",
    await heading()
  );
  const marked = await inFrame(
    `(() => { const el = document.querySelector("[data-wraps-canvas-selected]"); return el && { tag: el.tagName, first: el === el.parentElement.firstElementChild, text: el.textContent.trim() }; })()`
  );
  check(
    `C (${how}): the canvas highlight stays on that Column`,
    marked?.tag === "TD" && marked.first && marked.text === "Column button",
    JSON.stringify(marked)
  );
  check(
    `C (${how}): one edit`,
    (await sent()).length === 1,
    JSON.stringify(await sent())
  );
  await g.screenshot(`c-${how}`);
}

await g.runCases({
  "A block-switch": blockSwitch,
  "C width-tab": () => columnWidth("tab"),
  "C width-click": () => columnWidth("click"),
});
await g.finish();
