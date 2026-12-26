// The padding grips on the selected block: what a drag writes and shows, when it writes nothing, which sides have a
// grip, and what stays clickable around them.

import { runCases } from "../lib/cases.mjs";
import { check } from "../lib/checks.mjs";
import { canvasFrame, FrameLost, inCanvas } from "../lib/frame.mjs";
import { outlineTree } from "../lib/outline-tree.mjs";
import { openScenario } from "../lib/scenario.mjs";
import { createTemplate } from "../lib/templates.mjs";
import { undo } from "../lib/undo.mjs";
import { watchWrites } from "../lib/writes.mjs";

const scenario = await openScenario("padding", {
  viewport: { width: 1440, height: 900 },
});
const { base: BASE, slug: SLUG, engine: ENGINE, page, sleep, shot } = scenario;

const ops = [];
let requests = 0;
const failures = [];
const consoleErrors = [];
const writes = watchWrites(page, {
  onWrite(r) {
    if (r.url().includes("/editor/ops")) {
      requests++;
      ops.push(...scenario.postDataJSON(r).ops);
    }
  },
  onGivenUp(r, reason) {
    failures.push(
      `given up ${new URL(r.url()).pathname.split("/editor")[1]} ${reason}`
    );
  },
});
page.on("response", async (r) => {
  const url = r.url();
  // A render of a draft that was just kept answers 404 and is sent again.
  if (
    url.includes("/editor/") &&
    r.status() >= 400 &&
    !(url.includes("/editor/render") && r.status() === 404)
  ) {
    scenario.drafts.failUnlessLateKeep(r, (body) => {
      failures.push(
        `${r.status()} ${new URL(url).pathname.split("/editor")[1]} ${body.slice(0, 200)}`
      );
    });
  }
});
page.on("console", (m) => {
  if (
    m.type() === "error" &&
    !m.text().startsWith("[PostHog.js]") &&
    !/status of 404|ERR_FAILED|Cross-Origin Request Blocked|access control checks/.test(
      m.text()
    )
  )
    consoleErrors.push(m.text().slice(0, 200));
});

const canvas = canvasFrame(page);
const { item, selected } = outlineTree(page);
const frameEl = () => page.locator('iframe[title="Template canvas"]');
const pane = () => page.locator('[data-slot="canvas-pane"]');
const bar = () => page.getByRole("toolbar", { name: "Block actions" });
const grips = () => page.locator('[data-slot="padding-grip"]');
const grip = (side) =>
  page.locator(`[data-slot="padding-grip"][data-side="${side}"]`);
const valueLabel = () => page.locator('[data-slot="padding-value"]');
const menu = () => page.getByRole("dialog", { name: "Insert block" });
const button = (name) => page.getByRole("button", { name, exact: true });
/** The inspector has buttons of the toolbar's names too. */
const barButton = (name) => bar().getByRole("button", { name, exact: true });
const editable = () => canvas.locator('[contenteditable="true"]').first();
const block = (text) => canvas.getByText(text, { exact: true }).first();
const marked = () => canvas.locator("[data-wraps-canvas-selected]").first();
const selectedBox = () => inCanvas(() => marked().boundingBox());
const shows = async (locator, timeout = 8000) =>
  locator.waitFor({ state: "visible", timeout }).then(
    () => true,
    () => false
  );
const shownSides = () =>
  grips().evaluateAll((els) => els.map((e) => e.dataset.side).join());
/** Where the dashboard's focus is. */
const at = () =>
  page.evaluate(() => {
    const a = document.activeElement;
    if (!a || a === document.body) return "body";
    if (a.tagName === "IFRAME") return "frame";
    return `${a.tagName} ${a.getAttribute("aria-label") ?? a.textContent.trim().slice(0, 30)}`;
  });

/** The grips are up and have sat past the moment they take no pointer. */
async function up() {
  const there = await shows(grips().first(), 20_000);
  await sleep(600);
  return there;
}

async function fresh(label) {
  const id = await createTemplate(scenario, {
    fixtureName: "padding-tailwind",
    name: `Padding ${label} ${ENGINE} ${Date.now().toString(36)}`,
    subject: "Padding",
  });
  await page.goto(`${BASE}/${SLUG}/emails/templates/${id}`, {
    timeout: 180_000,
  });
  await page
    .getByRole("tree", { name: "Outline" })
    .getByRole("treeitem", { name: "Html", exact: true })
    .waitFor({ timeout: 120_000 });
  await inCanvas(() => block("intro").waitFor({ timeout: 60_000 }));
  await sleep(2000);
  ops.length = 0;
  requests = 0;
}

/** Selects from the outline, and waits for the grips. */
async function select(name, nth = 0) {
  await item(name).nth(nth).click();
  await up();
}

/** The computed padding the render draws for the selected block: Body's is on the cell inside it. */
const rendered = () =>
  inCanvas(() =>
    marked().evaluate((el) => {
      const target =
        el.tagName === "BODY"
          ? [...el.querySelectorAll("td")].find(
              (td) => !td.hasAttribute("data-node-id")
            )
          : el;
      const s = getComputedStyle(target);
      return {
        top: Number.parseFloat(s.paddingTop),
        right: Number.parseFloat(s.paddingRight),
        bottom: Number.parseFloat(s.paddingBottom),
        left: Number.parseFloat(s.paddingLeft),
      };
    })
  );

/** Presses the side's grip and travels, leaving the button down. Returns where the pointer is. */
async function holding(side, dx, dy) {
  await grip(side).scrollIntoViewIfNeeded();
  await sleep(100);
  const box = await grip(side).boundingBox();
  const x = box.x + box.width / 2;
  const y = box.y + box.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + dx, y + dy, { steps: 4 });
  await sleep(200);
  return { x: x + dx, y: y + dy };
}

const shownValue = async () =>
  (await valueLabel().count()) ? valueLabel().textContent() : null;

/** A whole drag. Returns the number it showed just before the release. */
async function drag(side, dx, dy) {
  await holding(side, dx, dy);
  const shown = await shownValue();
  await page.mouse.up();
  return shown;
}

/** Runs `act`, which writes, then waits for the write and its render. Short of `settled`: Undo goes off after 5 s. */
async function writing(act) {
  const before = writes.sent;
  const value = await act();
  const t0 = Date.now();
  while (
    (writes.sent <= before || writes.renderedAfter < writes.sent) &&
    Date.now() - t0 < 60_000
  )
    await sleep(100);
  await sleep(500);
  return value;
}

/** More padding: down for top and bottom, inward for left and right. */
const TRAVEL = {
  top: [0, 14],
  right: [-14, 0],
  bottom: [0, 14],
  left: [14, 0],
};
const KEY = {
  top: "paddingTop",
  right: "paddingRight",
  bottom: "paddingBottom",
  left: "paddingLeft",
};
const cap = (s) => s[0].toUpperCase() + s.slice(1);

/** Each side of the block that has a grip: dragged, read in the render, and taken back with one Undo. */
async function eachSide(label, row, nth, sides) {
  await fresh(label);
  await select(row, nth);
  check(
    `${label}: its grips`,
    (await shownSides()) === sides.join(),
    await shownSides()
  );
  // Body's bands come from the cell inside it: its grips still sit on the block.
  if (label === "body")
    await onEdges("body: the grips are on its edges", sides);
  for (const side of sides) {
    await select(row, nth);
    const start = await rendered();
    const px = start[side] + 14;
    const before = requests;
    const shown = await writing(() => drag(side, ...TRAVEL[side]));
    const op = ops.at(-1);
    check(
      `${label} ${side}: the number shown is the number written, once`,
      shown === `${px}px` &&
        requests === before + 1 &&
        op.key === KEY[side] &&
        op.value === `${px}px`,
      `shown ${shown}, ${requests - before} request(s), ${op?.key} ${op?.value}`
    );
    let now;
    await writing(async () => {
      await undo(scenario, {
        read: async () => {
          now = await rendered();
        },
      });
    });
    check(
      `${label} ${side}: the render has it`,
      now[side] === px,
      `${start[side]} -> ${now[side]}`
    );
    await select(row, nth);
    const back = await rendered();
    check(
      `${label} ${side}: one Undo takes it back`,
      back[side] === start[side] && requests === before + 1,
      `${back[side]}`
    );
  }
}

/** Each grip is centred on the middle of its edge of the block. */
async function onEdges(name, sides) {
  const b = await selectedBox();
  const want = {
    top: [b.x + b.width / 2, b.y],
    right: [b.x + b.width, b.y + b.height / 2],
    bottom: [b.x + b.width / 2, b.y + b.height],
    left: [b.x, b.y + b.height / 2],
  };
  const off = [];
  for (const side of sides) {
    const g = await grip(side).boundingBox();
    off.push(
      Math.max(
        Math.abs(g.x + g.width / 2 - want[side][0]),
        Math.abs(g.y + g.height / 2 - want[side][1])
      )
    );
  }
  check(
    name,
    off.length > 0 && Math.max(...off) <= 1.5,
    off.map((n) => n.toFixed(1)).join()
  );
}

const ALL = ["top", "right", "bottom", "left"];

const cases = {
  section: () => eachSide("section", "Section", 0, ALL),
  column: () => eachSide("column", "Column", 0, ALL),
  button: () => eachSide("button", "Button button", 0, ALL),
  body: () => eachSide("body", "Body", 0, ALL),
  // One line is too short for a left or a right grip.
  text: () => eachSide("text", "Text intro", 0, ["top", "bottom"]),

  async nothing() {
    await fresh("nothing");
    await select("Text intro");
    const zero = (await rendered()).top;
    const shown = await drag("top", 0, -60);
    await sleep(1500);
    check(
      "nothing: past 0 on a side at 0 shows 0 and sends nothing",
      zero === 0 && shown === "0px" && requests === 0,
      `from ${zero}, shown ${shown}, ${requests} request(s)`
    );
    await drag("top", 0, 0);
    await sleep(1500);
    check(
      "nothing: a press without movement sends nothing",
      requests === 0,
      `${requests}`
    );
    await select("Section");
    await drag("top", 0, 2);
    await sleep(1500);
    check(
      "nothing: a travel of 2px sends nothing",
      requests === 0,
      `${requests}`
    );
  },

  async escape() {
    await fresh("escape");
    // A click in the canvas, so that focus is in the frame at the press.
    await inCanvas(() =>
      canvas
        .getByText("section", { exact: true })
        .locator("xpath=ancestor::table[1]")
        .click({ position: { x: 6, y: 6 } })
    );
    await up();
    const from = await at();
    check(
      "escape: a click in the canvas selects the Section, with focus in the frame",
      (await selected()) === "Section" && from === "frame",
      `${await selected()}, ${from}`
    );
    await holding("top", 0, 30);
    const shown = await shownValue();
    // The window's blur ends a drag, and taking focus from the frame at the press must not count as one.
    await sleep(1000);
    check(
      "escape: a drag begun with focus in the frame is still on a second later",
      shown === "40px" && (await shownValue()) === "40px",
      `${shown}, then ${await shownValue()}`
    );
    await page.keyboard.press("Escape");
    await sleep(300);
    const gone = (await valueLabel().count()) === 0;
    await page.mouse.up();
    await sleep(1500);
    check(
      "escape: it ends the drag, and the release sends nothing",
      shown === "40px" && gone && requests === 0,
      `shown ${shown}, label gone ${gone}, ${requests} request(s)`
    );
    check(
      "escape: focus is back in the frame",
      (await at()) === "frame",
      await at()
    );
    await page.keyboard.press("/");
    check(
      "escape: / then opens the insert menu",
      await shows(menu()),
      await at()
    );
    await page.keyboard.press("Escape");
    await sleep(800);
    check(
      "escape: the block is still selected",
      (await selected()) === "Section",
      await selected()
    );
    await up();
    await inCanvas(() =>
      canvas
        .getByText("section", { exact: true })
        .locator("xpath=ancestor::table[1]")
        .click({ position: { x: 6, y: 6 } })
    );
    await sleep(600);
    const before = await at();
    const old = await frameEl().getAttribute("srcdoc");
    await writing(() => drag("top", 0, 14));
    await sleep(1500);
    check(
      "escape: after a drag begun with focus in the frame, focus is back there",
      before === "frame" && (await at()) === "frame" && requests === 1,
      `${before} -> ${await at()}, ${requests} request(s)`
    );
    await page.keyboard.press("/");
    const opened = await shows(menu());
    const [b, m] = opened
      ? [await selectedBox(), await menu().boundingBox()]
      : [null, null];
    check(
      "escape: / then opens the insert menu under the block, in the new document",
      opened &&
        (await frameEl().getAttribute("srcdoc")) !== old &&
        Math.abs(m.x - b.x) <= 3 &&
        m.y - (b.y + b.height) <= 12,
      opened ? `${(m.x - b.x).toFixed(0)},${(m.y - b.y).toFixed(0)}` : "no menu"
    );
    await page.keyboard.press("Escape");
    await sleep(500);
  },

  async doubleClick() {
    // The installed Firefox's driver fires no `dblclick`: `real-padding` double-clicks there.
    if (ENGINE === "firefox-installed") return;
    await fresh("double");
    await select("Section");
    const b = await inCanvas(() => block("intro").boundingBox());
    await page.mouse.dblclick(b.x + b.width / 2, b.y + 2);
    const opened = await shows(editable(), 15_000);
    check(
      "double: near the top middle of an unselected Text it opens the edit",
      opened && (await selected()) === "Text intro",
      `${await selected()}`
    );
    await page.keyboard.press("Escape");
    await up();
    const again = await inCanvas(() => block("intro").boundingBox());
    await page.mouse.dblclick(
      again.x + again.width / 2,
      again.y + again.height / 2
    );
    check(
      "double: in the middle of a selected one-line Text it opens the edit",
      await shows(editable(), 15_000)
    );
    await sleep(500);
    check(
      "double: no grips while the text is edited",
      (await grips().count()) === 0
    );
    await page.keyboard.press("Escape");
    await up();
    check("double: no edit", requests === 0, `${requests}`);
  },

  async toolbar() {
    await fresh("toolbar");
    await select("Text section");
    const [t, g] = [await bar().boundingBox(), await grip("top").boundingBox()];
    check(
      "toolbar: it sits above the top grip",
      t.y + t.height <= g.y + 0.5,
      `toolbar ends ${(t.y + t.height).toFixed(1)}, grip starts ${g.y.toFixed(1)}`
    );
    await writing(() => barButton("Align center").click());
    check(
      "toolbar: a press on it writes, beside the top grip",
      requests === 1 && ops.at(-1).key === "textAlign",
      `${requests} request(s), ${ops.at(-1)?.key}`
    );
  },

  async second() {
    await fresh("second");
    await select("Section");
    await writing(() => drag("top", 0, 14));
    await up();
    const shown = await writing(() => drag("top", 0, 10));
    check(
      "second: a drag straight after starts from the new value",
      shown === "34px" &&
        requests === 2 &&
        ops.at(-1).value === "34px" &&
        (await rendered()).top === 34,
      `shown ${shown}, ${requests} request(s), ${(await rendered()).top}`
    );
  },

  async without() {
    await fresh("without");
    await select("Section", 1);
    check(
      "without: the overridden side has no grip",
      (await shownSides()) === "right,bottom,left",
      await shownSides()
    );
    await inCanvas(() => block("a link").click());
    await bar().waitFor({ timeout: 20_000 });
    await sleep(1500);
    check(
      "without: an inline Link has none",
      (await inCanvas(() => marked().evaluate((e) => e.tagName))) === "A" &&
        (await grips().count()) === 0,
      await shownSides()
    );
    check("without: no edit", requests === 0, `${requests}`);
  },

  async inspector() {
    await fresh("inspector");
    await select("Section");
    const one = page.getByLabel("Padding", { exact: true });
    check(
      "inspector: one Padding field before the drag",
      (await one.count()) === 1 && (await one.inputValue()) === "10px 20px"
    );
    await writing(() => drag("left", 14, 0));
    const left = page.getByLabel("Padding left");
    check(
      "inspector: it shows the new side",
      (await shows(left)) && (await left.inputValue()) === "34px",
      (await left.count()) ? await left.inputValue() : "no field"
    );
    // Typed and not yet committed: the press on a grip is what commits it.
    await up();
    const top = page.getByLabel("Padding top");
    await top.fill("30px");
    const before = requests;
    await writing(async () => {
      await holding("top", 0, 14);
      await page.mouse.up();
    });
    await sleep(1500);
    const sent = ops.slice(-1).map((o) => `${o.key} ${o.value}`);
    check(
      "inspector: a value typed there is sent when a grip is pressed, and nothing else",
      requests === before + 1 && sent.join() === "paddingTop 30px",
      `${requests - before} request(s), ${sent.join()}`
    );
  },

  async widths() {
    await fresh("widths");
    await button("Mobile").click();
    await sleep(1500);
    await select("Section");
    await onEdges("widths: mobile, the grips are on the block's edges", ALL);
    const shown = await writing(() => drag("right", -14, 0));
    check(
      "widths: a drag in the mobile preview writes",
      shown === "34px" && requests === 1 && (await rendered()).right === 34,
      `shown ${shown}, ${requests} request(s)`
    );
    await button("Desktop").click();
    await sleep(1500);
    await up();
    check(
      "widths: the desktop email has it too",
      (await rendered()).right === 34,
      `${(await rendered()).right}`
    );
    await onEdges("widths: desktop, the grips are on the block's edges", ALL);
  },

  async scrolled() {
    await page.setViewportSize({ width: 1440, height: 520 });
    await fresh("scrolled");
    await select("Section");
    await pane().evaluate((el) => {
      el.scrollTop = 90;
    });
    await sleep(600);
    const top = await pane().evaluate((el) => el.scrollTop);
    await onEdges("scrolled: the grips are on the block's edges", ALL);
    const shown = await writing(() => drag("bottom", 0, 14));
    check(
      "scrolled: a drag with the pane scrolled writes what it shows",
      top > 0 && shown === "24px" && (await rendered()).bottom === 24,
      `scrollTop ${top}, shown ${shown}`
    );
    await page.setViewportSize({ width: 1440, height: 900 });
  },

  async outside() {
    await fresh("outside");
    await select("Section");
    const f = await frameEl().boundingBox();
    const screen = page.viewportSize();
    // Past each edge of the frame, the number's box stays inside the frame's.
    for (const [side, name, x, y] of [
      ["top", "above", f.x + f.width / 2, f.y - 80],
      ["left", "left of", f.x - 80, f.y + 100],
      ["bottom", "below and right of", f.x + f.width + 80, f.y + f.height + 80],
    ]) {
      await holding(side, 0, 0);
      await page.mouse.move(
        Math.max(2, Math.min(x, screen.width - 2)),
        Math.max(2, Math.min(y, screen.height - 2)),
        { steps: 4 }
      );
      await sleep(200);
      const l = await valueLabel().boundingBox();
      check(
        `outside: the number stays in the frame with the pointer ${name} it`,
        l.x >= f.x - 0.5 &&
          l.y >= f.y - 0.5 &&
          l.x + l.width <= f.x + f.width + 0.5 &&
          l.y + l.height <= f.y + f.height + 0.5,
        `label at ${(l.x - f.x).toFixed(1)},${(l.y - f.y).toFixed(1)}, ${l.width.toFixed(0)}x${l.height.toFixed(0)}, frame ${f.width.toFixed(0)}x${f.height.toFixed(0)}`
      );
      await page.keyboard.press("Escape");
      await page.mouse.up();
      await sleep(600);
    }
    check(
      "outside: an ended drag sends nothing",
      requests === 0,
      `${requests}`
    );
    const painted = await page.evaluate(() => String(getSelection()));
    check(
      "outside: the drags selected nothing on the page",
      painted === "",
      JSON.stringify(painted)
    );
    await holding("top", 0, 20);
    // Over the inspector, well outside the canvas pane.
    await page.mouse.move(f.x - 250, f.y + 300, { steps: 4 });
    await sleep(200);
    const shown = await shownValue();
    await writing(() => page.mouse.up());
    check(
      "outside: released outside the pane it writes the number shown",
      requests === 1 && shown === `${ops.at(-1).value}`,
      `shown ${shown}, wrote ${ops.at(-1)?.value}`
    );
  },

  async looks() {
    for (const scheme of ["light", "dark"]) {
      await page.emulateMedia({ colorScheme: scheme });
      await fresh(`looks ${scheme}`);
      await select("Section");
      await shot(`grips-${scheme}`);
      await holding("top", 60, 30);
      check(
        `looks: ${scheme}, four bands and the number while dragging`,
        (await page.locator('[data-slot="padding-band"]').count()) === 4 &&
          (await shownValue()) === "40px",
        `${await shownValue()}`
      );
      await shot(`drag-${scheme}`);
      await page.keyboard.press("Escape");
      await page.mouse.up();
      await sleep(500);
    }
    await page.emulateMedia({ colorScheme: "light" });
  },
};

await runCases(scenario, Object.entries(cases), {
  attempt: () => (e) => e instanceof FrameLost,
});
check(
  "no console errors",
  consoleErrors.length === 0,
  consoleErrors.slice(0, 3).join(" | ")
);
await scenario.drafts.judged();
check(
  "no failed editor requests",
  failures.length === 0,
  failures.slice(0, 3).join(" | ")
);
await scenario.finish({ failures });
