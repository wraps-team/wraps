// biome-ignore-all lint/suspicious/noAssignInExpressions: functions that run in the page, moved with the scenario as written
// The / insert menu: where it opens, what it inserts, where focus goes and when it stays shut.

import { runCases } from "../lib/cases.mjs";
import { check, note } from "../lib/checks.mjs";
import { canvasFrame, FrameLost, gate, inCanvas } from "../lib/frame.mjs";
import { blocksOf, outlineTree, START, same } from "../lib/outline-tree.mjs";
import { openScenario } from "../lib/scenario.mjs";
import { createTemplate, templateSource } from "../lib/templates.mjs";
import { watchWrites } from "../lib/writes.mjs";

const scenario = await openScenario("slash", {
  viewport: { width: 1440, height: 1300 },
});
const { base: BASE, slug: SLUG, engine: ENGINE, page, sleep, shot } = scenario;

const ops = [];
let undos = 0;
const failures = [];
const consoleErrors = [];
const writes = watchWrites(page, {
  onWrite(r) {
    if (r.url().includes("/editor/ops"))
      ops.push(...scenario.postDataJSON(r).ops);
    else undos++;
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
    const sent = scenario.postData(r.request())?.slice(0, 80) ?? "";
    console.log(
      `note failed request in ${scenario.section}: ${r.status()} ${new URL(url).pathname.split("/editor")[1]} sent ${sent}, page ${new URL(page.url()).pathname.split("/").pop()}`
    );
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

const { tree, item, rows, selected } = outlineTree(page);
const { settled } = writes;

let current = null;
async function fresh(label, file = "outline-tailwind", first = "alpha") {
  current = await createTemplate(scenario, {
    fixtureName: file,
    name: `Slash ${label} ${ENGINE} ${Date.now().toString(36)}`,
    subject: "Outline",
  });
  await page.goto(`${BASE}/${SLUG}/emails/templates/${current}`, {
    timeout: 180_000,
  });
  await item(`Text ${first}`)
    .waitFor({ timeout: 120_000 })
    .catch((e) => {
      throw new Error(
        `no outline at ${page.url()}: ${e.message.split("\n")[0]}`
      );
    });
  await inCanvas(() =>
    canvas.getByText(first).first().waitFor({ timeout: 60_000 })
  );
  await sleep(2000);
  ops.length = 0;
  undos = 0;
}

const source = (label) => templateSource(scenario, current, label);

const menu = () => page.getByRole("dialog", { name: "Insert block" });
const search = () => page.getByRole("combobox", { name: "Search blocks" });
const frameEl = () => page.locator('iframe[title="Template canvas"]');
/** Where the dashboard's focus is, the frame and the menu's search included. */
const at = () =>
  page.evaluate(() => {
    const a = document.activeElement;
    if (!a || a === document.body) return "body";
    if (a.tagName === "IFRAME") return "frame";
    if (a.getAttribute("aria-label") === "Search blocks") return "search";
    if (a.closest('[role="tree"]')) return `row ${a.textContent}`;
    return `${a.tagName} ${a.getAttribute("aria-label") ?? a.textContent.trim().slice(0, 30)}`;
  });
/** Records every change of the status line, so a notice too brief to poll for is still seen. */
const watchStatus = () =>
  page.evaluate(() => {
    const t0 = performance.now();
    const read = () =>
      [...document.querySelectorAll("output")]
        .map((o) => o.textContent)
        .filter(Boolean)
        .join("|");
    const said = (window.__said = []);
    let last = null;
    new MutationObserver(() => {
      const now = read();
      if (now !== last)
        said.push(`${Math.round(performance.now() - t0)}ms "${(last = now)}"`);
    }).observe(document.body, {
      subtree: true,
      childList: true,
      characterData: true,
    });
  });
const statusHistory = () => page.evaluate(() => window.__said.join(", "));
const shows = async (locator, timeout = 5000) =>
  locator.waitFor({ state: "visible", timeout }).then(
    () => true,
    () => false
  );
const gone = async (locator, timeout = 5000) =>
  locator.waitFor({ state: "hidden", timeout }).then(
    () => true,
    () => false
  );
const options = () => menu().getByRole("option").allTextContents();
const block = (text) => canvas.getByText(text, { exact: true }).first();
const selectedBox = () =>
  inCanvas(() =>
    canvas.locator("[data-wraps-canvas-selected]").first().boundingBox()
  );
/** The menu sits right under the selected block, starting at its left edge. */
async function under(name) {
  const b = await selectedBox();
  await sleep(400);
  const m = await menu().boundingBox();
  const gap = m.y - (b.y + b.height);
  check(
    name,
    gap >= -1 && gap <= 12 && Math.abs(m.x - b.x) <= 3,
    `gap ${gap.toFixed(1)}px, left ${(m.x - b.x).toFixed(1)}px`
  );
}
const groupChildren = () =>
  page.evaluate(() =>
    [
      ...document.querySelector('[data-panel-group-direction="horizontal"]')
        .children,
    ].map((e) =>
      e.hasAttribute("data-panel")
        ? "panel"
        : e.hasAttribute("data-panel-resize-handle-id") ||
            e.getAttribute("role") === "separator"
          ? "handle"
          : `${e.tagName} ${e.getAttribute("data-slot") ?? ""}`
    )
  );
/** Clicks a block in the canvas and waits for it to be the selection. */
async function pickBlock(text) {
  await inCanvas(() => block(text).click());
  await inCanvas(() =>
    canvas
      .locator("[data-wraps-canvas-selected]", { hasText: text })
      .first()
      .waitFor({ timeout: 10_000 })
  );
  await sleep(300);
}
const openedFrom = async (key = "/") => {
  await page.keyboard.press(key);
  return shows(menu());
};

const cases = {
  async frame() {
    await fresh("frame");
    const closedChildren = await groupChildren();
    await pickBlock("alpha");
    const where = await at();
    if (where !== "frame") {
      note(
        "frame: a click in the canvas left focus in the dashboard, so a / there cannot be sent by this engine",
        where
      );
      return;
    }
    check("frame: / opens the menu", await openedFrom());
    await under("frame: the menu is under the block");
    check(
      "frame: focus is in the search",
      (await at()) === "search",
      await at()
    );
    const shown = await groupChildren();
    check(
      "frame: the panel group holds only panels and handles, open and closed",
      same(closedChildren, shown) &&
        shown.every((c) => c === "panel" || c === "handle"),
      `${closedChildren} / ${shown}`
    );
    const [first, second] = await menu()
      .getByRole("option")
      .evaluateAll((els) =>
        els.slice(0, 2).map((e) => getComputedStyle(e).backgroundColor)
      );
    check(
      "frame: the highlighted item looks different",
      first !== second,
      `${first} / ${second}`
    );
    const fit = await menu().evaluate((d) => {
      const list = d.querySelector('[data-slot="command-menu-list"]');
      return {
        empty: d
          .querySelector('[data-slot="command-menu-empty"]')
          .getBoundingClientRect().height,
        over: list.scrollHeight - list.clientHeight,
      };
    });
    check(
      "frame: the menu fits its items, with no blank space and nothing to scroll",
      fit.empty === 0 && fit.over <= 0,
      `empty message ${fit.empty}px tall, list ${fit.over}px over`
    );
    check(
      "frame: the search says what it searches",
      (await search().getAttribute("placeholder")) === "Search blocks",
      `${await search().getAttribute("placeholder")}`
    );
    await shot("frame-open");
    await page.keyboard.type("But", { delay: 60 });
    check(
      "frame: typing goes into the search",
      (await search().inputValue()) === "But" &&
        (await options()).join() === "Button",
      `"${await search().inputValue()}" ${await options()}`
    );
    await page.keyboard.press("Enter");
    check("frame: Enter closes the menu", await gone(menu()));
    await settled(1);
    const list = await rows();
    check(
      "frame: one insert, right after the block",
      ops.length === 1 &&
        ops[0].op === "insert" &&
        /^5 Text alpha\|5 Button/.test(list.slice(4, 6).join("|")),
      `${ops.map((o) => o.op)} ${blocksOf(list)}`
    );
    const added = await selectedBox();
    const [a, b] = await inCanvas(async () => [
      await block("alpha").boundingBox(),
      await block("bravo").boundingBox(),
    ]);
    check(
      "frame: the render shows the Button between the two texts, selected",
      added.y >= a.y + a.height - 1 && added.y + added.height <= b.y + 1,
      `alpha ${a.y.toFixed(0)}, new ${added.y.toFixed(0)}, bravo ${b.y.toFixed(0)}`
    );
    check(
      "frame: focus is back in the canvas after the insert",
      (await at()) === "frame",
      await at()
    );
    const again = await openedFrom();
    check(
      "frame: / again with no click opens the menu after the insert",
      again,
      await at()
    );
    if (again) await under("frame: that menu is under the new block");
    await page.keyboard.press("Escape");
    check("frame: Escape closes", await gone(menu()));
    await sleep(500);
    check(
      "frame: Escape gives the canvas focus back, with no edit",
      (await at()) === "frame" && ops.length === 1,
      `${await at()}, ${ops.length} op(s)`
    );
    check("frame: a second / reopens", await openedFrom());
    await page.keyboard.type("col", { delay: 60 });
    check(
      "frame: col offers the three column counts",
      (await options()).join() === "2 columns,3 columns,4 columns",
      `${await options()}`
    );
    await page.keyboard.press("Escape");
    check(
      "frame: the first Escape clears typed text and keeps the menu",
      (await menu().isVisible()) && (await search().inputValue()) === "",
      `visible ${await menu().isVisible()}`
    );
    await page.keyboard.press("Escape");
    check("frame: the second Escape closes", await gone(menu()));
    const text = await source("frame");
    check(
      "frame: the Code view has the Button between the two texts",
      /alpha\s*<\/Text>\s*<Button[\s\S]*?<\/Button>\s*<Text>\s*bravo/.test(
        text
      ),
      /alpha[\s\S]{0,160}/.exec(text)?.[0].replace(/\s+/g, " ")
    );
  },

  async outlineRow() {
    await fresh("row");
    await item("Text alpha").click();
    await sleep(500);
    check("outline row: / opens the menu", await openedFrom(), await at());
    await under("outline row: the menu is under the block");
    check(
      "outline row: focus is in the search",
      (await at()) === "search",
      await at()
    );
    await page.keyboard.press("Escape");
    check("outline row: Escape closes", await gone(menu()));
    await sleep(500);
    check(
      "outline row: Escape gives the row focus back, with no edit",
      (await at()) === "row Text alpha" && ops.length === 0,
      `${await at()}, ${ops.length} op(s)`
    );
    check("outline row: / reopens", await openedFrom());
    await page.keyboard.type("Divi", { delay: 60 });
    await page.keyboard.press("Enter");
    await settled(1);
    const list = await rows();
    check(
      "outline row: one insert, right after the block",
      ops.length === 1 &&
        ops[0].op === "insert" &&
        list.length === START.length + 1 &&
        list[4] === "5 Text alpha" &&
        list[5].startsWith("5 Hr"),
      `${ops.map((o) => o.op)} ${blocksOf(list)}`
    );
    check(
      "outline row: focus ends on the new block's row",
      (await at()) === `row ${list[5].slice(2)}` &&
        (await selected()) === list[5].slice(2),
      `${await at()} / ${await selected()}`
    );
  },

  async mousePick() {
    await fresh("mouse");
    await item("Text bravo").click();
    await sleep(500);
    check("mouse pick: / opens", await openedFrom());
    await menu().getByRole("option", { name: "Heading" }).click();
    await settled(1);
    const list = await rows();
    check(
      "mouse pick: one insert after the block, focus on its row",
      ops.length === 1 &&
        list[6].startsWith("5 Heading") &&
        (await at()) === `row ${list[6].slice(2)}`,
      `${blocksOf(list)} / ${await at()}`
    );
    await page.getByRole("button", { name: "Desktop", exact: true }).focus();
    check("from a toolbar button: / opens", await openedFrom(), await at());
    await page.keyboard.press("Escape");
    await sleep(500);
    check(
      "from a toolbar button: Escape gives it focus back",
      (await at()).includes("Desktop"),
      await at()
    );
  },

  async clickAway() {
    await fresh("away");
    await item("Text alpha").click();
    await sleep(500);
    check("click away: / opens from a row", await openedFrom());
    await inCanvas(() => block("charlie").click());
    check(
      "click away: a click on another block closes the menu",
      await gone(menu())
    );
    await sleep(800);
    const where = await at();
    if (where !== "frame") {
      note(
        "click away: this engine leaves focus in the dashboard on a canvas click",
        where
      );
    } else {
      check("click away: focus stays in the canvas", true, where);
      check("click away: the next / opens", await openedFrom(), await at());
      await under("click away: under the clicked block");
      check(
        "click away: the clicked block is the selected one",
        (await selected()) === "Text charlie",
        await selected()
      );
      await page.keyboard.press("Escape");
    }
    check("click away: no edit", ops.length === 0, `${ops.map((o) => o.op)}`);
  },

  async afterInsert() {
    await fresh("after");
    await item("Text alpha").click();
    await sleep(500);
    let out = 0;
    const slow = async (route) => {
      out += 1;
      await new Promise((r) => setTimeout(r, 4000));
      // The route may be gone by now: `unroute` doesn't wait for this handler.
      await route.continue().catch(() => {});
      out -= 1;
    };
    await page.route("**/editor/render*", slow);
    await openedFrom();
    await page.keyboard.type("Text", { delay: 40 });
    await page.keyboard.press("Enter");
    const t0 = Date.now();
    while (writes.done < 1 && Date.now() - t0 < 30_000) await sleep(100);
    await sleep(600);
    console.log(
      `note after insert, before /: focus ${await at()}, renders held ${out}, status ${await page.locator("output").allTextContents()}`
    );
    await watchStatus();
    await page.keyboard.press("/");
    await sleep(2000);
    const history = await statusHistory();
    const said = history.includes("Wait for the preview to update");
    console.log(`note after insert, status from the press on: ${history}`);
    check(
      "right after an insert: / says to wait, and opens nothing",
      said && (await menu().count()) === 0,
      `notice ${said}, menus ${await menu().count()}`
    );
    await page.unroute("**/editor/render*", slow);
    await settled(1);
    await sleep(3000);
    check(
      "right after an insert: / opens once the preview has caught up",
      await openedFrom(),
      await at()
    );
  },

  /** The op's reply held: what `/` says before the insert has landed, and what stays once it has. */
  async heldInsert() {
    await fresh("held");
    await item("Text alpha").click();
    await sleep(500);
    const g = await gate(page);
    await openedFrom();
    await page.keyboard.type("Text", { delay: 40 });
    // Every place focus goes, from the pick until well after the insert has landed.
    await page.evaluate(() => {
      const seen = (window.__focus = []);
      const read = () => {
        const a = document.activeElement;
        if (!a || a === document.body) return "body";
        if (a.closest('[role="tree"]')) return `row ${a.textContent}`;
        return a.getAttribute("aria-label") ?? a.tagName;
      };
      const tick = () => {
        const now = read();
        if (now !== seen.at(-1)) seen.push(now);
        requestAnimationFrame(tick);
      };
      tick();
    });
    await page.keyboard.press("Enter");
    check("held insert: the op is held", await g.arrived(1));
    await sleep(600);
    await watchStatus();
    const focusAt = await at();
    await page.keyboard.press("/");
    const said = await shows(
      page.getByText("Wait for the preview to update"),
      3000
    );
    check(
      "held insert: / before the op lands says to wait, and opens nothing",
      said && (await menu().count()) === 0,
      `focus ${focusAt}, notice ${said}, menus ${await menu().count()}`
    );
    await g.release(0);
    await settled(1);
    await sleep(3000);
    console.log(
      `note held insert, status from the press on: ${await statusHistory()}`
    );
    console.log(
      `note held insert, focus from the pick on: ${(await page.evaluate(() => window.__focus)).join(" -> ")}`
    );
    await g.off();
  },

  async doubleClick() {
    await fresh("double");
    await item("Text alpha").click();
    await sleep(500);
    await openedFrom();
    await menu().getByRole("option", { name: "Divider" }).dblclick();
    await settled(1);
    await sleep(2000);
    const list = await rows();
    check(
      "double-click on an item: one insert, and the new block stays selected",
      ops.length === 1 &&
        list.length === START.length + 1 &&
        list[5].startsWith("5 Hr") &&
        (await selected()) === list[5].slice(2),
      `${ops.map((o) => o.op)} ${blocksOf(list)} / ${await selected()}`
    );
  },

  async shortWindow() {
    await page.setViewportSize({ width: 1440, height: 600 });
    await fresh("tall", "slash-tall", "line 01");
    const pane = () => page.locator('[data-slot="canvas-pane"]');
    const scrollTo = async (to) => {
      await pane().evaluate((el, top) => {
        el.scrollTop = top === "end" ? el.scrollHeight : top;
      }, to);
      await sleep(500);
    };
    const top = () => pane().evaluate((el) => el.scrollTop);
    /** The whole menu is in the window, and the block's lower edge is in the pane. */
    const seen = async (name) => {
      const shownNow = await openedFrom();
      await sleep(600);
      const [m, b, p] = shownNow
        ? [
            await menu().boundingBox(),
            await selectedBox(),
            await pane().boundingBox(),
          ]
        : [];
      const edge = shownNow ? b.y + b.height : 0;
      check(
        name,
        shownNow &&
          m.y >= 0 &&
          m.y + m.height <= 600 &&
          edge >= p.y &&
          edge <= p.y + p.height,
        shownNow
          ? `menu ${m.y.toFixed(0)}-${(m.y + m.height).toFixed(0)} of 600, block edge ${edge.toFixed(0)} in pane ${p.y.toFixed(0)}-${(p.y + p.height).toFixed(0)}`
          : "no menu"
      );
      await shot(name.replace(/\W+/g, "-"));
      await page.keyboard.press("Escape");
      await gone(menu());
      await sleep(500);
    };
    await item("Text line 30").click();
    await sleep(800);
    await scrollTo(0);
    await seen(
      "short window: a block below the fold selected from the outline"
    );
    await scrollTo("end");
    await seen("short window: the selected block scrolled out above");
    await scrollTo(0);
    await seen("short window: the selected block scrolled out below");
    const before = await top();
    await seen("short window: a block that already fits");
    check(
      "short window: a block that already fits is not scrolled",
      (await top()) === before,
      `${before} -> ${await top()}`
    );
    await item("Text line 40").click();
    await sleep(800);
    await scrollTo(0);
    await seen("short window: the last block of the email");
    check("short window: no edit", ops.length === 0, `${ops.map((o) => o.op)}`);
    await page.setViewportSize({ width: 1440, height: 1300 });
  },

  async textEdit() {
    await fresh("text");
    await inCanvas(() => scenario.openEditor(block("bravo")));
    const editable = canvas.locator('[contenteditable="true"]').first();
    await inCanvas(() => editable.waitFor({ timeout: 30_000 }));
    await sleep(800);
    await page.keyboard.press("End");
    await page.keyboard.type(" and/or", { delay: 80 });
    await sleep(800);
    const typed = await inCanvas(() => editable.textContent());
    check(
      "text edit: / is typed into the text",
      typed.includes("and/or"),
      `"${typed}"`
    );
    check("text edit: no menu", (await menu().count()) === 0);
  },

  async fields() {
    await fresh("fields");
    await item("Text alpha").click();
    const field = page.getByLabel("Font size", { exact: true });
    await field.click();
    await page.keyboard.press("/");
    await sleep(1500);
    check(
      "inspector field: / opens no menu",
      (await menu().count()) === 0,
      await at()
    );
    check(
      "inspector field: the field got the key",
      (await field.inputValue()).includes("/"),
      await field.inputValue()
    );
  },

  async pickedUp() {
    await fresh("picked");
    await item("Text alpha").click();
    await item("Text alpha").focus();
    await page.keyboard.press(" ");
    await sleep(500);
    const held = await tree().locator("[data-grabbed]").count();
    await page.keyboard.press("/");
    await sleep(1500);
    check(
      "row picked up: / opens no menu",
      held === 1 && (await menu().count()) === 0,
      `${held} held`
    );
    await page.keyboard.press("Escape");
    await sleep(500);
    check("row dropped: / opens again", await openedFrom(), await at());
  },

  async scroll() {
    await page.setViewportSize({ width: 1440, height: 520 });
    await fresh("scroll");
    await item("Text alpha").click();
    await sleep(500);
    check("scroll: / opens", await openedFrom());
    await sleep(500);
    const before = [await menu().boundingBox(), await selectedBox()];
    const scrolled = await frameEl().evaluate((f) => {
      let el = f.parentElement;
      while (
        el &&
        !(
          el.scrollHeight > el.clientHeight &&
          /auto|scroll/.test(getComputedStyle(el).overflowY)
        )
      )
        el = el.parentElement;
      if (!el) return 0;
      const from = el.scrollTop;
      el.scrollTop += 40;
      return el.scrollTop - from;
    });
    await sleep(800);
    const after = [await menu().boundingBox(), await selectedBox()];
    if (scrolled)
      check(
        "scroll: the menu follows the block as the canvas pane scrolls",
        Math.abs(after[0].y - before[0].y - (after[1].y - before[1].y)) <= 2 &&
          Math.abs(after[1].y - before[1].y) > 1,
        `menu ${(after[0].y - before[0].y).toFixed(0)}px, block ${(after[1].y - before[1].y).toFixed(0)}px`
      );
    else note("scroll: the canvas pane did not need to scroll", "");
    await page.setViewportSize({ width: 1440, height: 1300 });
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
