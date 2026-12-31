// The grips on the edges between a Row's columns: what a drag writes and shows, which Rows have them, and how they sit
// with the padding grips and the keyboard. And the Row's "Stack on phones" switch, which the two preview widths show.

import { runCases } from "../lib/cases.mjs";
import { check } from "../lib/checks.mjs";
import { canvasFrame, FrameLost, inCanvas } from "../lib/frame.mjs";
import { outlineTree } from "../lib/outline-tree.mjs";
import { openScenario } from "../lib/scenario.mjs";
import { createTemplate } from "../lib/templates.mjs";
import { undo } from "../lib/undo.mjs";
import { watchWrites } from "../lib/writes.mjs";

const scenario = await openScenario("columns", {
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
const grips = () => page.locator('[data-slot="column-grip"]');
const grip = (edge) =>
  page.locator(`[data-slot="column-grip"][data-edge="${edge}"]`);
const padGrips = () => page.locator('[data-slot="padding-grip"]');
const padGrip = (side) =>
  page.locator(`[data-slot="padding-grip"][data-side="${side}"]`);
const line = () => page.locator('[data-slot="column-line"]');
const label = () => page.locator('[data-slot="column-value"]');
const menu = () => page.getByRole("dialog", { name: "Insert block" });
const button = (name) => page.getByRole("button", { name, exact: true });
const marked = () => canvas.locator("[data-wraps-canvas-selected]").first();
const shows = async (locator, timeout = 8000) =>
  locator.waitFor({ state: "visible", timeout }).then(
    () => true,
    () => false
  );
/** Where the dashboard's focus is. */
const at = () =>
  page.evaluate(() => {
    const a = document.activeElement;
    if (!a || a === document.body) return "body";
    if (a.tagName === "IFRAME") return "frame";
    return `${a.tagName} ${a.getAttribute("aria-label") ?? a.textContent.trim().slice(0, 30)}`;
  });

/** The Rows of the fixture, in order: how many Columns each has. */
const ROWS = {
  two: 2,
  thirds: 3,
  quarters: 4,
  precise: 3,
  bare: 2,
  pixels: 2,
  five: 5,
  padded: 2,
  held: 2,
  hidden: 3,
};
const NAMES = Object.keys(ROWS);
/** The place of a Row's `i`th Column among all the Columns. */
const columnAt = (name, i) =>
  NAMES.slice(0, NAMES.indexOf(name)).reduce((n, r) => n + ROWS[r], 0) + i;

/** The grips are up and have sat past the moment they take no pointer. */
async function up(locator = grips()) {
  const there = await shows(locator.first(), 20_000);
  await sleep(600);
  return there;
}

async function fresh(name, fixtureName = "columns-tailwind", block = "intro") {
  const id = await createTemplate(scenario, {
    fixtureName,
    name: `Columns ${name} ${ENGINE} ${Date.now().toString(36)}`,
    subject: "Columns",
  });
  await page.goto(`${BASE}/${SLUG}/emails/templates/${id}`, {
    timeout: 180_000,
  });
  await page
    .getByRole("tree", { name: "Outline" })
    .getByRole("treeitem", { name: "Html", exact: true })
    .waitFor({ timeout: 120_000 });
  await inCanvas(() =>
    canvas.getByText(block, { exact: true }).waitFor({ timeout: 60_000 })
  );
  await sleep(2000);
  ops.length = 0;
  requests = 0;
}

/** Selects a Row from the outline, and waits for its grips. */
async function selectRow(name, shown = grips()) {
  await item("Row").nth(NAMES.indexOf(name)).click();
  await up(shown);
}
async function selectColumn(name, i) {
  await item("Column").nth(columnAt(name, i)).click();
  await up();
}

/** The cells of the selected block's row, in the page: `{ x, y, width, height }` each. */
async function cells() {
  const inFrame = await inCanvas(() =>
    marked().evaluate((el) => {
      const tr =
        el.tagName === "TD" ? el.closest("tr") : el.querySelector("tr");
      return [...tr.children].map((td) => {
        const r = td.getBoundingClientRect();
        return { x: r.x, y: r.y, width: r.width, height: r.height };
      });
    })
  );
  const f = await frameEl().boundingBox();
  return inFrame.map((c) => ({ ...c, x: c.x + f.x, y: c.y + f.y }));
}
const sum = (list) => list.reduce((n, c) => n + c.width, 0);
/** Each cell's share of the row, in percent. */
const shares = (list) => list.map((c) => (100 * c.width) / sum(list));
const rightOf = (cell) => cell.x + cell.width;
const near = (a, b, by) =>
  a.length === b.length && a.every((v, i) => Math.abs(v - b[i]) <= by);
const fixed = (list) => list.map((n) => n.toFixed(1)).join();

/**
 * Presses the edge's grip `down` of the way down it and travels `dx`, leaving the button down. Near the top by default:
 * a padding grip in the middle of a side wins where it lies. Returns where the pointer is.
 */
async function holding(edge, dx, { down = 0.2 } = {}) {
  await grip(edge).scrollIntoViewIfNeeded();
  await sleep(100);
  const box = await grip(edge).boundingBox();
  const x = box.x + box.width / 2;
  const y = box.y + Math.max(6, box.height * down);
  // Inside the window: a driver can't move the pointer past it.
  const to = Math.max(2, Math.min(x + dx, page.viewportSize().width - 2));
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(to, y, { steps: 4 });
  await sleep(200);
  return { x: to, y };
}

const shownValue = async () =>
  (await label().count())
    ? (await label().textContent()).replace(/\s+/g, " ").trim()
    : null;

/** A whole drag. Returns what it showed just before the release. */
async function drag(edge, dx, how) {
  await holding(edge, dx, how);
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

/** What the last write's numbers on the two sides of `edge` read as. */
const asLabel = (edge) =>
  `${ops.at(-1)?.widths?.[edge]}% / ${ops.at(-1)?.widths?.[edge + 1]}%`;

/**
 * Drags `edge` of the selected block's row by `by` percent of it, and checks the one write, the number shown and the
 * render. Returns the widths written and the cells before and after.
 */
async function moveEdge(name, edge, by, how) {
  const before = await cells();
  const dx = (by * sum(before)) / 100;
  const sent = requests;
  const shown = await writing(() => drag(edge, dx, how));
  const op = ops.at(-1);
  check(
    `${name}: one setColumns, and the number shown is the number written`,
    requests === sent + 1 &&
      op?.op === "setColumns" &&
      op.widths.reduce((a, b) => a + b, 0) === 100 &&
      shown === asLabel(edge),
    `shown ${shown}, ${requests - sent} request(s), ${op?.op} ${op?.widths}`
  );
  const after = await cells();
  const drop = rightOf(before[edge]) + dx;
  const others = before
    .slice(0, -1)
    .flatMap((c, i) =>
      i === edge ? [] : [Math.abs(rightOf(after[i]) - rightOf(c))]
    );
  check(
    `${name}: the edge lands where it was dropped, and the others stay`,
    Math.abs(rightOf(after[edge]) - drop) <= 4 &&
      others.every((d) => d <= 4) &&
      near(shares(after), op?.widths ?? [], 1),
    `off ${(rightOf(after[edge]) - drop).toFixed(1)}, others ${fixed(others)}, shares ${fixed(shares(after))}`
  );
  return { widths: op?.widths ?? [], before, after };
}

/** One Undo, and the row's cells are as `before` had them. Undo drops the selection, so `reselect` makes it again. */
async function undone(name, before, reselect) {
  let now;
  await writing(async () => {
    await undo(scenario, {
      read: async () => {
        now = await cells();
      },
    });
  });
  await reselect();
  const back = await cells();
  check(
    `${name}: one Undo takes both widths back`,
    near(shares(back), shares(before), 0.5) &&
      !near(shares(now), shares(before), 0.5),
    `${fixed(shares(now))} -> ${fixed(shares(back))}, was ${fixed(shares(before))}`
  );
}

const widthField = (i) => page.getByLabel(`Column ${i} width`);
const stackSwitch = () => page.getByRole("switch", { name: "Stack on phones" });
/** Each cell under the one before it, and as wide. */
const stacked = (list) =>
  list.every(
    (c, i) =>
      i === 0 ||
      (c.y >= list[i - 1].y + list[i - 1].height - 1 &&
        Math.abs(c.x - list[0].x) <= 1 &&
        Math.abs(c.width - list[0].width) <= 1)
  );
const sideBySide = (list) =>
  list.every(
    (c, i) =>
      i === 0 ||
      (c.x >= rightOf(list[i - 1]) - 1 && Math.abs(c.y - list[0].y) <= 1)
  );
const boxes = (list) =>
  list
    .map(
      (c) =>
        `${c.width.toFixed(0)}x${c.height.toFixed(0)}@${c.x.toFixed(0)},${c.y.toFixed(0)}`
    )
    .join(" ");
const inside = (box, frame) =>
  box.x >= frame.x - 0.5 &&
  box.y >= frame.y - 0.5 &&
  box.x + box.width <= frame.x + frame.width + 0.5 &&
  box.y + box.height <= frame.y + frame.height + 0.5;

const cases = {
  async stack() {
    await fresh("stack", "columns-stack");
    const rows = item("Row");
    /** Shows the preview at `width`, with the `nth` Row selected. */
    const at = async (width, nth) => {
      await button(width).click();
      await sleep(1500);
      await rows.nth(nth).click();
      await up(padGrips());
    };
    await rows.nth(0).click();
    check(
      "stack: an existing Row starts off",
      (await shows(stackSwitch())) &&
        !(await stackSwitch().isChecked()) &&
        (await stackSwitch().isEnabled()),
      `checked ${await stackSwitch().isChecked()}`
    );

    await item("Text below").click();
    await writing(async () => {
      await button("Insert below").click();
      await page.getByRole("menuitem", { name: "2 columns" }).click();
    });
    await rows.nth(1).waitFor();
    await rows.nth(1).click();
    check(
      "stack: a new two-column insert is on",
      ops.at(-1)?.node?.palette === "Columns" &&
        (await stackSwitch().isChecked()),
      `${ops.at(-1)?.op}, checked ${await stackSwitch().isChecked()}`
    );

    await at("Mobile", 1);
    const phone = await cells();
    check(
      "stack: the new Row is stacked at 375px, with no grip",
      phone.length === 2 && stacked(phone) && (await grips().count()) === 0,
      `${boxes(phone)}, ${await grips().count()} grip(s)`
    );
    await shot("stack-375");

    await at("Desktop", 1);
    await up();
    const desktop = await cells();
    check(
      "stack: and side by side at 600px",
      desktop.length === 2 && sideBySide(desktop),
      boxes(desktop)
    );
    await shot("stack-600");
    await moveEdge("stack", 0, 10);

    await at("Mobile", 1);
    const sent = requests;
    const before = ops.length;
    await writing(() => stackSwitch().click());
    const off = await cells();
    const written = ops.slice(before);
    check(
      "stack: switched off in one edit, side by side at 375px",
      requests === sent + 1 &&
        written.length === 2 &&
        written.every((o) => o.op === "setProp" && o.value === null) &&
        !(await stackSwitch().isChecked()) &&
        sideBySide(off),
      `${requests - sent} request(s), ${written.map((o) => `${o.op} ${o.value}`)}, ${boxes(off)}`
    );
    await writing(() => undo(scenario));
    await rows.nth(1).click();
    await up(padGrips());
    const back = await cells();
    check(
      "stack: one Undo brings the stacking back",
      stacked(back) && (await stackSwitch().isChecked()),
      boxes(back)
    );
    await button("Desktop").click();
  },

  async unstackable() {
    await fresh("unstackable", "outline-tailwind", "alpha");
    await item("Row").click();
    const reason =
      "Move <Head /> inside <Tailwind> in the Code view to use this.";
    check(
      "unstackable: with <Head /> outside <Tailwind> the switch is off, disabled and says why",
      (await shows(stackSwitch())) &&
        !(await stackSwitch().isChecked()) &&
        (await stackSwitch().isDisabled()) &&
        (await page.getByText(reason, { exact: true }).isVisible()),
      `checked ${await stackSwitch().isChecked()}, disabled ${await stackSwitch().isDisabled()}`
    );
    await shot("unstackable");
  },

  async row() {
    await fresh("row");
    await selectRow("two");
    const c = await cells();
    const g = await grip(0).boundingBox();
    check(
      "row: one grip, on the line between the cells and as tall as they are",
      (await grips().count()) === 1 &&
        Math.abs(g.x + g.width / 2 - rightOf(c[0])) <= 1.5 &&
        Math.abs(g.y - c[0].y) <= 1.5 &&
        Math.abs(g.height - c[0].height) <= 1.5 &&
        g.width === 8,
      `${await grips().count()} grip(s), ${(g.x + g.width / 2 - rightOf(c[0])).toFixed(1)} off, ${g.height.toFixed(1)} of ${c[0].height.toFixed(1)}`
    );
    await grip(0).hover({ position: { x: 4, y: 8 } });
    await sleep(200);
    const hovered = await line().count();
    await page.mouse.move(2, 2);
    await sleep(200);
    check(
      "row: a line shows while the grip is hovered, and goes",
      hovered === 1 && (await line().count()) === 0,
      `${hovered} then ${await line().count()}`
    );
    const at0 = await holding(0, 60);
    const l = await line().boundingBox();
    check(
      "row: the line follows the pointer while dragging",
      Math.abs(l.x + l.width / 2 - (rightOf(c[0]) + 60)) <= 1.5 &&
        (await label().count()) === 1,
      `line ${(l.x + l.width / 2).toFixed(1)}, pointer ${at0.x.toFixed(1)}, edge was ${rightOf(c[0]).toFixed(1)}`
    );
    await page.keyboard.press("Escape");
    await page.mouse.up();
    await up();
    const { widths, before } = await moveEdge("row", 0, 12);
    check(
      "row: the Row stays selected and its width fields read the new widths",
      (await selected()) === "Row" &&
        (await widthField(1).inputValue()) === `${widths[0]}%` &&
        (await widthField(2).inputValue()) === `${widths[1]}%`,
      `${await selected()}, ${await widthField(1).inputValue()} ${await widthField(2).inputValue()}`
    );
    await undone("row", before, () => selectRow("two"));
  },

  async column() {
    await fresh("column");
    await selectColumn("two", 1);
    const { before } = await moveEdge("column", 0, -12);
    check(
      "column: the Column stays selected",
      (await selected()) === "Column",
      await selected()
    );
    await undone("column", before, () => selectColumn("two", 1));
  },

  async thirds() {
    await fresh("thirds");
    await selectRow("thirds");
    check(
      "thirds: two grips",
      (await grips().count()) === 2,
      `${await grips().count()}`
    );
    const first = await moveEdge("thirds: the first edge", 0, 10);
    check(
      "thirds: the column that wasn't dragged keeps 33",
      first.widths[2] === 33,
      `${first.widths}`
    );
    await up();
    const second = await moveEdge("thirds: the second edge", 1, 10);
    check(
      "thirds: then the first column keeps its number",
      second.widths[0] === first.widths[0],
      `${second.widths} after ${first.widths}`
    );
  },

  async quarters() {
    await fresh("quarters");
    await selectRow("quarters");
    check(
      "quarters: three grips",
      (await grips().count()) === 3,
      `${await grips().count()}`
    );
    const { widths } = await moveEdge("quarters", 1, 10);
    check(
      "quarters: the two columns that weren't dragged keep 25",
      widths[0] === 25 && widths[3] === 25,
      `${widths}`
    );
  },

  async precise() {
    await fresh("precise");
    await selectRow("precise");
    const { widths } = await moveEdge("precise", 1, 10);
    check(
      "precise: 33.33% three times, the column that wasn't dragged gets 33",
      widths[0] === 33,
      `${widths}`
    );
  },

  async bare() {
    await fresh("bare");
    await selectRow("bare");
    const c = await cells();
    const g = await grip(0).boundingBox();
    check(
      "bare: a padded Row without widths has its grip on the cells' line",
      Math.abs(g.x + g.width / 2 - rightOf(c[0])) <= 1.5 &&
        Math.abs(g.height - c[0].height) <= 1.5,
      `${(g.x + g.width / 2 - rightOf(c[0])).toFixed(1)} off`
    );
    const { before } = await moveEdge("bare", 0, -12);
    await undone("bare", before, () => selectRow("bare"));
  },

  async without() {
    await fresh("without");
    for (const [name, what] of [
      ["pixels", "a row of pixel widths"],
      ["five", "a row of five columns"],
    ]) {
      // The padding grips say the frame has answered for this Row.
      await selectRow(name, padGrips());
      check(
        `without: ${what} has no column grip`,
        (await padGrips().count()) > 0 && (await grips().count()) === 0,
        `${await grips().count()} column, ${await padGrips().count()} padding`
      );
    }
    check("without: no edit", requests === 0, `${requests}`);
  },

  async hidden() {
    await fresh("hidden");
    for (const width of ["Desktop", "Mobile"]) {
      await button(width).click();
      await sleep(1500);
      await selectRow("hidden", padGrips());
      const c = await cells();
      check(
        `hidden: a row whose first column is hidden has no column grip, ${width.toLowerCase()} preview`,
        c[0].height === 0 &&
          (await padGrips().count()) > 0 &&
          (await grips().count()) === 0,
        `first cell ${c[0].width.toFixed(0)}x${c[0].height.toFixed(0)}, ${await grips().count()} column, ${await padGrips().count()} padding`
      );
    }
    // Where a grip for that hidden cell would run: down the frame's left side, past every block above.
    const b = await inCanvas(() =>
      canvas.getByText("intro", { exact: true }).boundingBox()
    );
    await page.mouse.click(b.x + 2, b.y + b.height / 2);
    await sleep(800);
    check(
      "hidden: a click near the left side of a block above that row still selects it",
      (await selected()) === "Text intro" && requests === 0,
      `${await selected()}, ${requests} request(s)`
    );
  },

  async beside() {
    // A grip reaches 4px into the column after its edge: the text past that is still the email's.
    await fresh("beside");
    /** Selects the Row, and returns a place 6px inside its second Column, on the text. */
    const textAt = async () => {
      await selectRow("two");
      const c = await cells();
      const t = await inCanvas(() =>
        canvas.getByText("two b", { exact: true }).boundingBox()
      );
      return { x: c[1].x + 6, y: t.y + t.height / 2 };
    };
    const once = await textAt();
    const up1 = await grips().count();
    await page.mouse.click(once.x, once.y);
    await sleep(800);
    check(
      "beside: with the Row selected, a click 6px inside a Column's left edge selects its text",
      up1 === 1 && (await selected()) === "Text two b",
      `${up1} grip(s), then ${await selected()}`
    );
    // The installed Firefox's driver fires no `dblclick`: `real-columns` double-clicks there.
    if (ENGINE === "firefox-installed") return;
    const twice = await textAt();
    await page.mouse.dblclick(twice.x, twice.y);
    check(
      "beside: and a double-click there opens it",
      await shows(canvas.locator('[contenteditable="true"]').first(), 15_000),
      `${await selected()}`
    );
    await sleep(500);
    await page.keyboard.press("Escape");
    await sleep(800);
    check("beside: no edit", requests === 0, `${requests}`);
  },

  async limit() {
    await fresh("limit");
    await selectRow("two");
    const shown = await writing(() => drag(0, -900));
    const after = await cells();
    check(
      "limit: a drag past the end stops at 5%",
      shown === "5% / 95%" &&
        `${ops.at(-1)?.widths}` === "5,95" &&
        near(shares(after), [5, 95], 1),
      `shown ${shown}, wrote ${ops.at(-1)?.widths}, ${fixed(shares(after))}`
    );
    await up();
    const other = await writing(() => drag(0, 900));
    check(
      "limit: and at 5% from the other",
      other === "95% / 5%" &&
        `${ops.at(-1)?.widths}` === "95,5" &&
        requests === 2,
      `shown ${other}, wrote ${ops.at(-1)?.widths}`
    );
  },

  async widths() {
    await fresh("widths");
    await button("Mobile").click();
    await sleep(1500);
    await selectRow("thirds");
    const { widths } = await moveEdge("widths: in the mobile preview", 0, 10);
    await button("Desktop").click();
    await sleep(1500);
    await up();
    const desktop = shares(await cells());
    check(
      "widths: the desktop email has them too",
      near(desktop, widths, 1),
      fixed(desktop)
    );
    await moveEdge("widths: in the desktop preview", 1, -10);
    await up();
    const sent = requests;
    await holding(0, 40);
    const held = await shownValue();
    // The keyboard is free while the pointer is held.
    await button("Mobile").press("Enter");
    await sleep(1000);
    const gone = (await label().count()) === 0;
    await page.mouse.up();
    await sleep(1500);
    check(
      "widths: a change of preview width ends a drag, and the release sends nothing",
      held !== null && gone && requests === sent,
      `shown ${held}, label gone ${gone}, ${requests - sent} request(s)`
    );
  },

  async padding() {
    await fresh("padding");
    await selectColumn("padded", 0);
    await up(padGrips());
    const right = await padGrip("right").boundingBox();
    const g = await grip(0).boundingBox();
    // The two lie over each other in the middle of the Column's right edge.
    await writing(async () => {
      await page.mouse.move(
        right.x + right.width / 2,
        right.y + right.height / 2
      );
      await page.mouse.down();
      await page.mouse.move(
        right.x + right.width / 2 - 14,
        right.y + right.height / 2,
        { steps: 4 }
      );
      await page.mouse.up();
    });
    check(
      "padding: a drag of a selected Column's right grip sets padding",
      right.y > g.y &&
        right.y + right.height < g.y + g.height &&
        requests === 1 &&
        ops.at(-1)?.key === "paddingRight" &&
        ops.at(-1)?.value === "22px",
      `${requests} request(s), ${ops.at(-1)?.op} ${ops.at(-1)?.key} ${ops.at(-1)?.value}`
    );
    for (const [where, down] of [
      ["above", 0.15],
      ["below", 0.85],
    ]) {
      await up();
      const sent = requests;
      await writing(() => drag(0, 40, { down }));
      check(
        `padding: a drag ${where} that grip sets widths`,
        requests === sent + 1 && ops.at(-1)?.op === "setColumns",
        `${requests - sent} request(s), ${ops.at(-1)?.op}`
      );
    }
  },

  async top() {
    await fresh("top");
    await selectRow("two");
    await up(padGrips());
    const top = await padGrip("top").boundingBox();
    const g = await grip(0).boundingBox();
    const x = top.x + top.width / 2;
    const y = top.y + top.height / 2;
    // In the column grip's box as well: the padding grip is over it.
    const shared = x >= g.x && x <= g.x + g.width && y + 2 >= g.y;
    await writing(async () => {
      await page.mouse.move(x, y + 2);
      await page.mouse.down();
      await page.mouse.move(x, y + 16, { steps: 4 });
      await page.mouse.up();
    });
    check(
      "top: on a selected 50/50 Row a drag of the top padding grip still sets padding",
      shared && requests === 1 && ops.at(-1)?.key === "paddingTop",
      `shared ${shared}, ${requests} request(s), ${ops.at(-1)?.op} ${ops.at(-1)?.key}`
    );
  },

  async escape() {
    await fresh("escape");
    // A click in a Column's own padding, so that it is selected with focus in the frame.
    const pick = async () => {
      await inCanvas(() =>
        canvas
          .getByText("pad a", { exact: true })
          .locator("xpath=ancestor::td[1]")
          .click({ position: { x: 3, y: 3 } })
      );
      await up();
    };
    await pick();
    check(
      "escape: a click in the canvas selects the Column, with focus in the frame",
      (await selected()) === "Column" && (await at()) === "frame",
      `${await selected()}, ${await at()}`
    );
    await holding(0, 60);
    const shown = await shownValue();
    // The window's blur ends a drag, and taking focus from the frame at the press must not count as one.
    await sleep(1000);
    check(
      "escape: a drag begun with focus in the frame is still on a second later",
      shown !== null && (await shownValue()) === shown,
      `${shown}, then ${await shownValue()}`
    );
    await page.keyboard.press("Escape");
    await sleep(300);
    const gone = (await label().count()) === 0;
    await page.mouse.up();
    await sleep(1500);
    check(
      "escape: it ends the drag, and the release sends nothing",
      gone && requests === 0,
      `label gone ${gone}, ${requests} request(s)`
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
    await pick();
    const old = await frameEl().getAttribute("srcdoc");
    await writing(() => drag(0, 60));
    await sleep(1500);
    check(
      "escape: after a drag begun with focus in the frame, focus is back there",
      (await at()) === "frame" && requests === 1,
      `${await at()}, ${requests} request(s)`
    );
    await page.keyboard.press("/");
    check(
      "escape: / then opens the insert menu in the new document",
      (await shows(menu())) && (await frameEl().getAttribute("srcdoc")) !== old,
      await at()
    );
    await page.keyboard.press("Escape");
    await sleep(500);
  },

  async second() {
    await fresh("second");
    await selectRow("two");
    const one = await moveEdge("second: the first drag", 0, 10);
    await up();
    const two = await moveEdge("second: a drag straight after", 0, 10);
    check(
      "second: it starts from the new widths",
      Math.abs(two.widths[0] - one.widths[0] - 10) <= 1 && requests === 2,
      `${one.widths} then ${two.widths}`
    );
  },

  async held() {
    await fresh("held");
    await selectRow("held");
    const before = await cells();
    const dx = -0.25 * sum(before);
    const shown = await writing(() => drag(0, dx));
    await sleep(1500);
    const after = await cells();
    const sprung = rightOf(after[0]) - (rightOf(before[0]) + dx);
    check(
      "held: the write is made though the content holds the column open",
      requests === 1 && ops.at(-1)?.op === "setColumns" && shown === asLabel(0),
      `shown ${shown}, ${requests} request(s), ${ops.at(-1)?.widths}`
    );
    // The editor's own alerts: Next's route announcer is one too.
    const alerts = await page
      .locator('[role="alert"]:not(#__next-route-announcer__)')
      .allTextContents();
    check(
      "held: the edge springs back to the content, with no error",
      sprung > 4 && alerts.join("").trim() === "",
      `${sprung.toFixed(0)}px back, alerts ${JSON.stringify(alerts)}`
    );
  },

  async label() {
    await fresh("label");
    await selectRow("two");
    const f = await frameEl().boundingBox();
    const screen = page.viewportSize();
    // Past each edge of the frame, the label's box stays inside the frame's.
    for (const [name, x, y] of [
      ["above", f.x + f.width / 2, f.y - 80],
      ["left of", f.x - 80, f.y + 100],
      ["below and right of", f.x + f.width + 80, f.y + f.height + 80],
    ]) {
      await holding(0, 0);
      await page.mouse.move(
        Math.max(2, Math.min(x, screen.width - 2)),
        Math.max(2, Math.min(y, screen.height - 2)),
        { steps: 4 }
      );
      await sleep(200);
      const l = await label().boundingBox();
      check(
        `label: it stays in the frame with the pointer ${name} it`,
        inside(l, f),
        `label at ${(l.x - f.x).toFixed(1)},${(l.y - f.y).toFixed(1)}, ${l.width.toFixed(0)}x${l.height.toFixed(0)}, frame ${f.width.toFixed(0)}x${f.height.toFixed(0)}`
      );
      await page.keyboard.press("Escape");
      await page.mouse.up();
      await sleep(600);
    }
    check("label: an ended drag sends nothing", requests === 0, `${requests}`);
    const painted = await page.evaluate(() => String(getSelection()));
    check(
      "label: the drags selected nothing on the page",
      painted === "",
      JSON.stringify(painted)
    );
  },

  async looks() {
    for (const scheme of ["light", "dark"]) {
      await page.emulateMedia({ colorScheme: scheme });
      await fresh(`looks ${scheme}`);
      await selectRow("thirds");
      await grip(0).hover({ position: { x: 4, y: 8 } });
      await sleep(200);
      await shot(`hover-${scheme}`);
      await holding(0, 60);
      check(
        `looks: ${scheme}, the line and both widths while dragging`,
        (await line().count()) === 1 &&
          /^\d+% \/ \d+%$/.test(await shownValue()),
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
