// biome-ignore-all lint/suspicious/noAssignInExpressions: functions that run in the page, moved with the scenario as written
// biome-ignore-all lint/style/useTemplate: moved with the scenario as written
// biome-ignore-all lint/style/noDoneCallback: not a test runner callback
// Rich-text editing in the canvas, as one flow: typing and marks, paste, refused and conflicting commits, the Code view.
import { writeFileSync } from "node:fs";
import { check } from "../lib/checks.mjs";
import { openScenario } from "../lib/scenario.mjs";
import { postTemplate } from "../lib/templates.mjs";

const scenario = await openScenario("rich-text", {
  viewport: { width: 1440, height: 1000 },
});
const { base: BASE, slug: SLUG, engine: ENGINE, ctx, page, shot } = scenario;
// Trace: frame messages the dashboard receives, and the notices it shows, with times.
await page.addInitScript(() => {
  if (window !== window.top) return;
  const t0 = Date.now();
  const trace = (window.__trace = []);
  window.__t0 = t0;
  window.addEventListener(
    "message",
    (e) => {
      const d = e.data;
      if (
        !(d && typeof d.type === "string" && d.type.startsWith("wraps-canvas:"))
      )
        return;
      const n = String(d.nonce ?? "").slice(0, 8);
      if (d.type === "wraps-canvas:height") {
        // Proof the document's canvas script is alive: its first height, and the latest, per nonce.
        const h = (window.__heights ??= {});
        if (!h[n]) trace.push(`${Date.now() - t0} alive ${n}`);
        h[n] = Date.now() - t0;
        return;
      }
      // Hovers too: proof the frame answers input (the Firefox lost-frame diagnostic).
      trace.push(
        `${Date.now() - t0} msg ${d.type.slice(13)} ${d.id ?? ""} [${n}]`
      );
    },
    true
  );
  let last = "";
  const watch = () => {
    const m =
      /Wait for the preview to update|Your last text edit wasn't saved|The text editor couldn't[^.]*|This block can't[^.]*/.exec(
        document.body?.innerText ?? ""
      );
    const now = m ? m[0] : "";
    if (now !== last) {
      trace.push(`${Date.now() - t0} notice ${now || "(none)"}`);
      last = now;
    }
  };
  setInterval(watch, 100);
  let frames = 0;
  setInterval(() => {
    const f = document.querySelector('iframe[title="Template canvas"]');
    const n = f
      ? (/var NONCE = "([^"]{8})/.exec(f.getAttribute("srcdoc") || "") || [])[1]
      : null;
    if (n && n !== window.__lastNonce) {
      window.__lastNonce = n;
      frames++;
      trace.push(`${Date.now() - t0} srcdoc ${n}`);
      f.addEventListener(
        "load",
        () => trace.push(`${Date.now() - t0} load ${n}`),
        { once: true }
      );
    }
  }, 20);
});
async function frameDiag() {
  console.log(
    "FRAMES",
    JSON.stringify(
      page.frames().map((f) => [f.url().slice(0, 40), f.isDetached()])
    )
  );
  console.log(
    "HEIGHTS (last height message per nonce, ms):",
    JSON.stringify(
      await page
        .evaluate(() => ({
          now: Date.now() - window.__t0,
          heights: window.__heights,
        }))
        .catch(() => null)
    )
  );
  for (const f of page.frames().slice(1)) {
    const r = await Promise.race([
      f
        .evaluate(() => document.body.innerText.slice(0, 80))
        .then(
          (t) => `ok: ${t}`,
          (e) => `err: ${e.message.slice(0, 120)}`
        ),
      new Promise((res) => setTimeout(() => res("evaluate hung 5s"), 5000)),
    ]);
    console.log("FRAME EVAL", f.url().slice(0, 30), r);
  }
}
const dumpTrace = async (label, n = 30) => {
  const t = await page
    .evaluate(() => window.__trace.slice(-60))
    .catch(() => []);
  console.log(`TRACE ${label}:\n  ` + t.slice(-n).join("\n  "));
};
page.on("request", (r) => {
  if (r.url().includes("/editor/"))
    page
      .evaluate(
        (u) => window.__trace?.push(`req ${u}`),
        new URL(r.url()).pathname.split("/editor")[1] +
          (r.url().includes("inline") ? "" : "")
      )
      .catch(() => {});
});

const ops = [];
const inlines = [];
const islandResponses = [];
let renderReqs = 0;
page.on("request", (r) => {
  if (r.url().includes("/editor/ops") && r.method() === "POST")
    ops.push(scenario.postDataJSON(r));
  if (r.url().includes("/editor/inline")) inlines.push(r.url());
  if (r.url().includes("/editor/render")) renderReqs++;
});
const failures = [];
let opsDone = 0;
let renderedAfter = 0;
page.on("response", async (r) => {
  if (r.url().includes("/editor/ops")) opsDone++;
  if (r.url().includes("/editor/render") && r.status() === 200)
    renderedAfter = opsDone;
  if (r.url().includes("/editor/") && r.status() >= 400) {
    const said = `${r.status()} ${new URL(r.url()).pathname.split("/editor")[1]} ${(await r.text().catch(() => "")).slice(0, 300)}`;
    scenario.drafts.failUnlessLateKeep(r, () => {
      failures.push(said);
      console.log("HTTP", said);
    });
  }
  if (/\/canvas\/island-[0-9a-f]{8}\.js$/.test(r.url())) {
    islandResponses.push({
      status: r.status(),
      cache: r.headers()["cache-control"],
    });
  }
});
const consoleErrors = [];
// The refused-edit steps' 422 and 409 are expected; the browser logs the failed resource load.
page.on(
  "console",
  (m) =>
    m.type() === "error" &&
    !m.text().startsWith("[PostHog.js]") &&
    !/status of (422|409)/.test(m.text()) &&
    consoleErrors.push(m.text().slice(0, 200))
);

const setInlineOps = () =>
  ops.flatMap((b) => b.ops).filter((o) => o.op === "setInline");

// A fresh template per engine, made through the app's own route.
const created = await postTemplate(scenario, {
  fixtureName: "member-tips-inline",
  name: `Member tips (${ENGINE})`,
  subject: "Getting the most out of Wraps",
});
const templateId = (await created.json()).id;
check("template created", created.status() === 201, templateId);

const editorUrl = `${BASE}/${SLUG}/emails/templates/${templateId}`;
await page.goto(editorUrl, { timeout: 180_000 });
const frame = page.frameLocator('iframe[title="Template canvas"]');
const para = (text) => frame.locator("p", { hasText: text }).first();
await para("Everything is yours.").waitFor({ timeout: 180_000 });
const editable = frame.locator('[contenteditable="true"]');
await page.waitForTimeout(3000);
// Each paragraph's last known box in page coordinates, for a page-level dblclick when the frame locator is lost.
const boxes = {};
async function noteBox(text) {
  const b = await para(text)
    .boundingBox({ timeout: 5000 })
    .catch(() => null);
  if (b) boxes[text] = b;
}
for (const t of [
  "Everything is yours.",
  "That's it from me",
  "-- Jarod",
  "If you ever build",
  "Templates are real React.",
  "Workflows run on events.",
])
  await noteBox(t);
/** The lost-frame diagnostic: a real mouse dblclick at the paragraph's last known box; did the frame answer? */
async function mouseDiag(text) {
  const b = boxes[text];
  if (!b) {
    console.log("MOUSE DIAG: no box for", text);
    return;
  }
  const mark = await page.evaluate(() => window.__trace.length);
  const nonce = await page.evaluate(() => window.__lastNonce);
  const x = b.x + Math.min(20, b.width / 2);
  const y = b.y + b.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.dblclick(x, y);
  await page.waitForTimeout(3000);
  const after = await page.evaluate((m) => window.__trace.slice(m), mark);
  console.log(
    `MOUSE DIAG at (${x.toFixed(0)},${y.toFixed(0)}) on "${text}", current srcdoc ${nonce}:\n  ` +
      after.join("\n  ")
  );
  const answered = after.some(
    (l) =>
      l.includes(`[${nonce}]`) && /msg (hover|edit-request|editing)/.test(l)
  );
  check(
    `mouse diag: the current document (${nonce}) answered a page-level dblclick`,
    answered
  );
}
/**
 * Playwright's Firefox driver can lose a srcdoc frame that is alive (the document answers a page-level dblclick
 * while every frame locator call hangs). Before driving the frame, check a locator answers in
 * `scenario.frameReadMs`; if not, reload the page, which gives Playwright a new frame. Each reload is logged and counted.
 */
const reloads = [];
async function ensureFrame(label) {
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
  // Before reloading: is the frame's current document alive? A page-level mouse hover over a block it shows
  // must come back as its hover message, and its last height message says when it last spoke.
  const nonce = await page.evaluate(() => window.__lastNonce);
  const b = boxes["Everything is yours."];
  const mark = await page.evaluate(() => window.__trace.length);
  if (b) {
    await page.mouse.move(b.x + 5, b.y + b.height / 2);
    await page.mouse.move(b.x + 25, b.y + b.height / 2);
    await page.waitForTimeout(1500);
  }
  const hovered = (
    await page.evaluate((m) => window.__trace.slice(m), mark)
  ).some((l) => l.includes(`[${nonce}]`) && l.includes("msg hover"));
  const lastHeightAgo = await page.evaluate(
    (n) =>
      window.__heights?.[n] === undefined
        ? null
        : Date.now() - window.__t0 - window.__heights[n],
    nonce
  );
  const alive = `document ${nonce} ${hovered ? "ALIVE (answered a page-level hover)" : "SILENT (no hover answer)"}, last height ${lastHeightAgo} ms ago`;
  reloads.push(`${label} [${alive}]`);
  scenario.reloads.push(label);
  console.log(
    `RELOAD before ${label}: no frame locator answered in ${scenario.frameReadMs / 1000} s; ${alive}`
  );
  await dumpTrace(`before the reload (${label})`, 12);
  await page.reload({ timeout: 180_000 });
  await para("Everything is yours.").waitFor({ timeout: 180_000 });
  await page.waitForTimeout(3000);
}
/** Opens the editor on a paragraph; a dblclick while the preview re-renders is refused, so try again once. */
async function openOn(text) {
  await ensureFrame(`opening "${text}"`);
  for (let i = 0; i < 3; i++) {
    try {
      await scenario.openEditor(para(text), { timeout: 20_000 });
    } catch (err) {
      const p = para(text);
      console.log(
        "dblclick failed:",
        String(err.message).split("\n").slice(0, 12).join(" | ")
      );
      await dumpTrace(`dblclick failed on "${text}"`, 20);
      // Page-level first: the frame locator calls below can hang on a lost frame.
      await mouseDiag(text);
      await frameDiag();
      console.log(
        "  count",
        await p.count(),
        "box",
        JSON.stringify(await p.boundingBox().catch(() => null)),
        "visible",
        await p.isVisible().catch(() => "?")
      );
      console.log(
        "  iframe box",
        JSON.stringify(
          await page.locator('iframe[title="Template canvas"]').boundingBox()
        ),
        "viewport",
        JSON.stringify(page.viewportSize())
      );
      console.log(
        "  notice",
        await page.getByText("Wait for the preview to update").count(),
        "editable",
        await editable.count()
      );
      await shot(`dblclick-fail-${i}`);
      if (
        await editable.waitFor({ timeout: 8000 }).then(
          () => true,
          () => false
        )
      ) {
        console.log("MOUSE DIAG: the page-level dblclick opened the editor");
        return;
      }
      continue;
    }
    if (
      await editable.waitFor({ timeout: 8000 }).then(
        () => true,
        () => false
      )
    ) {
      await noteBox(text);
      return;
    }
    await dumpTrace(`retry on "${text}"`, 20);
    console.log(
      "retry dblclick:",
      (await page.getByText("Wait for the preview to update").count())
        ? "refused while the preview updates"
        : "no editor"
    );
    await page.waitForTimeout(2000);
  }
  throw new Error(`no editor on "${text}"`);
}
const bar = frame.locator(
  '[data-wraps-island-toolbar] [aria-label="Text formatting"]'
);

async function waitOps(n) {
  await page.waitForFunction(() => true); // yield
  const t0 = Date.now();
  while (ops.length < n && Date.now() - t0 < 30_000)
    await page.waitForTimeout(200);
}
/** The render after the last edit landed in the frame (the island's own DOM already shows the text). */
async function previewReady(text) {
  const t0 = Date.now();
  // Every op sent has its answer first: under load the render check alone can pass before the last op lands.
  while (opsDone < ops.length && Date.now() - t0 < 30_000)
    await page.waitForTimeout(200);
  while (renderedAfter < opsDone && Date.now() - t0 < 60_000)
    await page.waitForTimeout(200);
  // The driver can lose the frame on the render itself; the edits are saved by now, so a reload loses nothing here.
  await ensureFrame(`waiting for "${text}"`);
  await frame.locator("body", { hasText: text }).waitFor({ timeout: 60_000 });
  await frame
    .locator("[data-chip]")
    .first()
    .waitFor({ state: "detached", timeout: 30_000 })
    .catch(() => {});
  await page.waitForTimeout(1500);
}

// One flow, so it counts as one case.
scenario.casesRun = 1;
try {
  // --- A: double-click, type, bold, link, variable, Shift+Enter, Enter commits ---
  await openOn("Everything is yours.");
  check(
    "island loads from /canvas (200, immutable)",
    islandResponses[0]?.status === 200 &&
      /immutable/.test(islandResponses[0]?.cache ?? ""),
    JSON.stringify(islandResponses[0])
  );
  check("double-click opens one inline read", inlines.length === 1);
  await bar.waitFor({ state: "visible", timeout: 10_000 });
  await shot("a1-editing");
  await page.keyboard.press("Control+End");
  await page.keyboard.type(" Try it today");
  await page.keyboard.press("Control+Shift+ArrowLeft");
  await page.keyboard.press("Control+b");
  await page.keyboard.press("ArrowRight");
  await page.keyboard.press("Control+b");
  await page.keyboard.type(". See the docs");
  await page.keyboard.press("Control+Shift+ArrowLeft");
  await page.keyboard.press("Control+k");
  const linkInput = frame.getByLabel("Link URL");
  await linkInput.fill("javascript:alert(1)");
  await linkInput.press("Enter");
  check(
    "link field refuses javascript:",
    (await linkInput.getAttribute("aria-invalid")) === "true"
  );
  await linkInput.fill("https://wraps.dev/docs");
  await linkInput.press("Enter");
  await editable.focus();
  await page.keyboard.press("ArrowRight");
  await page.keyboard.type(" for ");
  await frame.getByLabel("Insert a variable").click();
  const varInput = frame.getByLabel("Variable name");
  await varInput.fill("plan");
  await varInput.press("Enter");
  await page.keyboard.press("Shift+Enter");
  await page.keyboard.type("Second line");
  await shot("a2-before-commit");
  await page.keyboard.press("Enter");
  await waitOps(1);
  await previewReady("Second line");
  await page.waitForTimeout(1500);
  const ins = setInlineOps();
  check(
    "Enter commits exactly one setInline",
    ops.length === 1 && ins.length === 1,
    `${ops.length} ops`
  );
  const runs = ins[0]?.runs ?? [];
  const has = (pred) => runs.some(pred);
  check(
    "runs: today is bold",
    has(
      (r) =>
        r.type === "text" &&
        r.text.includes("today") &&
        r.marks.some((m) => m.type === "bold")
    )
  );
  check(
    "runs: docs is linked",
    has(
      (r) =>
        r.text === "docs" &&
        r.marks.some(
          (m) => m.type === "link" && m.href === "https://wraps.dev/docs"
        )
    )
  );
  check(
    "runs: {{plan}} variable",
    has((r) => r.type === "var" && r.src === "{{plan}}")
  );
  check(
    "runs: a line break",
    has((r) => r.type === "br")
  );
  check(
    "runs: the old variable and bold kept",
    has((r) => r.type === "var" && r.src === "{{organizationName}}") &&
      has(
        (r) =>
          r.text?.includes("Everything is yours.") &&
          r.marks.some((m) => m.type === "bold")
      )
  );
  const rendered = await para("Everything is yours.").innerHTML();
  check(
    "render shows the change",
    /<br/.test(rendered) &&
      /today/.test(rendered) &&
      /wraps\.dev\/docs/.test(rendered),
    rendered.slice(-300)
  );
  await shot("a3-after-commit");

  // --- E: a dashboard click while editing commits through the frame's blur ---
  const opsBeforeBlur = ops.length;
  await openOn("That's it from me");
  await page.keyboard.press("Control+End");
  await page.keyboard.type(" Blurred.");
  await page.getByRole("button", { name: "Mobile" }).click();
  await waitOps(opsBeforeBlur + 1);
  check(
    "blur commits one setInline",
    ops.length === opsBeforeBlur + 1 && ops.at(-1).ops[0].op === "setInline"
  );
  await page.getByRole("button", { name: "Desktop" }).click();
  await previewReady("Blurred.");

  // --- C: Escape cancels with no op ---
  const opsBeforeEsc = ops.length;
  await openOn("-- Jarod");
  await page.keyboard.type("XYZ");
  await page.keyboard.press("Escape");
  await page.waitForTimeout(2500);
  check("Escape sends no op", ops.length === opsBeforeEsc);
  check(
    "Escape restores the block",
    !(await frame.locator("body").innerText()).includes("XYZ")
  );
  check("Escape leaves no editor", (await editable.count()) === 0);

  // --- F: a link click while editing doesn't navigate the frame ---
  await openOn("If you ever build");
  await frame.locator("a", { hasText: "SDK and docs" }).click();
  await page.waitForTimeout(1500);
  const frameUrl = page
    .frames()
    .find((f) => f !== page.mainFrame() && f.url().startsWith("about:"))
    ?.url();
  check(
    "link click while editing stays on about:srcdoc",
    frameUrl === "about:srcdoc",
    frameUrl
  );
  await page.keyboard.press("Escape");
  await page.waitForTimeout(1000);

  // --- B: paste two HTML paragraphs -> one block with a line break ---
  const opsBeforePaste = ops.length;
  await openOn("-- Jarod");
  await page.keyboard.press("Control+a");
  await editable.evaluate((el) => {
    const dt = new DataTransfer();
    dt.setData(
      "text/html",
      '<meta charset="utf-8"><p style="color:red">First pasted</p><p><b>Second</b> pasted</p>'
    );
    dt.setData("text/plain", "First pasted\n\nSecond pasted");
    const ev = new ClipboardEvent("paste", {
      clipboardData: dt,
      bubbles: true,
      cancelable: true,
    });
    // Firefox gives a constructed event an empty copy of its clipboardData; give it the same DataTransfer.
    if (ev.clipboardData?.getData("text/html") !== dt.getData("text/html"))
      Object.defineProperty(ev, "clipboardData", { value: dt });
    el.dispatchEvent(ev);
  });
  await page.keyboard.press("Enter");
  await waitOps(opsBeforePaste + 1);
  await previewReady("Second");
  const pasteRuns = ops.at(-1)?.ops[0]?.runs ?? [];
  check(
    "paste: one setInline with a br between paragraphs",
    pasteRuns.some((r) => r.type === "br") &&
      pasteRuns.some((r) => r.text?.includes("First pasted")),
    JSON.stringify(pasteRuns).slice(0, 300)
  );
  check("paste: no colour kept", !JSON.stringify(pasteRuns).includes("red"));
  await shot("b-after-paste");

  // --- D: "Edit text" from the inspector moves focus into the frame ---
  const opsBeforeInspector = ops.length;
  await ensureFrame("the inspector step");
  await para("Templates are real React.").click();
  await page.waitForTimeout(1000);
  console.log(
    "D: selected",
    await frame
      .locator("[data-wraps-canvas-selected]")
      .first()
      .innerText()
      .catch(() => "none")
  );
  await dumpTrace("D: around the click", 25);
  await page.getByRole("button", { name: "Edit text" }).click();
  await page.waitForTimeout(2000);
  console.log(
    "D: editable",
    await editable.count(),
    "notice",
    await page
      .locator("text=/Wait for the preview|couldn't|wasn't/")
      .allInnerTexts(),
    "inlines",
    inlines.length
  );
  if ((await editable.count()) === 0)
    await dumpTrace("Edit text gave no editor", 25);
  await editable.waitFor({ timeout: 15_000 });
  await page.waitForTimeout(500);
  await page.keyboard.press("Control+End");
  await page.keyboard.type(" Inspector.");
  await page.keyboard.press("Enter");
  await waitOps(opsBeforeInspector + 1);
  await previewReady("Inspector.");
  check(
    "Edit text from the inspector: typing lands in the block",
    (await para("Templates are real React.").innerText()).includes("Inspector.")
  );

  // --- Enter on the selected block opens the editor ---
  await ensureFrame("Enter on a selected block");
  const readsBeforeEnter = inlines.length;
  await para("Workflows run on events.").click();
  await page.waitForTimeout(500);
  await page.keyboard.press("Enter");
  await editable.waitFor({ timeout: 15_000 }).catch(() => {});
  check(
    "Enter on the selected block opens the editor",
    inlines.length === readsBeforeEnter + 1 && (await editable.count()) === 1
  );
  await page.keyboard.press("Escape");

  // --- R: a commit the engine refuses keeps the island open with the person's text and the engine's reason ---
  // A typed {{else}} stays text (it isn't a variable), which setInline reads as a handlebars tag and refuses.
  const alert = frame.locator('[role="alert"]');
  const nonceNow = () => page.evaluate(() => window.__lastNonce);
  /** Types " {{else}}" at the end of the open block, presses Enter, and waits for the refusal. */
  async function refuseHere() {
    const before = ops.length;
    await page.keyboard.press("Control+End");
    await page.keyboard.type(" {{else}}");
    await page.keyboard.press("Enter");
    await waitOps(before + 1);
    return alert.waitFor({ timeout: 30_000 }).then(
      () => true,
      () => false
    );
  }
  const opsBeforeRefused = ops.length;
  const refusedBefore = failures.length;
  await openOn("Workflows run on events.");
  const nonceAtOpen = await nonceNow();
  const rendersAtOpen = renderReqs;
  const kept = await refuseHere();
  await page.waitForTimeout(1500);
  const note = kept ? await alert.innerText() : "";
  check(
    "refused: the setInline got a 422",
    failures.slice(refusedBefore).some((f) => f.startsWith("422 /ops")),
    failures.slice(refusedBefore).join(" | ").slice(0, 300)
  );
  check(
    "refused: the island stayed open with the engine's reason",
    kept &&
      /^Not saved: .+Press Enter to try again, or Esc to discard\.$/.test(note),
    note
  );
  check(
    "refused: the typed text is still there, editable",
    (await editable.innerText().catch(() => "")).includes("{{else}}") &&
      (await editable.count()) === 1
  );
  check(
    "refused: no render and no new document after the refusal",
    renderReqs === rendersAtOpen && (await nonceNow()) === nonceAtOpen,
    `renders +${renderReqs - rendersAtOpen}`
  );
  check(
    "refused: no second inline read",
    inlines.length === readsBeforeEnter + 2,
    `${inlines.length}`
  );
  await shot("r1-kept-open");

  // --- X: every exit stops during a refused edit, and the text survives ---
  const FIX = "Fix the text or press Esc, then try again.";
  async function exitStops(name, act, stayed) {
    const opsBefore = ops.length;
    await act();
    const said = await page
      .getByText(FIX)
      .first()
      .waitFor({ timeout: 10_000 })
      .then(
        () => true,
        () => false
      );
    await page.waitForTimeout(1000);
    const left = {
      said,
      stayed: await stayed(),
      text: (await editable.innerText().catch(() => "")).includes("{{else}}"),
      ops: ops.length - opsBefore,
      renders: renderReqs - rendersAtOpen,
    };
    check(
      `exit during a refused edit: ${name} stops with the message, and the text survives`,
      said && left.stayed && left.text && left.ops === 0 && left.renders === 0,
      JSON.stringify(left)
    );
    // No Escape here: in Firefox the frame keeps focus through a dashboard click, so it would discard the edit.
  }
  const codeTab = page.getByRole("tab", { name: "Code" });
  const onVisual = async () =>
    (await page
      .getByRole("tab", { name: "Visual" })
      .getAttribute("aria-selected")) === "true";
  await exitStops("the Code tab", () => codeTab.click(), onVisual);
  await exitStops(
    "Publish",
    () => page.getByRole("button", { name: "Publish" }).click(),
    async () =>
      (await onVisual()) && failures.every((f) => !f.includes("publish"))
  );
  await exitStops(
    "Duplicate",
    async () => {
      await page
        .locator(
          "button:has(svg.lucide-ellipsis), button:has(svg.lucide-more-horizontal)"
        )
        .first()
        .click();
      await page.getByRole("menuitem", { name: "Duplicate Template" }).click();
    },
    async () => page.url().includes(templateId)
  );
  await exitStops(
    "Send test",
    () => page.getByRole("button", { name: "Test", exact: true }).click(),
    async () => (await page.getByRole("dialog").count()) === 0
  );
  await shot("x-exits-stopped");
  // The menu or a dialog may hold focus: put the caret back at the end of the island (a click inside it).
  // Click past the end of the block's last line, so the caret lands at the end on every engine.
  const box = await editable.boundingBox();
  await editable.click({ position: { x: box.width - 4, y: box.height - 6 } });
  await page.keyboard.press("Control+End");

  // Enter retries: take the braces out and the retry lands.
  for (let i = 0; i < 9; i++) await page.keyboard.press("Backspace");
  await page.keyboard.type(" Retried.");
  const failedBeforeRetry = failures.length;
  await page.keyboard.press("Enter");
  await waitOps(opsBeforeRefused + 2);
  await editable
    .waitFor({ state: "detached", timeout: 30_000 })
    .catch(() => {});
  await previewReady("Retried.");
  await scenario.drafts.judged();
  const landed = {
    ops: ops.length - opsBeforeRefused,
    failures: failures.length - failedBeforeRetry,
    editors: await editable.count(),
    text: await para("Workflows run on events.").innerText(),
  };
  check(
    "refused: the retry is one more setInline, it lands, and the island closes",
    landed.ops === 2 &&
      landed.failures === 0 &&
      landed.editors === 0 &&
      landed.text.includes("Retried.") &&
      !landed.text.includes("{{else}}"),
    JSON.stringify(landed).slice(0, 300)
  );

  // Escape discards a refused edit: the island's own copy comes back, with no render.
  const opsBeforeDiscard = ops.length;
  await openOn("Workflows run on events.");
  const nonceBeforeEsc = await nonceNow();
  const rendersBeforeEsc = renderReqs;
  const again = await refuseHere();
  await shot("r2-refused-again");
  await page.keyboard.press("Escape");
  await page.waitForTimeout(2500);
  const left = {
    again,
    editors: await editable.count(),
    braces: (await para("Workflows run on events.").innerText()).includes(
      "{{else}}"
    ),
    retried: (await para("Workflows run on events.").innerText()).includes(
      "Retried."
    ),
    ops: ops.length - opsBeforeDiscard,
    renders: renderReqs - rendersBeforeEsc,
    sameDocument: (await nonceNow()) === nonceBeforeEsc,
  };
  if (!(again && left.editors === 0 && !left.braces && left.ops === 1))
    await dumpTrace("Escape on a refused edit", 25);
  await shot("r3-after-escape");
  // The exits above showed "Save failed"; with the refused text discarded, nothing is unsaved.
  check(
    "refused: the Save failed badge clears once Escape discards the text",
    (await page.getByText("Save failed").count()) === 0
  );
  check(
    "refused: Escape restores the template's text with no render and no new document",
    again &&
      left.editors === 0 &&
      !left.braces &&
      left.retried &&
      left.ops === 1 &&
      left.renders === 0 &&
      left.sameDocument,
    JSON.stringify(left)
  );

  // --- K: a 409 (the template changed elsewhere) keeps the island open ---
  const api = (path, init) =>
    ctx.request.fetch(
      `${BASE}/api/${SLUG}/emails/templates/${templateId}/editor${path}`,
      init
    );
  /** Another editor commits a change to the element holding `text`: a padding, or (`remove`) deletes it. */
  async function changeElsewhere(text, value) {
    const tree = await (await api("/tree")).json();
    const leaf = tree.nodes.find(
      (n) => n.kind === "text" && String(n.value ?? "").includes(text)
    );
    // The block: the nearest ancestor that isn't an inline mark (the text may sit in a <strong>).
    const parentOf = (id) => tree.nodes.find((n) => n.childIds?.includes(id));
    let owner = parentOf(leaf?.id);
    while (
      owner &&
      ["strong", "b", "em", "i", "u", "s", "a", "span"].includes(owner.tag)
    )
      owner = parentOf(owner.id);
    const op =
      value === "remove"
        ? { op: "remove", id: owner.id }
        : { op: "setStyle", id: owner.id, key: "padding", value };
    const r = await api("/ops", {
      method: "POST",
      data: {
        ops: [op],
        bundleHash: tree.bundleHash,
        commit: true,
        client: "test",
      },
    });
    return { status: r.status(), id: owner?.id, op: op.op };
  }
  /** Opens `text`, types, lets another editor change `other`, then Enter: the commit 409s. */
  async function conflict(text, other, typed, how) {
    await page.waitForTimeout(7000); // the idle keep closes this page's draft
    await openOn(text);
    await page.keyboard.press("Control+End");
    await page.keyboard.type(typed);
    const elsewhere = await changeElsewhere(
      other,
      how ?? `${Math.floor(Math.random() * 20) + 1}px`
    );
    const before = ops.length;
    const failed = failures.length;
    await page.keyboard.press("Enter");
    await waitOps(before + 1);
    const shown = await alert.waitFor({ timeout: 30_000 }).then(
      () => true,
      () => false
    );
    return {
      elsewhere,
      got409: failures.slice(failed).some((f) => f.startsWith("409 /ops")),
      note: shown ? await alert.innerText() : "",
    };
  }
  // Block still there: another editor changed a different block.
  const k1 = await conflict(
    "Templates are real React.",
    "Everything is yours.",
    " Kept."
  );
  check(
    "409, block still there: the island stays with the reason and Enter retries",
    k1.elsewhere.status === 200 &&
      k1.got409 &&
      /^Not saved: The template changed elsewhere\. Press Enter to try again/.test(
        k1.note
      ),
    JSON.stringify(k1)
  );
  await shot("k1-409-present");
  const opsBeforeK1 = ops.length;
  await page.keyboard.press("Enter");
  await waitOps(opsBeforeK1 + 1);
  await previewReady("Kept.");
  check(
    "409, block still there: Enter's retry lands at the new bundleHash",
    ops.length === opsBeforeK1 + 1 &&
      (await para("Templates are real React.").innerText()).includes("Kept.") &&
      (await editable.count()) === 0
  );
  // Block gone: another editor deleted this very block.
  const k2 = await conflict(
    "Workflows run on events.",
    "Workflows run on events.",
    " Gone.",
    "remove"
  );
  check(
    "409, block gone: the island stays, says to copy the text, and Enter sends nothing",
    k2.elsewhere.status === 200 &&
      k2.got409 &&
      /Copy your text if you need it, then press Esc\.$/.test(k2.note),
    JSON.stringify(k2)
  );
  await shot("k2-409-gone");
  const opsBeforeK2 = ops.length;
  await page.keyboard.press("Enter");
  await page.waitForTimeout(1500);
  const k2Still = {
    ops: ops.length - opsBeforeK2,
    editors: await editable.count(),
    text: (await editable.innerText().catch(() => "")).includes("Gone."),
  };
  check(
    "409, block gone: Enter sends nothing and the text stays",
    k2Still.ops === 0 && k2Still.editors === 1 && k2Still.text,
    JSON.stringify(k2Still)
  );
  await page.keyboard.press("Escape");
  await page.waitForTimeout(3000);
  const gone = {
    editors: await editable.count(),
    blocks: await para("Workflows run on events.").count(),
  };
  check(
    "409, block gone: Escape closes, and the render shows the other editor's version (the block deleted)",
    gone.editors === 0 && gone.blocks === 0,
    JSON.stringify(gone)
  );

  // --- Code view shows the TSX (switching views keeps the draft) ---
  await page
    .getByRole("button", { name: "Code" })
    .or(page.getByRole("tab", { name: "Code" }))
    .first()
    .click();
  await page.waitForTimeout(4000);
  await shot("code-view");
  const row = await (
    await ctx.request.get(`${BASE}/api/${SLUG}/emails/templates/${templateId}`)
  ).json();
  const source = row.source ?? row.template?.source ?? "";
  writeFileSync(scenario.file("source.tsx"), source);
  check(
    "source: <strong>today</strong>",
    /<strong>today<\/strong>/.test(source)
  );
  check(
    "source: the docs link",
    /href="https:\/\/wraps\.dev\/docs"/.test(source)
  );
  check(
    "source: {{plan}} and a <br />",
    /\{"\{\{plan\}\}"\}/.test(source) && /<br\s*\/>/.test(source)
  );
  check(
    "source: pasted paragraphs joined by <br />",
    /First pasted\s*<br\s*\/>/.test(source)
  );

  // --- U: the frame unmounts mid-edit: another editor's Code save makes the template code-only (an import it can't follow) ---
  await page.getByRole("tab", { name: "Visual" }).click();
  await para("Templates are real React.").waitFor({ timeout: 60_000 });
  await page.waitForTimeout(7000); // the idle keep closes this page's draft
  await openOn("Templates are real React.");
  await page.keyboard.type(" Lost.");
  const latest = await (
    await ctx.request.get(`${BASE}/api/${SLUG}/emails/templates/${templateId}`)
  ).json();
  const t = latest.template ?? latest;
  // An import outside the allowlist: the visual editor can't take the template any more.
  const codeOnlySource = `import lodash from "lodash";\n${t.source}`;
  const saved = await ctx.request.post(
    `${BASE}/api/${SLUG}/emails/templates/${templateId}/save-source`,
    {
      timeout: 180_000,
      data: {
        source: codeOnlySource,
        compiledHtml: t.compiledHtml ?? "",
        compiledText: t.compiledText ?? "",
        variables: t.variables ?? [],
        testData: t.testData ?? {},
        ifMatch: t.sourceHash,
      },
    }
  );
  const treeNow = await (await api("/tree")).json();
  check(
    "U: another editor's Code save made the template code-only",
    saved.status() === 200 && treeNow.codeOnly === true,
    `${saved.status()} codeOnly=${treeNow.codeOnly}`
  );
  const failedU = failures.length;
  const opsU = ops.length;
  await page.keyboard.press("Enter");
  await waitOps(opsU + 1);
  const unavailable = await page
    .getByText("This template can only be edited as code")
    .waitFor({ timeout: 30_000 })
    .then(
      () => true,
      () => false
    );
  const u = {
    got409: failures.slice(failedU).some((f) => f.startsWith("409 /ops")),
    unavailable,
    frames: await page.locator('iframe[title="Template canvas"]').count(),
    lossShown: await page
      .getByText("Your last text edit wasn't saved")
      .isVisible()
      .catch(() => false),
  };
  await shot("u-code-only-loss");
  check(
    "U: the 409 swaps the frame for the code-only screen, and it says the text edit wasn't saved",
    u.got409 && u.unavailable && u.frames === 0 && u.lossShown,
    JSON.stringify(u)
  );
  await page.getByRole("button", { name: "Open in Code" }).click();
  const reachedCode = await page
    .locator(".monaco-editor")
    .first()
    .waitFor({ timeout: 30_000 })
    .then(
      () => true,
      () => false
    );
  const onCode =
    (await page
      .getByRole("tab", { name: "Code" })
      .getAttribute("aria-selected")) === "true";
  await shot("u-open-in-code");
  check(
    "U: Open in Code reaches the Code view",
    reachedCode && onCode,
    JSON.stringify({ reachedCode, onCode })
  );
} catch (e) {
  check("scenario threw", false, e.message.split("\n")[0]);
  await dumpTrace("at the throw", 40);
  await frameDiag();
  await shot("error").catch(() => {});
} finally {
  console.log(
    `RELOADS ${reloads.length}${reloads.length ? `: ${reloads.join("; ")}` : ""}`
  );
  check(
    "no console errors",
    consoleErrors.length === 0,
    consoleErrors.slice(0, 3).join(" | ")
  );
  writeFileSync(scenario.file("ops.json"), JSON.stringify(ops, null, 2));
  await scenario.drafts.judged();
  await scenario.finish({ failures });
}
