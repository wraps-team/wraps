// The Outline panel: the tree, selection, drag and keyboard moves, and what happens while a move or an edit is out.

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
  order,
  outlineTree,
  START,
  START_ORDER,
  same,
} from "../lib/outline-tree.mjs";
import { openScenario } from "../lib/scenario.mjs";
import { createTemplate, templateSource } from "../lib/templates.mjs";
import { undo } from "../lib/undo.mjs";
import { watchWrites } from "../lib/writes.mjs";

const scenario = await openScenario("outline", {
  viewport: { width: 1440, height: 1300 },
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

const ops = [];
let undos = 0;
let failures = [];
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

const { tree, item, rows, selected, focus, highlighted } = outlineTree(page);
const { settled } = writes;

let current = null;
async function fresh(label) {
  current = await createTemplate(scenario, {
    fixtureName: "outline-tailwind",
    name: `Outline ${label} ${ENGINE} ${Date.now().toString(36)}`,
    subject: "Outline",
  });
  await page.goto(`${BASE}/${SLUG}/emails/templates/${current}`, {
    timeout: 180_000,
  });
  await item("Text alpha")
    .waitFor({ timeout: 120_000 })
    .catch((e) => {
      throw new Error(
        `no outline at ${page.url()}: ${e.message.split("\n")[0]}`
      );
    });
  await inCanvas(() =>
    canvas.getByText("alpha").first().waitFor({ timeout: 60_000 })
  );
  await sleep(2000);
  ops.length = 0;
  undos = 0;
}

const source = (label) => templateSource(scenario, current, label);

const middle = async (name) => {
  const box = await item(name).boundingBox();
  return {
    x: box.x + 60,
    y: box.y + box.height / 2,
    top: box.y,
    bottom: box.y + box.height,
  };
};
/** Picks `name` up with the mouse and leaves it held at `to`. */
async function lift(name, to, dx = 0) {
  const from = await middle(name);
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(from.x, from.y + 6, { steps: 3 });
  if (to) await page.mouse.move(from.x + dx, to, { steps: 12 });
  await sleep(300);
  return from;
}
/** Drags `name` to just under the middle of the row `under`, `dx` px sideways. */
async function drag(name, under, dx = 0) {
  const target = (await middle(under)).bottom - 3;
  await lift(name, target, dx);
  await page.mouse.up();
  await sleep(500);
}
async function keys(...list) {
  for (const key of list) {
    await page.keyboard.press(key);
    await sleep(150);
  }
}

const cases = {
  async tree() {
    await fresh("tree");
    const shown = await rows();
    check(
      "tree: the rows are the template's blocks, with their levels",
      same(shown, START),
      shown.join(", ")
    );
    const outline = await tree().boundingBox();
    const inspector = await page
      .getByText("Select a block in the canvas to edit it.")
      .boundingBox();
    check(
      "tree: the outline sits above the inspector",
      outline.y < inspector.y,
      `${Math.round(outline.y)} < ${Math.round(inspector.y)}`
    );
    await shot("tree");
    await item("Text bravo").click();
    await sleep(1000);
    check(
      "click: the row is selected and the inspector shows it",
      (await selected()) === "Text bravo" &&
        (await page.locator("h2", { hasText: /^text$/i }).isVisible()),
      await selected()
    );
    check(
      "click: the canvas highlights the block",
      (await highlighted()) === "bravo",
      await highlighted()
    );
    await keys("ArrowDown", "ArrowDown");
    check(
      "arrows: selection follows focus",
      (await selected()) === "Column" && (await focus()) === "row Column",
      `${await selected()} / ${await focus()}`
    );
    await shot("selected");
  },

  async dragDown() {
    await fresh("drag-down");
    const target = (await middle("Text bravo")).bottom - 3;
    await lift("Text alpha", target);
    await shot("dragging");
    check(
      "drag down: the rows show the move while it is held",
      same(await rows(), moved("5 Text alpha", 5)),
      blocksOf(await rows())
    );
    await page.mouse.up();
    await settled(1);
    check(
      "drag down: one move op",
      ops.length === 1 && ops[0].op === "move" && ops[0].index === 1,
      JSON.stringify(ops)
    );
    check(
      "drag down: the rows keep the new order",
      same(await rows(), moved("5 Text alpha", 5)),
      blocksOf(await rows())
    );
    check(
      "drag down: the moved block is selected and its row focused",
      (await selected()) === "Text alpha" &&
        (await focus()) === "row Text alpha",
      `${await selected()} / ${await focus()}`
    );
    check(
      "drag down: the canvas highlights the moved block",
      (await highlighted()) === "alpha",
      await highlighted()
    );
    const code = order(await source("drag-down"));
    check(
      "drag down: the Code view has the new order",
      code === "bravo alpha first a first b second a charlie delta",
      code
    );
  },

  async dragAcross() {
    await fresh("drag-across");
    await drag("Text first a", "Text second a");
    await settled(1);
    const want = [...START];
    want.splice(want.indexOf("7 Text first a"), 1);
    want.splice(want.indexOf("7 Text second a") + 1, 0, "7 Text first a");
    check(
      "drag across Columns: one move op",
      ops.length === 1 && ops[0].op === "move",
      JSON.stringify(ops)
    );
    check(
      "drag across Columns: the block is in the second Column",
      same(await rows(), want),
      blocksOf(await rows())
    );
    check(
      "drag across Columns: the canvas highlights the moved block",
      (await highlighted()) === "first a",
      await highlighted()
    );
    const code = order(await source("drag-across"));
    check(
      "drag across Columns: the Code view has the new order",
      code === "alpha bravo first b second a first a charlie delta",
      code
    );
  },

  async refused() {
    await fresh("refused");
    const target = (await middle("Text bravo")).bottom - 3;
    await lift("Text charlie", target, 22);
    const held = await rows();
    await page.mouse.up();
    await sleep(2500);
    check(
      "drop into a Text: the drag showed it as a child of the Text",
      held.includes("6 Text charlie"),
      blocksOf(held)
    );
    check(
      "drop into a Text: refused, the rows snap back",
      same(await rows(), START),
      blocksOf(await rows())
    );
    check("drop into a Text: no op", ops.length === 0, JSON.stringify(ops));
    check(
      "drop into a Text: nothing gets selected",
      (await selected()) === "",
      await selected()
    );
  },

  async keyboard() {
    await fresh("keyboard");
    await item("Text bravo").click();
    await keys("Space", "ArrowDown", "Escape");
    await sleep(1000);
    check(
      "keyboard: Escape puts the row back, no op",
      ops.length === 0 && same(await rows(), START),
      blocksOf(await rows())
    );
    check(
      "keyboard: focus stays on the row after Escape",
      (await focus()) === "row Text bravo",
      await focus()
    );
    await keys("Space", "ArrowUp", "Space");
    await settled(1);
    check(
      "keyboard: pick up, move, drop sends one move",
      ops.length === 1 && ops[0].op === "move" && ops[0].index === 0,
      JSON.stringify(ops)
    );
    check(
      "keyboard: the rows show the move",
      same(await rows(), moved("5 Text bravo", 4)),
      blocksOf(await rows())
    );
    check(
      "keyboard: the moved row is selected and focused",
      (await selected()) === "Text bravo" &&
        (await focus()) === "row Text bravo",
      `${await selected()} / ${await focus()}`
    );
    check(
      "keyboard: the canvas highlights the moved block",
      (await highlighted()) === "bravo",
      await highlighted()
    );
    await keys("Space", "ArrowDown", "Space");
    await settled(2);
    check(
      "keyboard: a second move right after works",
      ops.length === 2 && same(await rows(), START),
      `${ops.length} ${blocksOf(await rows())}`
    );
  },

  async escapeDrag() {
    await fresh("escape-drag");
    await lift("Text alpha", (await middle("Text bravo")).bottom - 3);
    await page.keyboard.press("Escape");
    await page.mouse.up();
    await sleep(1500);
    check(
      "Escape during a drag: no op, rows as before",
      ops.length === 0 && same(await rows(), START),
      blocksOf(await rows())
    );
  },

  async secondMove() {
    await fresh("second-move");
    const g = await gate(page);
    await drag("Text alpha", "Text bravo");
    await g.arrived(1);
    await drag("Text charlie", "Button delta");
    await sleep(1000);
    const first = moved("5 Text alpha", 5);
    check(
      "second move while one is out: no second request",
      ops.length === 1 && g.held() === 1,
      `${ops.length}`
    );
    check(
      "second move while one is out: the first move's order stays",
      same(await rows(), first),
      blocksOf(await rows())
    );
    check(
      "second move while one is out: the inspector says why",
      await page.getByText("Applying the change...").isVisible()
    );
    g.release(0);
    await settled(1);
    await g.off();
    check(
      "second move while one is out: the first lands",
      same(await rows(), first) && ops.length === 1,
      blocksOf(await rows())
    );
  },

  async refusedAfter() {
    await fresh("refused-after");
    const g = await gate(page);
    await drag("Text alpha", "Text bravo");
    await g.arrived(1);
    check(
      "refused after the reorder: the rows show the move while it is out",
      same(await rows(), moved("5 Text alpha", 5)),
      blocksOf(await rows())
    );
    g.release(0, REFUSAL);
    await sleep(2000);
    await g.off();
    check(
      "refused after the reorder: the rows go back",
      same(await rows(), START),
      blocksOf(await rows())
    );
    check(
      "refused after the reorder: the reason shows",
      await page.getByText("refused by the browser check").isVisible()
    );
    failures = failures.filter(
      (f) => !f.includes("refused by the browser check")
    );
    check(
      "refused after the reorder: the row keeps focus",
      (await focus()) === "row Text alpha",
      await focus()
    );
    await shot("refused-after");
    await drag("Text alpha", "Text bravo");
    await settled(2);
    check(
      "refused after the reorder: the next move works",
      same(await rows(), moved("5 Text alpha", 5)),
      blocksOf(await rows())
    );
  },

  async undoDuringMove() {
    await fresh("undo-move");
    let keeps = 0;
    const count = (r) => {
      if (r.url().includes("/keep")) keeps++;
    };
    page.on("request", count);
    const offered = () =>
      page
        .locator('button:has-text("Undo"):not([disabled])')
        .waitFor({ timeout: 30_000 });
    // The draft is kept 5 s after an edit lands, and can't be undone then: from the first move to the Undo must take
    // less, so nothing here waits for a render.
    await drag("Text alpha", "Text bravo");
    await offered();
    const g = await gate(page);
    await drag("Text charlie", "Button delta");
    await g.arrived(1);
    await keys("Control+z");
    check(
      "Undo while a move is out: no undo request (as before this change)",
      undos === 0,
      `${undos}`
    );
    g.release(0);
    await offered();
    await g.off();
    const keepsAtUndo = keeps;
    await undo(scenario, { press: () => keys("Control+z") });
    await settled(3);
    page.off("request", count);
    check(
      "Undo after it lands takes back that move only",
      undos === 1 && same(await rows(), moved("5 Text alpha", 5)),
      `undos ${undos}, keeps at the Cmd+Z ${keepsAtUndo}, keeps by the end ${keeps} ${blocksOf(await rows())}`
    );
  },

  async undoDuringDrag() {
    await fresh("undo-drag");
    await drag("Text alpha", "Text bravo");
    await settled(1);
    await lift("Text charlie", (await middle("Button delta")).bottom - 3);
    await undo(scenario, { press: () => page.keyboard.press("Control+z") });
    await settled(2);
    await page.mouse.move(500, (await middle("Text bravo")).y, { steps: 4 });
    await page.mouse.up();
    await sleep(2000);
    check("Undo during a drag: the undo applies", undos === 1, `${undos}`);
    check(
      "Undo during a drag: the drag sends no move",
      ops.length === 1,
      JSON.stringify(ops.map((o) => o.op))
    );
    check(
      "Undo during a drag: the rows are the undone order",
      same(await rows(), START),
      blocksOf(await rows())
    );
    check(
      "Undo during a drag: no drag preview left behind",
      (await page.locator("[data-drag-preview]").count()) === 0
    );
    const code = order(await source("undo-drag"));
    check(
      "Undo during a drag: the Code view agrees",
      code === START_ORDER,
      code
    );
  },

  async dirtyFieldMidDrag() {
    await fresh("dirty-mid");
    await item("Text alpha").click();
    await page.getByLabel("Padding top", { exact: true }).fill("24");
    const g = await gate(page);
    // The press blurs the field, which sends its edit; it lands while the row is held.
    const target = (await middle("Text bravo")).bottom - 3;
    await lift("Text alpha", target);
    const sent = await g.arrived(1);
    g.release(0);
    await settled(1);
    const heldRows = await rows();
    const stillHeld = await item("Text alpha").evaluate((e) =>
      e.hasAttribute("data-dragging")
    );
    await page.mouse.up();
    await g.arrived(2);
    g.release(1);
    await settled(2);
    await g.off();
    check(
      "edit lands mid-drag: the drag is still held afterwards",
      sent && stillHeld && same(heldRows, moved("5 Text alpha", 5)),
      `held ${stillHeld} ${blocksOf(heldRows)}`
    );
    check(
      "edit lands mid-drag: the typed Padding, then the move, both sent",
      ops.length === 2 && ops[0].op === "setStyle" && ops[1].op === "move",
      JSON.stringify(ops)
    );
    const text = await source("dirty-mid");
    check(
      "edit lands mid-drag: the Code view has both",
      order(text).startsWith("bravo alpha") &&
        /pt-\[24px\]">\s*alpha/.test(text),
      `${order(text)} / ${/<Text[^>]*>\s*alpha/.exec(text)?.[0]}`
    );
  },

  async dirtyFieldAfterDrop() {
    await fresh("dirty-after");
    await item("Text alpha").click();
    await page.getByLabel("Padding top", { exact: true }).fill("24");
    const g = await gate(page);
    await drag("Text alpha", "Text bravo");
    await g.arrived(1);
    g.release(0);
    await g.arrived(2);
    await sleep(2500);
    check(
      "edit queued ahead of a move: the moved order stays while the edit lands",
      same(await rows(), moved("5 Text alpha", 5)),
      blocksOf(await rows())
    );
    g.release(1);
    await settled(2);
    await g.off();
    const text = await source("dirty-after");
    check(
      "edit queued ahead of a move: both are applied",
      order(text).startsWith("bravo alpha") &&
        /pt-\[24px\]">\s*alpha/.test(text),
      `${order(text)} ${JSON.stringify(ops.map((o) => o.op))}`
    );
  },

  async inspectorFocus() {
    await fresh("inspector-focus");
    await item("Text alpha").click();
    await page
      .locator('[data-slot="canvas-inspector"]')
      .getByRole("button", { name: "Move down", exact: true })
      .click();
    await settled(1);
    check(
      "inspector Move down: the outline follows",
      same(await rows(), moved("5 Text alpha", 5)) &&
        (await selected()) === "Text alpha",
      blocksOf(await rows())
    );
    check(
      "inspector Move down: the outline takes no focus",
      !(await focus()).startsWith("row "),
      await focus()
    );
  },

  async focusToCanvas() {
    await fresh("focus-canvas");
    const g = await gate(page);
    await drag("Text alpha", "Text bravo");
    await g.arrived(1);
    const box = await page
      .locator('iframe[title="Template canvas"]')
      .boundingBox();
    await page.mouse.click(box.x + box.width - 30, box.y + 10);
    await sleep(500);
    const before = await focus();
    g.release(0);
    await settled(1);
    await g.off();
    check(
      "canvas clicked while a move is out: the outline does not take focus back",
      !(await focus()).startsWith("row "),
      `before ${before}, after ${await focus()}`
    );
  },

  async textEditOpen() {
    await fresh("text-edit");
    const editable = canvas.locator('[contenteditable="true"]');
    await inCanvas(() =>
      scenario.openEditor(canvas.locator("p", { hasText: "bravo" }).first())
    );
    await inCanvas(() => editable.waitFor({ timeout: 30_000 }));
    await sleep(500);
    await page.keyboard.press("End");
    await page.keyboard.type(" typed");
    await drag("Text charlie", "Button delta");
    await settled(1);
    await sleep(3000);
    const shown = await rows();
    const text = await source("text-edit");
    const moves = ops.filter((o) => o.op === "move").length;
    check(
      "drag while a text edit is open: the typed text is kept",
      text.includes("typed"),
      JSON.stringify(ops.map((o) => o.op))
    );
    const want = moves ? "delta charlie" : "charlie delta";
    check(
      "drag while a text edit is open: the rows and the Code view agree",
      order(text.replace(" typed", "")).endsWith(want) &&
        blocksOf(shown).endsWith(
          moves ? "Button delta | Text charlie" : "Text charlie | Button delta"
        ),
      `${moves} move(s); ${blocksOf(shown)}; ${order(text.replace(" typed", ""))}`
    );
    note(
      "drag while a text edit is open",
      moves
        ? "the text saved first and the move was applied"
        : "the text saved and the move was refused (the edit was still saving at the drop)"
    );
  },

  async leavePickUp() {
    await fresh("leave-pickup");
    const lifted = async () => {
      await item("Text alpha").click();
      await keys("Space", "ArrowDown");
      await sleep(500);
    };
    await lifted();
    check(
      "pick-up: the rows show the step",
      same(await rows(), moved("5 Text alpha", 5)),
      blocksOf(await rows())
    );
    const box = await page
      .locator('iframe[title="Template canvas"]')
      .boundingBox();
    await page.mouse.click(box.x + box.width - 30, box.y + 10);
    await sleep(1500);
    const canvasLost = same(await rows(), START);
    // Playwright's Firefox fires no blur on the page for a click into a frame; real Firefox is checked apart.
    if (ENGINE === "firefox" && !canvasLost) {
      note(
        "click into the canvas while picked up",
        "no blur reaches the page in this driver; see real Firefox"
      );
      await item("Text alpha").click();
      await sleep(500);
    } else {
      check(
        "click into the canvas while picked up: the row goes back",
        canvasLost,
        blocksOf(await rows())
      );
      check(
        "click into the canvas while picked up: the outline takes no focus back",
        !(await focus()).startsWith("row "),
        await focus()
      );
    }
    await lifted();
    await page.getByRole("button", { name: "Desktop", exact: true }).click();
    await sleep(1000);
    check(
      "click on a toolbar button while picked up: the row goes back",
      same(await rows(), START),
      blocksOf(await rows())
    );
    check(
      "click on a toolbar button while picked up: focus stays there",
      (await focus()).includes("Desktop"),
      await focus()
    );
    await lifted();
    await item("Text charlie").click();
    await keys("Enter");
    await sleep(500);
    check(
      "press on another row while picked up: the first goes back, no op",
      same(await rows(), START) && ops.length === 0,
      `${ops.length} ${blocksOf(await rows())}`
    );
    await keys("Escape");
    await sleep(500);
    await drag("Text alpha", "Text bravo");
    await settled(1);
    check(
      "dragging still works after the pick-ups",
      ops.length === 1 && same(await rows(), moved("5 Text alpha", 5)),
      `${ops.length} ${blocksOf(await rows())}`
    );
  },

  async staysUp() {
    await fresh("stays-up");
    await item("Text alpha").click();
    await keys("Space");
    const seen = [];
    for (const key of [
      "ArrowDown",
      "ArrowDown",
      "ArrowDown",
      "ArrowUp",
      "End",
      "Home",
    ]) {
      await keys(key);
      await sleep(400);
      seen.push(
        `${key}:${await tree().locator("[data-grabbed]").count()}@${(await rows()).findIndex((r) => r.endsWith("Text alpha"))}`
      );
    }
    check(
      "keyboard steps, Home and End: the row stays up through each",
      seen.every((s) => s.includes(":1@")),
      seen.join(" ")
    );
    await keys("Escape");
    check(
      "keyboard steps, Home and End: Escape puts it back, no op",
      same(await rows(), START) && ops.length === 0,
      blocksOf(await rows())
    );
  },

  async awayThenCanvas() {
    await fresh("away");
    // Playwright pretends every page has focus; a second window in front only blurs this one without that.
    if (ENGINE === "chromium") {
      const cdp = await ctx.newCDPSession(page);
      await cdp.send("Emulation.setFocusEmulationEnabled", { enabled: false });
    }
    await page.evaluate(() => {
      window.__away = 0;
      window.addEventListener("blur", () => window.__away++);
    });
    await item("Text alpha").click();
    await keys("Space", "ArrowDown");
    const other = await ctx.newPage();
    await other.goto("about:blank");
    await other.bringToFront();
    await sleep(1500);
    const away = await page.evaluate(() => window.__away);
    const upWhileAway = await tree().locator("[data-grabbed]").count();
    await page.bringToFront();
    const box = await page
      .locator('iframe[title="Template canvas"]')
      .boundingBox();
    await page.mouse.click(box.x + box.width - 30, box.y + 10);
    await sleep(1500);
    await other.close();
    const back = same(await rows(), START);
    if (away === 0) {
      note(
        "window left, then a click into the canvas",
        `this driver never blurred the window; rows back ${back}, ${await focus()}`
      );
    } else {
      check(
        "window left while picked up: the row stays up meanwhile",
        upWhileAway === 1,
        `${upWhileAway}, ${away} blur(s)`
      );
      check(
        "then a click straight into the canvas: the row goes back",
        back && ops.length === 0,
        `${blocksOf(await rows())} ${await focus()}`
      );
    }
  },

  async clickDisplaced() {
    await fresh("displaced");
    await item("Text alpha").click();
    await keys("Space", "ArrowDown");
    await sleep(500);
    await item("Text bravo").click();
    await sleep(800);
    note(
      "click on the row the pick-up displaced",
      `rows ${blocksOf(await rows()) === blocksOf(START) ? "back" : "not back"}, selected ${JSON.stringify(await selected())}, ${ops.length} op(s)`
    );
  },

  async slowReply() {
    await fresh("slow-reply");
    const late = async (route) => {
      const response = await scenario.routeFetch(route);
      await sleep(11_000);
      await route.fulfill({ response }).catch(() => {});
    };
    await page.route("**/editor/ops", late);
    await drag("Text alpha", "Text bravo");
    const held = blocksOf(await rows());
    await sleep(14_000);
    await page.unroute("**/editor/ops", late);
    const given = failures.filter((f) => f.startsWith("given up /ops"));
    failures = failures.filter((f) => !f.startsWith("given up /ops"));
    const said = await page
      .getByText(/Couldn't|timed out|not answer/i)
      .allInnerTexts();
    check(
      "a reply slower than the editor's 10 s: the request is given up and the rows go back (as before this change)",
      ops.length === 1 &&
        given.length === 1 &&
        same(await rows(), START) &&
        held.startsWith("Text bravo | Text alpha"),
      `held ${held.slice(0, 22)}; after ${blocksOf(await rows()).slice(0, 22)}; ${given[0]}; shown to the person: ${JSON.stringify(said)}`
    );
  },

  async typedSpace() {
    await fresh("typed-space");
    await item("Text alpha").click();
    await page.keyboard.type("text bravo", { delay: 60 });
    await sleep(800);
    check(
      "typing a name with a space: focus moves to it",
      (await focus()) === "row Text bravo" &&
        (await selected()) === "Text bravo",
      `${await focus()} / ${await selected()}`
    );
    check(
      "typing a name with a space: nothing is picked up",
      (await tree().locator("[data-grabbed]").count()) === 0
    );
    await keys("ArrowDown", "Enter", "Escape");
    check(
      "typing a name with a space: no op",
      ops.length === 0 && same(await rows(), START),
      blocksOf(await rows())
    );
  },

  async staleThenEdit() {
    await fresh("stale");
    let reads = 0;
    const down = (route) => {
      reads++;
      return route.abort();
    };
    await page.route("**/editor/tree*", down);
    let keeps = 0;
    const count = (r) => {
      if (r.url().includes("/keep")) keeps++;
    };
    page.on("request", count);
    const notice = page.getByText("Couldn't reload the template");
    await drag("Text alpha", "Text bravo");
    await notice.waitFor({ timeout: 30_000 }).catch(() => {});
    const saidAtFirst = await notice.isVisible();
    // The read after the move and its three retries, 1, 2 and 4 s apart.
    const t0 = Date.now();
    while (reads < 4 && Date.now() - t0 < 30_000) await sleep(500);
    await settled(1);
    check(
      "tree unreadable after a drop: the retries end",
      reads === 4,
      `${reads} reads`
    );
    check(
      "tree unreadable after a drop: the outline says it is inactive",
      (await tree().getAttribute("aria-disabled")) === "true",
      `aria-disabled ${await tree().getAttribute("aria-disabled")}`
    );
    check("tree unreadable after a drop: the notice says why", saidAtFirst);
    // The idle keep, 5 s after the move, answers while the tree is still unread.
    const t1 = Date.now();
    while (keeps < 1 && Date.now() - t1 < 30_000) await sleep(500);
    await sleep(1000);
    check(
      "tree unreadable after a drop: the notice stays once the draft has been kept",
      keeps >= 1 && (await notice.isVisible()),
      `shown ${await notice.isVisible()}, ${keeps} keep(s)`
    );
    page.off("request", count);
    check(
      "tree unreadable after a drop: the moved order stays",
      same(await rows(), moved("5 Text alpha", 5)),
      blocksOf(await rows())
    );
    await shot("stale");
    await page.unroute("**/editor/tree*", down);
    await inCanvas(() => canvas.getByRole("link", { name: "delta" }).click());
    await page
      .getByLabel("Link", { exact: true })
      .fill("https://wraps.dev/after");
    await page.getByLabel("Link", { exact: true }).press("Enter");
    await settled(2);
    check(
      "edit from the canvas after that: the outline is active again",
      (await tree().getAttribute("aria-disabled")) === null
    );
    const shown = blocksOf(await rows());
    const text = await source("stale");
    check(
      "edit from the canvas after that: the Code view has the move and the edit",
      order(text).startsWith("bravo alpha") &&
        text.includes('href="https://wraps.dev/after"'),
      `${order(text)} ${ops.map((o) => o.op)}`
    );
    check(
      "edit from the canvas after that: the outline reads as the Code view does",
      shown.startsWith("Text bravo | Text alpha"),
      shown
    );
  },

  async dirtyFieldOtherRow() {
    await fresh("dirty-other");
    await item("Text alpha").click();
    await page.getByLabel("Padding top", { exact: true }).fill("24");
    await drag("Text charlie", "Button delta");
    await settled(2);
    const text = await source("dirty-other");
    check(
      "typed Padding, then another row dragged: the Padding is on the block it was typed for",
      /pt-\[24px\]">\s*alpha/.test(text) &&
        (text.match(/pt-\[24px\]/g) ?? []).length === 1,
      /<Text[^>]*>\s*alpha/.exec(text)?.[0]
    );
    check(
      "typed Padding, then another row dragged: the other row moved",
      order(text).endsWith("delta charlie"),
      `${order(text)} ${ops.map((o) => o.op)}`
    );
  },

  async autoScroll() {
    await page.setViewportSize({ width: 1440, height: 760 });
    await fresh("auto-scroll");
    const scroller = () =>
      tree().evaluate((el) => {
        let pane = el;
        while (pane && getComputedStyle(pane).overflowY !== "auto")
          pane = pane.parentElement;
        const r = pane.getBoundingClientRect();
        return {
          top: pane.scrollTop,
          max: pane.scrollHeight - pane.clientHeight,
          y: r.y,
          bottom: r.bottom,
        };
      });
    const start = await scroller();
    await lift("Text alpha", start.bottom - 4);
    await sleep(2500);
    const after = await scroller();
    check(
      "drag near the panel's edge scrolls it",
      start.max > 0 && after.top > start.top,
      `${start.top} -> ${after.top} of ${start.max}`
    );
    await page.mouse.up();
    await settled(1);
    const view = await scroller();
    const row = await item("Text alpha").boundingBox();
    check(
      "drop after scrolling: one move, and the moved row is in view",
      ops.length === 1 &&
        row.y >= view.y - 1 &&
        row.y + row.height <= view.bottom + 1,
      `${ops.length} row ${Math.round(row.y)}-${Math.round(row.y + row.height)} panel ${Math.round(view.y)}-${Math.round(view.bottom)}`
    );
    await shot("auto-scroll");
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
