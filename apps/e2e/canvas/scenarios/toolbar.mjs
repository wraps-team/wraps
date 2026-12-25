// The toolbar over the selected block: where it sits, what each button does, what it leaves clickable, when it is
// away and where focus goes.

import { runCases } from "../lib/cases.mjs";
import { check, note } from "../lib/checks.mjs";
import {
  canvasFrame,
  FrameLost,
  gate,
  inCanvas,
  REFUSAL,
} from "../lib/frame.mjs";
import {
  blocksOf,
  moved,
  outlineTree,
  START,
  same,
} from "../lib/outline-tree.mjs";
import { openScenario } from "../lib/scenario.mjs";
import { createTemplate } from "../lib/templates.mjs";
import { undo } from "../lib/undo.mjs";
import { watchWrites } from "../lib/writes.mjs";

const scenario = await openScenario("toolbar", {
  viewport: { width: 1440, height: 900 },
});
const {
  base: BASE,
  slug: SLUG,
  engine: ENGINE,
  ctx,
  page,
  sleep,
  shot,
} = scenario;

const IMAGE =
  '<svg xmlns="http://www.w3.org/2000/svg" width="100" height="60"><rect width="100" height="60" fill="gray"/></svg>';
await ctx.route("https://img.e2e.test/**", (route) =>
  route.fulfill({ status: 200, contentType: "image/svg+xml", body: IMAGE })
);

const ops = [];
let requests = 0;
let undos = 0;
const failures = [];
const consoleErrors = [];
const writes = watchWrites(page, {
  onWrite(r) {
    if (r.url().includes("/editor/ops")) {
      requests++;
      ops.push(...scenario.postDataJSON(r).ops);
    } else undos++;
  },
  onGivenUp(r, reason) {
    failures.push(
      `given up ${new URL(r.url()).pathname.split("/editor")[1]} ${reason}`
    );
  },
});
const { settled } = writes;
page.on("response", async (r) => {
  const url = r.url();
  // A render of a draft that was just kept answers 404 and is sent again; one op is refused on purpose.
  if (
    url.includes("/editor/") &&
    r.status() >= 400 &&
    !(url.includes("/editor/render") && r.status() === 404) &&
    !(url.includes("/editor/ops") && scenario.section === "textEdit")
  ) {
    const said = `${r.status()} ${new URL(url).pathname.split("/editor")[1]} ${(await r.text().catch(() => "")).slice(0, 200)}`;
    scenario.drafts.failUnlessLateKeep(r, () => {
      failures.push(said);
    });
  }
});
page.on("console", (m) => {
  if (
    m.type() === "error" &&
    !m.text().startsWith("[PostHog.js]") &&
    !/status of (404|422)|ERR_FAILED|Cross-Origin Request Blocked|access control checks/.test(
      m.text()
    )
  )
    consoleErrors.push(m.text().slice(0, 200));
});

const canvas = canvasFrame(page);
const { item, rows, selected } = outlineTree(page);
const frameEl = () => page.locator('iframe[title="Template canvas"]');
const pane = () => page.locator('[data-slot="canvas-pane"]');
const bar = () => page.getByRole("toolbar", { name: "Block actions" });
const barButton = (name) => bar().getByRole("button", { name, exact: true });
const canvasButton = (name) => page.getByRole("button", { name, exact: true });
const editable = () => canvas.locator('[contenteditable="true"]').first();
const block = (text) => canvas.getByText(text, { exact: true }).first();
const selectedBox = () =>
  inCanvas(() =>
    canvas.locator("[data-wraps-canvas-selected]").first().boundingBox()
  );
const shows = async (locator, timeout = 8000) =>
  locator.waitFor({ state: "visible", timeout }).then(
    () => true,
    () => false
  );
/** The toolbar is up and has sat past the moment it ignores the pointer. */
async function up() {
  const there = await shows(bar(), 20_000);
  await sleep(600);
  return there;
}
/** Where the dashboard's focus is. */
const at = () =>
  page.evaluate(() => {
    const a = document.activeElement;
    if (!a || a === document.body) return "body";
    if (a.tagName === "IFRAME") return "frame";
    const label =
      a.getAttribute("aria-label") ?? a.textContent.trim().slice(0, 30);
    if (a.closest('[role="toolbar"]')) return `toolbar ${label}`;
    if (a.closest('[role="tree"]')) return `row ${a.textContent}`;
    return `${a.tagName} ${label}`;
  });
/** Which outline row, counting from the top, is the selected one. */
const selectedRow = () =>
  page
    .getByRole("tree", { name: "Outline" })
    .getByRole("treeitem")
    .evaluateAll((els) =>
      els.findIndex((e) => e.getAttribute("aria-selected") === "true")
    );

async function fresh(label, file = "outline-tailwind", first = "alpha") {
  const id = await createTemplate(scenario, {
    fixtureName: file,
    name: `Toolbar ${label} ${ENGINE} ${Date.now().toString(36)}`,
    subject: "Outline",
  });
  await page.goto(`${BASE}/${SLUG}/emails/templates/${id}`, {
    timeout: 180_000,
  });
  await page
    .getByRole("tree", { name: "Outline" })
    .getByRole("treeitem", { name: "Html", exact: true })
    .waitFor({ timeout: 120_000 });
  await inCanvas(() =>
    canvas.getByText(first).first().waitFor({ timeout: 60_000 })
  );
  await sleep(2000);
  ops.length = 0;
  requests = 0;
  undos = 0;
}

/** Selects from the outline, and waits for the toolbar. */
async function select(name, nth = 0) {
  await item(name).nth(nth).click();
  await up();
}

/**
 * Sends a key, or presses a button, that writes; then waits for the write and its render. Not `settled`, which waits
 * 2 s more: the draft is kept 5 s after an edit, and Undo goes off with it.
 */
async function writing(act) {
  const before = writes.sent;
  await act();
  const t0 = Date.now();
  while (
    (writes.sent <= before || writes.renderedAfter < writes.sent) &&
    Date.now() - t0 < 60_000
  )
    await sleep(100);
  await sleep(500);
}

/** Waits for focus to be back on the toolbar button, and no longer. */
async function focusedOn(name) {
  const t0 = Date.now();
  while ((await at()) !== `toolbar ${name}` && Date.now() - t0 < 30_000)
    await sleep(50);
}

/**
 * Presses Cmd+Z once focus is back on `name` and Undo is on, with no pause: the draft is kept 5 s after an edit, and
 * there is nothing to undo from then on.
 */
async function undoByKey(name) {
  await focusedOn(name);
  await undo(scenario, {
    press: () => writing(() => page.keyboard.press("Control+z")),
  });
}

/** The toolbar is above the selected block, left edges aligned unless that would run past the frame. */
async function placed(name) {
  if (!(await up())) return check(name, false, "no toolbar");
  const t = await bar().boundingBox();
  const b = await selectedBox();
  const f = await frameEl().boundingBox();
  const p = await pane().boundingBox();
  const gap = b.y - (t.y + t.height);
  const left = t.x - b.x;
  const expected = Math.min(0, f.x + f.width - (b.x + t.width));
  check(
    name,
    gap >= 4 && gap <= 8 && Math.abs(left - expected) <= 2 && t.y >= p.y,
    `gap ${gap.toFixed(1)}px, left ${left.toFixed(1)}px (expected ${expected.toFixed(1)}), ${(t.y - p.y).toFixed(0)}px below the pane's top, ${t.width.toFixed(0)}x${t.height.toFixed(0)}`
  );
}

/** Scrolls the canvas pane so the selected block sits in its middle. */
async function centre() {
  const b = await selectedBox();
  const p = await pane().boundingBox();
  await pane().evaluate(
    (el, by) => {
      el.scrollTop += by;
    },
    b.y - (p.y + p.height / 2)
  );
  await sleep(400);
}

/** One action: one request, what it did, and one Undo that takes it back. */
async function once(name, row, action, { done, undone }) {
  await select(row);
  const [r, u] = [requests, undos];
  await writing(() => barButton(action).click());
  check(
    `${name}: one request`,
    requests === r + 1 && undos === u,
    `${requests - r} request(s), ${ops.slice(-1).map((o) => `${o.op} ${o.key ?? ""} ${o.value ?? o.index ?? ""}`)}`
  );
  await undo(scenario, {
    read: done,
    press: () => writing(() => canvasButton("Undo").click({ timeout: 5000 })),
  });
  await undone();
  check(
    `${name}: one Undo, one request`,
    undos === u + 1 && requests === r + 1,
    `${undos - u} undo(s)`
  );
}

const textAlign = (text) =>
  inCanvas(() => block(text).evaluate((e) => getComputedStyle(e).textAlign));

const cases = {
  async position() {
    await page.setViewportSize({ width: 1440, height: 700 });
    await fresh("tall", "slash-tall", "line 01");
    check(
      "position: no toolbar before a selection",
      (await bar().count()) === 0
    );
    await item("Text line 01").click();
    await placed("position: above a block at the top of a tall email");
    await item("Text line 20").click();
    await up();
    await centre();
    await placed("position: above a block in the middle");
    const before = [await bar().boundingBox(), await selectedBox()];
    await pane().evaluate((el) => {
      el.scrollTop += 90;
    });
    await sleep(600);
    const after = [await bar().boundingBox(), await selectedBox()];
    check(
      "position: the toolbar follows the pane's scroll",
      Math.abs(after[0].y - before[0].y - (after[1].y - before[1].y)) <= 2 &&
        Math.abs(after[1].y - before[1].y) > 50,
      `toolbar ${(after[0].y - before[0].y).toFixed(0)}px, block ${(after[1].y - before[1].y).toFixed(0)}px`
    );
    await canvasButton("Mobile").click();
    await sleep(1500);
    await centre();
    await placed("position: above the block at the mobile width");
    const narrow = [await frameEl().boundingBox(), await selectedBox()];
    await canvasButton("Desktop").click();
    await sleep(1500);
    await centre();
    await placed("position: above the block at the desktop width again");
    const wide = [await frameEl().boundingBox(), await selectedBox()];
    check(
      "position: the width switch moved the block",
      wide[0].width > narrow[0].width + 100 &&
        Math.abs(wide[1].x - narrow[1].x) > 50,
      `frame ${narrow[0].width.toFixed(0)} -> ${wide[0].width.toFixed(0)}, block left ${narrow[1].x.toFixed(0)} -> ${wide[1].x.toFixed(0)}`
    );
    await item("Text line 40").click();
    await up();
    await pane().evaluate((el) => {
      el.scrollTop = el.scrollHeight;
    });
    await sleep(600);
    await placed("position: above a block at the end of the email");
    check("position: no edit", requests === 0, `${requests}`);
    await page.setViewportSize({ width: 1440, height: 900 });
  },

  async rightEdge() {
    // The last of five narrow columns: less room to its right than the toolbar is wide.
    await fresh("right", "toolbar-columns", "heading");
    await select("Text five");
    await placed(
      "position: a block at the right keeps the toolbar in the frame"
    );
    const t = await bar().boundingBox();
    const b = await selectedBox();
    const f = await frameEl().boundingBox();
    check(
      "position: the toolbar ends inside the frame",
      b.x + t.width > f.x + f.width &&
        t.x + t.width <= f.x + f.width + 1 &&
        b.x - t.x > 10,
      `toolbar right ${(t.x + t.width).toFixed(0)}, frame right ${(f.x + f.width).toFixed(0)}, block left ${b.x.toFixed(0)}`
    );
  },

  async actions() {
    await fresh("actions");
    const start = await textAlign("alpha");
    for (const side of ["left", "center", "right"]) {
      await once(`align ${side}`, "Text alpha", `Align ${side}`, {
        done: async () => {
          const op = ops.at(-1);
          check(
            `align ${side}: the block is aligned, its button pressed`,
            op.op === "setStyle" &&
              op.value === side &&
              (await textAlign("alpha")) === side &&
              (await shows(bar(), 20_000)) &&
              (await barButton(`Align ${side}`).getAttribute(
                "aria-pressed"
              )) === "true",
            `${await textAlign("alpha")}`
          );
        },
        undone: async () =>
          check(
            `align ${side}: Undo puts the alignment back`,
            (await textAlign("alpha")) === start,
            `${await textAlign("alpha")}`
          ),
      });
    }
    const restored = (name) => async () =>
      check(
        `${name}: Undo puts the blocks back`,
        same(await rows(), START),
        blocksOf(await rows())
      );
    for (const [name, to] of [
      ["Move up", 4],
      ["Move down", 11],
    ]) {
      await once(name.toLowerCase(), "Text bravo", name, {
        done: async () =>
          check(
            `${name.toLowerCase()}: the block moved one place, and stays selected`,
            same(await rows(), moved("5 Text bravo", to)) &&
              (await selected()) === "Text bravo",
            blocksOf(await rows())
          ),
        undone: restored(name.toLowerCase()),
      });
    }
    await once("duplicate", "Text bravo", "Duplicate", {
      done: async () =>
        check(
          "duplicate: a copy after the block, and the copy selected",
          same(await rows(), [
            ...START.slice(0, 6),
            "5 Text bravo",
            ...START.slice(6),
          ]) && (await selectedRow()) === 6,
          `${blocksOf(await rows())} / row ${await selectedRow()}`
        ),
      undone: restored("duplicate"),
    });
    await once("delete", "Text bravo", "Delete", {
      done: async () =>
        check(
          "delete: the block is gone, with the selection and the toolbar",
          same(
            await rows(),
            START.filter((r) => r !== "5 Text bravo")
          ) &&
            (await selected()) === "" &&
            (await bar().count()) === 0,
          `${blocksOf(await rows())} / "${await selected()}"`
        ),
      undone: restored("delete"),
    });
  },

  async beside() {
    await fresh("beside");
    await select("Text bravo");
    const t = await bar().boundingBox();
    const a = await inCanvas(() => block("alpha").boundingBox());
    const y = t.y + t.height / 2;
    const hit = (x) =>
      page.evaluate(
        ([px, py]) => document.elementFromPoint(px, py)?.tagName,
        [x, y]
      );
    check(
      "beside: next to the toolbar the pointer reaches the email",
      (await hit(t.x + t.width + 20)) === "IFRAME" &&
        (await hit(t.x - 6)) === "IFRAME",
      `right ${await hit(t.x + t.width + 20)}, left ${await hit(t.x - 6)}`
    );
    note(
      "beside: how far the toolbar lies over the block above",
      `${Math.max(0, a.y + a.height - t.y).toFixed(0)}px of ${a.height.toFixed(0)}px tall, ${t.width.toFixed(0)}px of ${a.width.toFixed(0)}px wide`
    );
    await page.mouse.click(t.x + t.width + 40, a.y + a.height / 2);
    await sleep(800);
    check(
      "beside: a click on the block above, beside the toolbar, selects it",
      (await selected()) === "Text alpha",
      await selected()
    );
    check("beside: no edit", requests === 0, `${requests}`);
  },

  async wheel() {
    await page.setViewportSize({ width: 1440, height: 600 });
    await fresh("wheel", "slash-tall", "line 01");
    await select("Text line 10");
    await centre();
    const t = await bar().boundingBox();
    const top = () => pane().evaluate((el) => el.scrollTop);
    const before = await top();
    await page.mouse.move(t.x + t.width / 2, t.y + t.height / 2);
    await page.mouse.wheel(0, 120);
    await sleep(1000);
    check(
      "wheel: over the toolbar it scrolls the canvas pane",
      (await top()) > before + 50,
      `${before} -> ${await top()}`
    );
    await page.setViewportSize({ width: 1440, height: 900 });
  },

  async textEdit() {
    await fresh("text");
    await select("Text bravo");
    let release;
    const held = new Promise((resolve) => {
      release = resolve;
    });
    const hold = async (route) => {
      await held;
      await route.continue();
    };
    await page.route("**/editor/inline*", hold);
    await inCanvas(() => scenario.openEditor(block("bravo")));
    await sleep(800);
    check(
      "text: no toolbar while the edit is pending",
      (await bar().count()) === 0
    );
    release();
    await inCanvas(() => editable().waitFor({ timeout: 30_000 }));
    await page.unroute("**/editor/inline*", hold);
    await sleep(800);
    check(
      "text: a double-click still opens the edit, with no toolbar",
      (await bar().count()) === 0
    );
    await page.keyboard.press("End");
    await page.keyboard.type(" more", { delay: 60 });
    const g = await gate(page);
    await page.keyboard.press("Enter");
    await g.arrived(1);
    await sleep(600);
    check("text: no toolbar while it saves", (await bar().count()) === 0);
    await g.release(0, REFUSAL);
    await sleep(1500);
    check(
      "text: no toolbar while the text is refused",
      (await bar().count()) === 0 &&
        (await inCanvas(() => editable().count())) === 1,
      `${await bar().count()} toolbar(s)`
    );
    await page.keyboard.press("Enter");
    await g.arrived(2);
    await g.release(1);
    await settled(2);
    await g.off();
    await placed(
      "text: the toolbar is back over the block after the text saves"
    );
    check(
      "text: the saved text is under it",
      (await inCanvas(() =>
        canvas.locator("[data-wraps-canvas-selected]").first().textContent()
      )) === "bravo more"
    );
    await inCanvas(() => scenario.openEditor(block("charlie")));
    await inCanvas(() => editable().waitFor({ timeout: 30_000 }));
    await sleep(500);
    check(
      "text: a double-click on another block opens its edit",
      (await inCanvas(() => editable().textContent())) === "charlie" &&
        (await bar().count()) === 0
    );
    await page.keyboard.press("Escape");
    await up();
  },

  async keyboard() {
    await fresh("keys");
    await item("Text alpha").click();
    await up();
    await canvasButton("Mobile").focus();
    await page.keyboard.press("Tab");
    check(
      "keys: Tab from the bar above reaches the toolbar",
      (await at()) === "toolbar Align left",
      await at()
    );
    await page.keyboard.press("Tab");
    check(
      "keys: one more Tab leaves it",
      !(await at()).startsWith("toolbar"),
      await at()
    );
    // Back in from a press on the page: Firefox may not let a script take focus out of the frame.
    const tabIn = async () => {
      await item("Text alpha").click();
      await up();
      await canvasButton("Mobile").focus();
      await page.keyboard.press("Tab");
    };
    await tabIn();
    const from = await at();
    const walk = [];
    for (const key of [
      "ArrowRight",
      "End",
      "ArrowRight",
      "ArrowLeft",
      "Home",
    ]) {
      await page.keyboard.press(key);
      walk.push((await at()).replace("toolbar ", ""));
    }
    check(
      "keys: the arrows, Home and End move within it",
      from === "toolbar Align left" &&
        walk.join() === "Align center,Delete,Align left,Delete,Align left",
      `from ${from}: ${walk.join()}`
    );
    const before = await at();
    await page.keyboard.press("Escape");
    await sleep(500);
    check(
      "keys: Escape gives the canvas focus",
      before === "toolbar Align left" && (await at()) === "frame",
      `${before} -> ${await at()}`
    );
    await tabIn();
    await barButton("Move down").focus();
    const slashFrom = await at();
    await page.keyboard.press("/");
    const menu = page.getByRole("dialog", { name: "Insert block" });
    check(
      "keys: / opens the insert menu, and the toolbar is away",
      slashFrom === "toolbar Move down" &&
        (await shows(menu)) &&
        (await bar().count()) === 0,
      `from ${slashFrom}`
    );
    await page.keyboard.press("Escape");
    await up();
    check(
      "keys: Escape from the menu returns to the same button",
      (await at()) === "toolbar Move down" && requests === 0,
      await at()
    );
    await page.keyboard.press("/");
    await shows(menu);
    await page.keyboard.type("Divi", { delay: 60 });
    await writing(() => page.keyboard.press("Enter"));
    await up();
    check(
      "keys: a pick goes on to the new block's outline row",
      (await at()).startsWith("row Hr") && requests === 1,
      await at()
    );
  },

  async focusAfter() {
    await fresh("focus");
    const press = async (row, name) => {
      await select(row);
      await barButton(name).focus();
      await writing(() => page.keyboard.press("Enter"));
      await sleep(1000);
    };
    await press("Text alpha", "Align center");
    check(
      "focus: after an align it is back on the same button",
      (await at()) === "toolbar Align center",
      await at()
    );
    await press("Text charlie", "Move down");
    check(
      "focus: after a move to the end it is back on Move down, now off",
      (await at()) === "toolbar Move down" &&
        (await barButton("Move down").getAttribute("aria-disabled")) === "true",
      await at()
    );
    await press("Text bravo", "Duplicate");
    check(
      "focus: after a duplicate it is back on Duplicate, over the copy",
      (await at()) === "toolbar Duplicate" && (await selectedRow()) === 6,
      `${await at()} / row ${await selectedRow()}`
    );
    await press("Text bravo", "Delete");
    check(
      "focus: after a delete it goes to the canvas",
      (await at()) === "frame",
      await at()
    );
    await select("Text alpha");
    await barButton("Align right").focus();
    await writing(() => page.keyboard.press("Enter"));
    await undoByKey("Align right");
    await sleep(1000);
    check(
      "focus: after an undo that clears the selection it goes to the canvas",
      (await at()) === "frame" && (await selected()) === "" && undos === 1,
      `${await at()}, selected "${await selected()}", ${undos} undo(s)`
    );
    await select("Text alpha");
    await writing(() => barButton("Align left").click());
    await sleep(1000);
    check(
      "focus: a mouse press leaves the toolbar usable for the next one",
      (await up()) &&
        (await barButton("Align left").getAttribute("aria-pressed")) === "true",
      await at()
    );
  },

  async inView() {
    await page.setViewportSize({ width: 1440, height: 600 });
    /** The focused toolbar button, and whether it is inside the pane. */
    const seen = async () => {
      const p = await pane().boundingBox();
      const b = await page.locator(":focus").boundingBox();
      const top = await pane().evaluate((el) => el.scrollTop);
      return {
        in: b.y >= p.y && b.y + b.height <= p.y + p.height,
        say: `${await at()}, at ${b.y.toFixed(0)} in a pane ${p.y.toFixed(0)}-${(p.y + p.height).toFixed(0)}, scrollTop ${top}`,
      };
    };
    // The case doesn't read the canvas after an edit: Playwright's Firefox loses this fixture's frame when it does.
    const images = () =>
      page.getByRole("treeitem", { name: "Img", exact: true });
    const moveFirstDown = async () => {
      await fresh("view", "toolbar-tall", "outro");
      await images().nth(0).click();
      await up();
      const row = await selectedRow();
      await barButton("Move down").focus();
      await writing(() => page.keyboard.press("Enter"));
      await focusedOn("Move down");
      return row;
    };

    const row = await moveFirstDown();
    let now = await seen();
    check(
      "view: after a keyboard Move down past a block taller than the pane, the button is in view",
      (await selectedRow()) === row + 1 &&
        now.in &&
        (await at()) === "toolbar Move down",
      now.say
    );
    // The person looks at where the block went, then takes the move back.
    const [p, t] = [await pane().boundingBox(), await bar().boundingBox()];
    await pane().evaluate(
      (el, by) => {
        el.scrollTop += by;
      },
      t.y - (p.y + p.height / 2)
    );
    const from = await pane().evaluate((el) => el.scrollTop);
    await undoByKey("Move down");
    await up();
    now = await seen();
    check(
      "view: after Cmd+Z in the toolbar takes the move back, the button is in view",
      undos === 1 && now.in && (await at()) === "toolbar Move down",
      `${now.say}; undone from scrollTop ${from}, ${undos} undo(s)`
    );

    await fresh("view menu", "toolbar-tall", "outro");
    await images().nth(1).click();
    await up();
    await barButton("Delete").focus();
    await page.keyboard.press("/");
    const menu = page.getByRole("dialog", { name: "Insert block" });
    await shows(menu);
    await sleep(500);
    const under = await pane().evaluate((el) => el.scrollTop);
    await page.keyboard.press("Escape");
    await up();
    now = await seen();
    check(
      "view: after / then Escape on a block taller than the pane, the button is in view",
      under > 100 && now.in && (await at()) === "toolbar Delete",
      `${now.say}, ${under} under the menu`
    );
    await page.setViewportSize({ width: 1440, height: 900 });
  },

  async scrolledAway() {
    await page.setViewportSize({ width: 1440, height: 600 });
    await fresh("away", "slash-tall", "line 01");
    await select("Text line 10");
    await centre();
    let release;
    const held = new Promise((resolve) => {
      release = resolve;
    });
    const hold = async (route) => {
      await held;
      await route.continue();
    };
    await page.route("**/editor/render*", hold);
    await barButton("Align center").focus();
    await page.keyboard.press("Enter");
    await sleep(1500);
    const top = () => pane().evaluate((el) => el.scrollTop);
    const before = await top();
    await pane().evaluate((el) => {
      el.scrollTop += 700;
    });
    const there = await top();
    release();
    await settled(1);
    await page.unroute("**/editor/render*", hold);
    await up();
    check(
      "focus: it comes back after a scroll away without pulling the canvas",
      there > before + 500 &&
        (await top()) === there &&
        (await at()) === "toolbar Align center",
      `scrollTop ${before} -> ${there} -> ${await top()}, ${await at()}`
    );
    await page.setViewportSize({ width: 1440, height: 900 });
  },

  async looks() {
    for (const [kind, file, first, row] of [
      ["plain", "align-plain", "Padded text", "Button Section button"],
      ["tailwind", "outline-tailwind", "alpha", "Text bravo"],
    ]) {
      await fresh(kind, file, first);
      for (const scheme of ["light", "dark"]) {
        await page.emulateMedia({ colorScheme: scheme });
        await select(row);
        await placed(`looks: ${kind} template, ${scheme}`);
        await shot(`${kind}-${scheme}`);
      }
      await page.emulateMedia({ colorScheme: "light" });
    }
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
