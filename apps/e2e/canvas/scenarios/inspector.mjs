// biome-ignore-all lint/suspicious/noBitwiseOperators: a PNG's CRC
// biome-ignore-all lint/suspicious/noAssignInExpressions: functions that run in the page, moved with the scenario as written
// The inspector: the style groups, alignment, columns and the lock while a text edit is open.
import { deflateSync } from "node:zlib";
import { runCases } from "../lib/cases.mjs";
import { check, note } from "../lib/checks.mjs";
import { openScenario } from "../lib/scenario.mjs";
import { createTemplate, templateSource } from "../lib/templates.mjs";
import { undo } from "../lib/undo.mjs";
import { watchWrites } from "../lib/writes.mjs";

// A solid 100x60 PNG, served to the canvas in place of a remote image.
function png(w, h) {
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xed_b8_83_20 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    let c = 0xff_ff_ff_ff;
    for (const byte of body) c = crcTable[(c ^ byte) & 0xff] ^ (c >>> 8);
    const out = Buffer.alloc(body.length + 8);
    out.writeUInt32BE(data.length, 0);
    body.copy(out, 4);
    out.writeUInt32BE((c ^ 0xff_ff_ff_ff) >>> 0, out.length - 4);
    return out;
  };
  const head = Buffer.alloc(13);
  head.writeUInt32BE(w, 0);
  head.writeUInt32BE(h, 4);
  head.set([8, 2, 0, 0, 0], 8);
  const row = Buffer.concat([Buffer.from([0]), Buffer.alloc(w * 3, 0x80)]);
  const pixels = Buffer.concat(Array.from({ length: h }, () => row));
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", head),
    chunk("IDAT", deflateSync(pixels)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

const scenario = await openScenario("inspector", {
  viewport: { width: 1440, height: 1000 },
});
const {
  base: BASE,
  slug: SLUG,
  engine: ENGINE,
  ctx,
  page,
  sleep: sleepy,
  shot,
} = scenario;
const IMAGE = png(100, 60);
await ctx.route("https://img.e2e.test/**", (route) =>
  route.fulfill({ status: 200, contentType: "image/png", body: IMAGE })
);
const ops = [];
const failures = [];
let keptRenders = 0;
const consoleErrors = [];
// Only ops are counted, so the wait after an Undo press lasts its full 30 s: a second undo request has that long to show.
const writes = watchWrites(page, {
  undo: false,
  onWrite: (r) => ops.push(scenario.postDataJSON(r)),
});
page.on("response", async (r) => {
  const url = r.url();
  if (url.includes("/editor/render") && r.status() === 404) {
    keptRenders++;
    return;
  }
  if (url.includes("/editor/") && r.status() >= 400) {
    const said = `${r.status()} ${new URL(url).pathname.split("/editor")[1]} ${(await r.text().catch(() => "")).slice(0, 300)}`;
    scenario.drafts.failUnlessLateKeep(r, () => {
      failures.push(said);
      console.log("HTTP", failures.at(-1));
    });
  }
});
page.on("console", (m) => {
  if (m.type() === "error" && !m.text().startsWith("[PostHog.js]"))
    consoleErrors.push(m.text().slice(0, 200));
});

await page.addInitScript(() => {
  if (window !== window.top) return;
  const heard = (window.__msgs = []);
  window.addEventListener(
    "message",
    (e) => {
      const d = e.data;
      if (typeof d?.type === "string" && d.type.startsWith("wraps-canvas:"))
        heard.push({ type: d.type.slice(13), nonce: d.nonce });
    },
    true
  );
});
let undoPresses = 0;
page.on("request", (r) => {
  if (
    r.method() === "POST" &&
    r.url().includes("/editor/drafts/") &&
    r.url().endsWith("/undo")
  )
    undoPresses++;
});
let lost = 0;
/** Set while a case needs its Undo history: a lost frame restarts the case instead of reloading the page. */
let restartOnLoss = false;
const canvas = page.locator('iframe[title="Template canvas"]');
/** The page-level diagnostic: moves the real mouse over the canvas and lists what the current document says back. */
async function aliveness() {
  const nonce = await canvas.evaluate(
    (f) => /var NONCE = "([^"]+)"/.exec(f.getAttribute("srcdoc") ?? "")?.[1]
  );
  const mark = await page.evaluate(() => window.__msgs.length);
  const box = await canvas.boundingBox();
  for (let y = 15; y < Math.min(box.height, 260); y += 20)
    await page.mouse.move(box.x + 50, box.y + y);
  await page.waitForTimeout(1500);
  const said = await page.evaluate(
    ([m, n]) =>
      window.__msgs
        .slice(m)
        .filter((x) => x.nonce === n)
        .map((x) => x.type),
    [mark, nonce]
  );
  await shot(`frame-lost-${lost}`);
  return `document ${String(nonce).slice(0, 8)} ${said.includes("hover") ? "ALIVE" : "SILENT"} (heard ${said.join(",") || "nothing"})`;
}
const frame = page.frameLocator('iframe[title="Template canvas"]');
const editable = frame.locator('[contenteditable="true"]');
/** A button of the inspector: the block's toolbar has buttons of the same names. */
const button = (name) =>
  page
    .locator('[data-slot="canvas-inspector"]')
    .getByRole("button", { name, exact: true });
const input = (label) => page.getByLabel(label, { exact: true });

let current = null;
/** A fresh template from a fixture, opened in the visual editor. */
async function fresh(kind, label) {
  reselect = null;
  current = await createTemplate(scenario, {
    fixtureName: `align-${kind}`,
    name: `Inspector ${label} ${kind} ${ENGINE} ${Date.now().toString(36)}`,
    subject: "Alignment",
  });
  await page.goto(`${BASE}/${SLUG}/emails/templates/${current}`, {
    timeout: 180_000,
  });
  await page.waitForTimeout(3000);
  if (page.url().includes("/onboarding"))
    throw new Error(`redirected to ${page.url()}`);
  await ready();
}

/** The frame answers a locator (Playwright's Firefox driver can lose a live srcdoc frame: reload then). */
async function ready() {
  for (let attempt = 0; attempt < 3; attempt++) {
    const answered = await frame
      .getByText("Padded text")
      .first()
      .waitFor({ timeout: attempt === 0 ? 120_000 : 30_000 })
      .then(
        () => true,
        () => false
      );
    if (answered) {
      await sleepy(2000);
      return;
    }
    console.log(
      `RELOAD ${ENGINE}: the frame did not answer (attempt ${attempt + 1})`
    );
    scenario.reloads.push(`${current} did not answer`);
    await page.reload({ timeout: 180_000 });
  }
  throw new Error("the canvas never answered");
}

const { settled } = writes;

/** Does `action`, then waits for its write and the render after it. Returns the writes it sent. */
async function writing(action) {
  const before = writes.sent;
  const opsBefore = ops.length;
  await action();
  const t0 = Date.now();
  while (writes.sent === before && Date.now() - t0 < 30_000) await sleepy(100);
  await settled();
  return ops.slice(opsBefore);
}

/** Selects again after a reload. */
let reselect = null;
/**
 * Playwright's Firefox driver can lose a srcdoc frame that is alive: every frame locator call then hangs. A reload
 * gives it a new frame. Logged each time.
 */
async function ensureFrame() {
  const answered = await Promise.race([
    frame
      .locator("body")
      .count()
      .then(
        () => true,
        () => false
      ),
    new Promise((r) => setTimeout(() => r(false), scenario.frameReadMs)),
  ]);
  if (answered) return;
  lost++;
  const alive = await aliveness();
  if (restartOnLoss) {
    note("frame lost, case restarted", `${alive}, template ${current}`);
    throw new Error("frame lost before the press (contentFrame)");
  }
  note("frame lost, page reloaded", `${alive}, template ${current}`);
  scenario.reloads.push(`${current}: ${alive}`);
  await page.reload({ timeout: 180_000 });
  await ready();
  if (reselect) await reselect();
}
async function select(locator, title, options) {
  reselect = async () => {
    await locator.click(options);
    await page
      .locator("h2", { hasText: new RegExp(`^${title}$`, "i") })
      .waitFor({ timeout: 30_000 });
  };
  await ensureFrame();
  await locator.click(options);
  await page
    .locator("h2", { hasText: new RegExp(`^${title}$`, "i") })
    .waitFor({ timeout: 30_000 });
}
const text = () => frame.locator("p", { hasText: "Padded text" }).first();
const sectionButton = () => frame.locator("a", { hasText: "Section button" });
const columnButton = () => frame.locator("a", { hasText: "Column button" });
const columnImage = () => frame.getByAltText("column image");
const containerImage = () => frame.getByAltText("container image");
const firstCell = () =>
  frame.locator("td[data-node-id]", { has: columnButton() }).first();
/** Selects the first Column by pressing beside what it holds. */
async function selectColumn() {
  const box = await firstCell().boundingBox();
  await select(firstCell(), "Column", {
    position: { x: box.width - 6, y: box.height / 2 },
  });
}

const computed = async (locator, ...names) => {
  await ensureFrame();
  return locator.evaluate((el, keys) => {
    const style = getComputedStyle(el);
    return Object.fromEntries(keys.map((k) => [k, style.getPropertyValue(k)]));
  }, names);
};

/** Where the block is in the box it should sit in: the nearest block around it, and that box's content box. */
const measure = async (locator) => {
  await ensureFrame();
  return locator.evaluate((el) => {
    const box = el.parentElement.closest("[data-node-id]");
    const style = getComputedStyle(box);
    const b = box.getBoundingClientRect();
    const e = el.getBoundingClientRect();
    const px = (name) => Number.parseFloat(style.getPropertyValue(name)) || 0;
    return {
      own: el.hasAttribute("data-node-id"),
      tag: box.tagName,
      width: e.width,
      left: e.left,
      right: e.right,
      centre: e.left + e.width / 2,
      boxWidth: b.width,
      boxCentre: b.left + b.width / 2,
      contentLeft: b.left + px("border-left-width") + px("padding-left"),
      contentRight: b.right - px("border-right-width") - px("padding-right"),
    };
  });
};
const n = (value) => Math.round(value * 10) / 10;

const codeSource = (label) => templateSource(scenario, current, label);
async function backToVisual() {
  await page.getByRole("tab", { name: "Visual" }).click();
  await ready();
}

/** Center, then Left and Right, each measured in the preview. */
/** Every write sent so far has its answer. Page-level only: safe with a lost frame. */
async function answeredWrites(sentBefore) {
  const t0 = Date.now();
  while (writes.sent === sentBefore && Date.now() - t0 < 30_000)
    await sleepy(100);
  while (writes.done < writes.sent && Date.now() - t0 < 60_000)
    await sleepy(200);
}
/** Presses `press`, then Undo, with nothing in the canvas in between. Returns what was sent. */
async function pressThenUndo(press) {
  restartOnLoss = false;
  const opsBefore = ops.length;
  const undosBefore = undoPresses;
  let before = writes.sent;
  await press();
  await answeredWrites(before);
  before = writes.sent;
  await undo(scenario);
  await answeredWrites(before);
  await sleepy(1500);
  return { ops: ops.slice(opsBefore), undos: undoPresses - undosBefore };
}

async function alignCase(kind, name, { block, choose, hint, columnUndo }) {
  const label = `${kind} ${name}`;
  await fresh(kind, name.replaceAll(" ", "-"));
  restartOnLoss = !!columnUndo;
  await choose();
  const before = await measure(block());
  check(
    `${label}: not centred before the press, and narrower than its box`,
    before.own &&
      Math.abs(before.centre - before.boxCentre) > 2 &&
      before.width < before.boxWidth - 10,
    JSON.stringify({
      centre: n(before.centre),
      boxCentre: n(before.boxCentre),
      width: n(before.width),
      box: `${before.tag} ${n(before.boxWidth)}`,
    })
  );
  if (hint) {
    check(
      `${label}: says "${hint}"`,
      await page.getByText(hint, { exact: true }).isVisible()
    );
  }
  if (columnUndo) {
    // The frame is measured before the press and after the Code view, never between the press and Undo.
    await ensureFrame();
    const undo = await pressThenUndo(() => button("Align center").click());
    check(
      `${label}: the one request holds both margins and the Column's align`,
      undo.ops.length === 1 && undo.ops[0].ops.length === 3,
      JSON.stringify(
        undo.ops
          .flatMap((b) => b.ops)
          .map((o) => `${o.op} ${o.key ?? o.name}=${o.value}`)
      )
    );
    check(
      `${label}: one Undo press sends one undo request`,
      undo.undos === 1,
      `${undo.undos}`
    );
    const source = await codeSource(
      `${kind}-${name.replaceAll(" ", "-")}-undo`
    );
    const left = {
      marginLeft: /marginLeft/.test(source),
      marginRight: /marginRight/.test(source),
      align: /<Column[^>]*\salign=/.test(source),
    };
    check(
      `${label}: after one Undo the Code view has no marginLeft, marginRight or Column align`,
      source.includes("column image") &&
        !left.marginLeft &&
        !left.marginRight &&
        !left.align,
      JSON.stringify(left)
    );
    await backToVisual();
    const undone = await measure(block());
    check(
      `${label}: after the Undo the image renders where it was`,
      Math.abs(undone.left - before.left) <= 2,
      `left ${n(undone.left)} was ${n(before.left)}`
    );
    await choose();
  }
  const sent = await writing(() => button("Align center").click());
  const centred = await measure(block());
  check(
    `${label}: Center centres it`,
    Math.abs(centred.centre - centred.boxCentre) <= 2,
    `centre ${n(centred.centre)} box ${n(centred.boxCentre)}`
  );
  check(
    `${label}: Center shows pressed, one request`,
    (await button("Align center").getAttribute("aria-pressed")) === "true" &&
      sent.length === 1,
    JSON.stringify(
      sent[0]?.ops.map((o) => `${o.op} ${o.key ?? o.name}=${o.value}`)
    )
  );
  await shot(`${label.replaceAll(" ", "-")}-center`);
  await writing(() => button("Align left").click());
  const l = await measure(block());
  check(
    `${label}: Left sits flush with its box's left edge`,
    Math.abs(l.left - l.contentLeft) <= 2,
    `left ${n(l.left)} content ${n(l.contentLeft)}`
  );
  await writing(() => button("Align right").click());
  const r = await measure(block());
  check(
    `${label}: Right sits flush with its box's right edge`,
    Math.abs(r.right - r.contentRight) <= 2,
    `right ${n(r.right)} content ${n(r.contentRight)}`
  );
  if (columnUndo) {
    const source = await codeSource(
      `${kind}-${name.replaceAll(" ", "-")}-right`
    );
    check(
      `${label}: after Right the Code view holds both margins and the Column's align`,
      /marginLeft/.test(source) &&
        /marginRight/.test(source) &&
        /<Column[^>]*\salign="right"/.test(source)
    );
  }
}

async function styleCase(kind) {
  await fresh(kind, "styles");
  await select(text(), "Text");
  if (!(await input("Padding top").isVisible()))
    await button("Split sides: padding").click();
  let sent = await writing(async () => {
    await input("Padding top").fill("24");
    await input("Padding top").press("Enter");
  });
  let c = await computed(text(), "padding-top");
  check(
    `${kind} styles: Padding top 24 renders, one request`,
    c["padding-top"] === "24px" &&
      sent.length === 1 &&
      (await input("Padding top").inputValue()) === "24px",
    `${c["padding-top"]} ${sent.length}`
  );

  sent = await writing(async () => {
    await page.getByRole("combobox", { name: "Weight" }).click();
    await page.getByRole("option", { name: "Semibold" }).click();
  });
  c = await computed(text(), "font-weight");
  check(
    `${kind} styles: Weight Semibold renders`,
    c["font-weight"] === "600" &&
      sent.length === 1 &&
      (
        await page.getByRole("combobox", { name: "Weight" }).innerText()
      ).trim() === "Semibold",
    c["font-weight"]
  );

  await button("Background").click();
  sent = await writing(() => input("Background colour").fill("#ffeeaa"));
  c = await computed(text(), "background-color");
  check(
    `${kind} styles: Background colour renders`,
    c["background-color"] === "rgb(255, 238, 170)" && sent.length === 1,
    c["background-color"]
  );

  await button("Border").click();
  sent = await writing(async () => {
    await input("Border width").fill("2");
    await input("Border width").press("Enter");
  });
  c = await computed(text(), "border-top-width", "border-top-style");
  check(
    `${kind} styles: Border width 2 draws a solid border`,
    c["border-top-width"] === "2px" &&
      c["border-top-style"] === "solid" &&
      sent.length === 1 &&
      sent[0].ops.length === 2,
    JSON.stringify(c)
  );

  await button("Size").click();
  const wide = (await text().boundingBox()).width;
  sent = await writing(async () => {
    await input("Max width").fill("400");
    await input("Max width").press("Enter");
  });
  c = await computed(text(), "max-width");
  const narrow = (await text().boundingBox()).width;
  check(
    `${kind} styles: Max width 400px renders`,
    c["max-width"] === "400px" &&
      narrow < wide &&
      narrow <= 410 &&
      sent.length === 1,
    `${c["max-width"]} width ${n(wide)} -> ${n(narrow)}`
  );
  // Leaving the fields sends nothing more.
  const total = ops.length;
  await page.locator("h2").first().click();
  await sleepy(1500);
  check(
    `${kind} styles: leaving the fields sends nothing more`,
    ops.length === total
  );
  await shot(`${kind}-styles`);
  const source = await codeSource(`${kind}-styles`);
  const padded =
    kind === "tailwind"
      ? /pt-\[24px\]/.test(source)
      : /paddingTop: "24px"/.test(source);
  check(
    `${kind} styles: the Code view holds ${kind === "tailwind" ? "pt-[24px]" : "an inline paddingTop"}`,
    padded
  );
}

async function borderUndoCase(kind) {
  await fresh(kind, "border-undo");
  restartOnLoss = true;
  await select(text(), "Text");
  await button("Border").click();
  await ensureFrame();
  const undo = await pressThenUndo(async () => {
    await input("Border width").fill("2");
    await input("Border width").press("Enter");
  });
  check(
    `${kind} border: the width and the style go in one request, and one Undo press sends one undo`,
    undo.ops.length === 1 &&
      undo.ops[0].ops.map((o) => o.key).join() === "borderWidth,borderStyle" &&
      undo.undos === 1,
    `${undo.ops.length} requests, ${undo.undos} undo`
  );
  const source = await codeSource(`${kind}-border-undo`);
  const left = {
    borderWidth: /borderWidth|border-\[2px\]/.test(source),
    borderStyle: /borderStyle/.test(source),
  };
  check(
    `${kind} border: one Undo takes back the width and the style from the Code view`,
    source.includes("Padded text") && !left.borderWidth && !left.borderStyle,
    JSON.stringify(left)
  );
  await backToVisual();
  const after = await computed(text(), "border-top-style");
  check(
    `${kind} border: the render has no border afterwards`,
    after["border-top-style"] === "none",
    after["border-top-style"]
  );
}

const cellWidths = async () => {
  await ensureFrame();
  return columnButton().evaluate((el) =>
    [...el.closest("tr").children]
      .filter((td) => td.tagName === "TD")
      .map((td) => Math.round(td.getBoundingClientRect().width))
  );
};

async function columnsCase(kind) {
  await fresh(kind, "columns");
  await selectColumn();
  const two = await cellWidths();
  await writing(() => button("3 columns").click());
  const three = await cellWidths();
  check(
    `${kind} columns: 2 to 3 renders three cells`,
    two.length === 2 && three.length === 3,
    `${two} -> ${three}`
  );
  await writing(async () => {
    await input("Column 1 width").fill("60");
    await input("Column 1 width").press("Enter");
  });
  const resized = await cellWidths();
  check(
    `${kind} columns: a width edit changes the cells' widths`,
    resized.length === 3 &&
      resized[0] > three[0] + 20 &&
      resized[1] < three[1] - 20,
    `${three} -> ${resized}`
  );
  await shot(`${kind}-columns`);
}

async function lockCase(kind) {
  await fresh(kind, "lock");
  await select(text(), "Text");
  const opsBefore = ops.length;
  await scenario.openEditor(text());
  await editable.waitFor({ timeout: 30_000 });
  await page.keyboard.press("Control+End");
  await page.keyboard.type(" typed");
  const padding = () => input(kind === "tailwind" ? "Padding top" : "Padding");
  await padding().scrollIntoViewIfNeeded();
  const locked = await padding().isDisabled();
  const said = await page
    .getByText("Finish the text edit to use these controls.")
    .isVisible();
  check(
    `${kind} lock: the Padding field is disabled and says why while the text edit is open`,
    locked && said,
    `disabled ${locked} copy ${said}`
  );
  await shot(`${kind}-locked`);
  const box = await padding().boundingBox();
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  await editable
    .waitFor({ state: "detached", timeout: 30_000 })
    .catch(() => {});
  await settled();
  const sent = ops.slice(opsBefore).flatMap((b) => b.ops);
  const after = {
    sent: sent.map((o) => o.op),
    editors: await editable.count(),
    text: await text().innerText(),
    unlocked: await padding().isEnabled(),
  };
  check(
    `${kind} lock: a press on the disabled field saves the text (one setInline) and closes the island`,
    after.sent.join() === "setInline" &&
      after.editors === 0 &&
      after.text.includes("typed") &&
      after.unlocked,
    JSON.stringify(after)
  );
}

/** Holds matching requests back, so the next action lands while one is in flight. */
async function delayed(pattern, ms, run) {
  const handler = async (route) => {
    await new Promise((r) => setTimeout(r, ms));
    await route.continue();
  };
  await page.route(pattern, handler);
  try {
    await run();
  } finally {
    await page.unroute(pattern, handler);
  }
}
const OPS = /\/editor\/ops(\?|$)/;
const INLINE = /\/editor\/inline/;
const sentSince = (from) =>
  ops
    .slice(from)
    .flatMap((b) => b.ops)
    .map((o) => `${o.op} ${o.key ?? o.name ?? ""}=${o.value ?? ""}`);
async function waitSent(count) {
  const t0 = Date.now();
  while (ops.length < count && Date.now() - t0 < 30_000) await sleepy(100);
  await settled();
}
const focused = () =>
  page.evaluate(() => {
    const a = document.activeElement;
    if (!a || a === document.body) return "body";
    const label = a.id
      ? document.querySelector(`label[for="${CSS.escape(a.id)}"]`)?.textContent
      : null;
    return `${a.tagName.toLowerCase()} "${label ?? a.getAttribute("aria-label") ?? a.getAttribute("title") ?? a.textContent?.trim().slice(0, 30) ?? ""}"`;
  });
const typeInto = async (label, value, key) => {
  await input(label).fill(value);
  await input(label).press(key);
};

async function switchCase() {
  await fresh("plain", "switch");
  await select(sectionButton(), "Button");
  const from = ops.length;
  await input("Padding").fill("24");
  await text().click();
  await page.locator("h2", { hasText: /^Text$/i }).waitFor();
  await waitSent(from + 1);
  const first = await computed(sectionButton(), "padding-top");
  const second = await computed(text(), "padding-top");
  check(
    "A: clicking another block commits the typed Padding to the first block only, in one edit",
    first["padding-top"] === "24px" &&
      second["padding-top"] === "0px" &&
      ops.length === from + 1,
    `button ${first["padding-top"]} text ${second["padding-top"]} ${JSON.stringify(sentSince(from))}`
  );
}

async function inFlightAlignedImageCase() {
  await fresh("plain", "inflight-image");
  await select(containerImage(), "Image");
  await button("Split sides: margin").click();
  await writing(() => typeInto("Margin left", "10", "Enter"));
  await writing(() => typeInto("Margin right", "10", "Enter"));
  const from = ops.length;
  await delayed(OPS, 1500, async () => {
    await button("Align center").click();
    await input("Margin left").click();
    await waitSent(from + 1);
  });
  const shown = await input("Margin left").inputValue();
  await input("Margin left").press("Tab");
  await sleepy(3000);
  await settled();
  const m = await measure(containerImage());
  check(
    "B1: a focused untouched Margin takes the align's value, sends nothing on blur, and the image stays centred",
    ops.length === from + 1 &&
      shown === "auto" &&
      Math.abs(m.centre - m.boxCentre) <= 2,
    `shown ${shown} centre ${n(m.centre)} box ${n(m.boxCentre)} ${JSON.stringify(sentSince(from))}`
  );
  await shot("b1");
}

async function inFlightPaddingCase() {
  await fresh("plain", "inflight-padding");
  await select(sectionButton(), "Button");
  await writing(() => typeInto("Padding", "8", "Enter"));
  const from = ops.length;
  await delayed(OPS, 1500, async () => {
    await typeInto("Padding", "24", "Enter");
    await typeInto("Padding", "8", "Tab");
    await waitSent(from + 2);
  });
  const c = await computed(sectionButton(), "padding-top");
  check(
    "B2: 24 then 8 while the first is in flight sends both and ends at 8px",
    ops.length === from + 2 &&
      c["padding-top"] === "8px" &&
      (await input("Padding").inputValue()) === "8px",
    `${c["padding-top"]} field ${await input("Padding").inputValue()} ${JSON.stringify(sentSince(from))}`
  );

  await select(text(), "Text");
  await writing(() => button("Align left").click());
  const start = ops.length;
  await delayed(OPS, 1500, async () => {
    await button("Align center").click();
    await button("Align center").click({ force: true });
    await button("Align left").click();
    await waitSent(start + 2);
  });
  const t = await computed(text(), "text-align");
  check(
    "B2: Center, Center again, then Left in flight sends two edits and ends left-aligned",
    ops.length === start + 2 &&
      t["text-align"] === "left" &&
      (await button("Align left").getAttribute("aria-pressed")) === "true",
    `${t["text-align"]} ${JSON.stringify(sentSince(start))}`
  );
}

async function inFlightMarginCase() {
  await fresh("plain", "inflight-margin");
  await select(containerImage(), "Image");
  const from = ops.length;
  await delayed(OPS, 2000, async () => {
    await button("Align center").click();
    await input("Margin").click();
    await page.keyboard.type("10");
    await waitSent(from + 1);
  });
  const kept =
    (await input("Margin").count()) === 1
      ? await input("Margin").inputValue()
      : null;
  const at = await focused();
  check(
    "B3: the one Margin field and its typed 10 stay when the align lands",
    kept === "10" && ops.length === from + 1,
    `value ${kept} focus ${at}`
  );
  await shot("b3");
  await writing(() => input("Margin").press("Tab"));
  check(
    "B3: leaving it then sends the typed value",
    sentSince(from + 1).join() === "setStyle margin=10px",
    JSON.stringify(sentSince(from + 1))
  );
}

async function keyboardWidthCase(how) {
  await fresh("plain", `width-${how}`);
  await selectColumn();
  const from = ops.length;
  await input("Column 1 width").fill("60");
  await delayed(OPS, 1500, async () => {
    if (how === "tab") await input("Column 1 width").press("Tab");
    else await input("Column 2 width").click();
    await waitSent(from + 1);
  });
  const at = await focused();
  await page.keyboard.type("30");
  const typed = await input("Column 2 width").inputValue();
  // Counted now: a later frame check can reload the page, and a reload blurs the field, which commits it.
  const sentAfterTyping = ops.slice(from);
  check(
    `C (${how}): focus is in Column 2 width after the edit lands`,
    at === `input "Column 2 width"`,
    `focus ${at}`
  );
  // Tab selects the field's text, so typing replaces it; after a click it may also land in the text.
  check(
    `C (${how}): typing straight away lands in Column 2 width`,
    typed === "30",
    `value ${typed}`
  );
  check(
    `C (${how}): the selection stays on the Column`,
    (await page.locator("h2").first().innerText()).trim().toLowerCase() ===
      "column",
    await page.locator("h2").first().innerText()
  );
  await shot(`c-${how}`);
  const widths = await cellWidths();
  check(
    `C (${how}): the widths become 60/40 in one edit`,
    sentAfterTyping.length === 1 &&
      widths.length === 2 &&
      widths[0] > widths[1] * 1.3,
    `${widths} ${JSON.stringify(sentAfterTyping.map((b) => b.ops))}`
  );
  const marked = await frame
    .locator("[data-wraps-canvas-selected]")
    .evaluate((el) => ({
      tag: el.tagName,
      first: el === el.parentElement.firstElementChild,
      text: el.textContent.trim(),
    }));
  check(
    `C (${how}): the canvas highlight stays on that Column`,
    marked.tag === "TD" && marked.first && marked.text === "Column button",
    JSON.stringify(marked)
  );
}

/** A text edit whose read is slow, with `before` run while it is pending. */
async function lockStarting(kind, before, after) {
  await fresh("plain", `lock-${kind}`);
  await select(text(), "Text");
  await delayed(INLINE, 4000, async () => {
    await scenario.openEditor(text());
    await before();
    await editable.waitFor({ timeout: 30_000 }).catch(() => {});
    await after();
  });
}

async function selectPopupCase() {
  const from = ops.length;
  const option = page.getByRole("option", { name: "Semibold" });
  let openBefore = false;
  await lockStarting(
    "weight",
    async () => {
      await page.getByRole("combobox", { name: "Weight" }).click();
      openBefore = await option.waitFor({ timeout: 2000 }).then(
        async () => (await editable.count()) === 0,
        () => false
      );
    },
    async () => {
      await sleepy(500);
      const open = await option.isVisible();
      const opened = await editable.count();
      if (open) await option.click({ timeout: 3000 }).catch(() => {});
      await sleepy(2000);
      const state = {
        openBefore,
        openAtEditor: open,
        editor: opened,
        stillOpen: await option.isVisible().catch(() => false),
        weight: (
          await page.getByRole("combobox", { name: "Weight" }).innerText()
        ).trim(),
        ops: ops.length - from,
      };
      check(
        "D (Weight): a pick as the lock starts sends no edit, shows the old value and closes",
        state.editor === 1 &&
          state.ops === 0 &&
          state.weight !== "Semibold" &&
          !state.stillOpen,
        JSON.stringify(state)
      );
      await shot("d-weight");
      await editable.click();
      await page.keyboard.press("Escape");
      await sleepy(2000);
      check(
        "D (Weight): the inspector unlocks when the text edit ends",
        await page.getByRole("combobox", { name: "Weight" }).isEnabled()
      );
    }
  );
}

async function menuPopupCase() {
  const from = ops.length;
  const item = page.getByRole("menuitem").first();
  let openBefore = false;
  await lockStarting(
    "insert",
    async () => {
      await button("Insert below").click();
      openBefore = await item.waitFor({ timeout: 2000 }).then(
        async () => (await editable.count()) === 0,
        () => false
      );
    },
    async () => {
      await sleepy(500);
      const open = await item.isVisible();
      const opened = await editable.count();
      if (open) await item.click({ timeout: 3000 }).catch(() => {});
      await sleepy(2000);
      const state = {
        openBefore,
        openAtEditor: open,
        editor: opened,
        stillOpen: await item.isVisible().catch(() => false),
        ops: ops.length - from,
      };
      check(
        "D (Insert below): a pick as the lock starts sends no edit and closes the menu",
        state.editor === 1 && state.ops === 0 && !state.stillOpen,
        JSON.stringify(state)
      );
      await shot("d-insert");
      await editable.click();
      await page.keyboard.press("Escape");
      await sleepy(2000);
      check(
        "D (Insert below): the inspector unlocks when the text edit ends",
        await button("Insert below").isEnabled()
      );
    }
  );
}

/** The native picker can't be driven headless: its `change` is sent by hand. */
async function colourPickCase() {
  const from = ops.length;
  const swatch = () => input("Text colour");
  await lockStarting(
    "colour",
    () => swatch().focus(),
    async () => {
      const opened = await editable.count();
      const locked = await swatch().isDisabled();
      await swatch().evaluate((el) => {
        el.value = "#ff0000";
        el.dispatchEvent(new Event("change", { bubbles: true }));
      });
      await sleepy(1500);
      await editable.click();
      await page.keyboard.press("Escape");
      await sleepy(2000);
      const state = {
        editor: opened,
        locked,
        swatch: await swatch().inputValue(),
        ops: ops.length - from,
        color: (await computed(text(), "color")).color,
      };
      check(
        "E: a colour picked as the lock starts sends no edit and the swatch goes back",
        state.editor === 1 &&
          state.locked &&
          state.ops === 0 &&
          state.swatch === "#000000",
        JSON.stringify(state)
      );
      await shot("e-colour");
    }
  );
}

async function typingCase() {
  const from = ops.length;
  let during = null;
  await lockStarting(
    "typing",
    async () => {
      await input("Padding").click();
      await page.keyboard.type("24");
      during = await input("Padding").inputValue();
    },
    async () => {
      await sleepy(2000);
      const state = {
        typed: during,
        editor: await editable.count(),
        field: await input("Padding").inputValue(),
        focus: await focused(),
        ops: sentSince(from),
        notice: await page.getByText(/Finish the text edit first/).count(),
      };
      // Recorded, not judged: dropping the typed text with a notice is accepted.
      check(
        "F (recorded): typing as the lock starts",
        true,
        JSON.stringify(state)
      );
      await shot("f-typing");
    }
  );
}

const cases = [];
for (const kind of ["tailwind", "plain"]) {
  cases.push(
    [`${kind} styles`, () => styleCase(kind)],
    [`${kind} border-undo`, () => borderUndoCase(kind)],
    [
      `${kind} button-section`,
      () =>
        alignCase(kind, "Button in a Section", {
          block: sectionButton,
          choose: () => select(sectionButton(), "Button"),
          hint: "Aligns everything in this section.",
        }),
    ],
    [
      `${kind} button-column`,
      () =>
        alignCase(kind, "Button in a Column", {
          block: columnButton,
          choose: () => select(columnButton(), "Button"),
          hint: "Aligns everything in this column.",
        }),
    ],
    [
      `${kind} img-column`,
      () =>
        alignCase(kind, "Img in a Column", {
          block: columnImage,
          choose: () => select(columnImage(), "Image"),
          columnUndo: true,
        }),
    ],
    [
      `${kind} img-container`,
      () =>
        alignCase(kind, "Img in the Container", {
          block: containerImage,
          choose: () => select(containerImage(), "Image"),
        }),
    ],
    [
      `${kind} column`,
      () =>
        alignCase(kind, "Column holding a Button", {
          block: columnButton,
          choose: selectColumn,
        }),
    ],
    [`${kind} columns`, () => columnsCase(kind)],
    [`${kind} lock`, () => lockCase(kind)]
  );
}

cases.push(
  [
    "A block-switch",
    ENGINE === "firefox"
      ? async () =>
          note(
            "A: NOT TESTABLE in this engine",
            "Playwright's Firefox fires no blur on the parent when the canvas frame is clicked, so nothing can commit; run in real Firefox"
          )
      : switchCase,
  ],
  ["B1 image-margin", inFlightAlignedImageCase],
  ["B2 padding-align", inFlightPaddingCase],
  ["B3 margin-field", inFlightMarginCase],
  ["C width-tab", () => keyboardWidthCase("tab")],
  ["C width-click", () => keyboardWidthCase("click")],
  ["D weight", selectPopupCase],
  ["D insert", menuPopupCase],
  ["E colour", colourPickCase],
  ["F typing", typingCase]
);

await runCases(scenario, cases, {
  attempt: () => {
    const lostBefore = lost;
    restartOnLoss = false;
    return (e) => lost > lostBefore || /contentFrame/.test(e.message);
  },
});
// Each such 404 also logs one failed resource load.
let allowed = keptRenders;
const unexpected = consoleErrors.filter(
  (e) => !(/status of 404/.test(e) && allowed-- > 0)
);
if (keptRenders)
  note(
    "renders of a just-kept draft that answered 404 and were sent again",
    `${keptRenders}`
  );
check(
  "no console errors",
  unexpected.length === 0,
  unexpected.slice(0, 3).join(" | ")
);
await scenario.drafts.judged();
check(
  "no failed editor requests",
  failures.length === 0,
  failures.slice(0, 3).join(" | ")
);
await scenario.finish({ failures });
