// What the real-gesture scenarios share: a signed-in Firefox over BiDi, the pointer and the keyboard, the canvas
// frame and the Outline panel, and the case loop. They run in firefox-installed alone.
import { readFileSync, writeFileSync } from "node:fs";
import { startFirefox } from "./bidi.mjs";
import { check, results } from "./checks.mjs";
import { START } from "./outline-tree.mjs";
import { fixture } from "./paths.mjs";

export const TAB = "\uE004";
export const ENTER = "\uE007";
export const ESC = "\uE00C";
export const END = "\uE010";
export const HOME = "\uE011";
export const UP = "\uE013";
export const DOWN = "\uE015";
export const SPACE = " ";
const CONTROL = "\uE009";

export const pause = (ms) => new Promise((r) => setTimeout(r, ms));

export async function openGestures(name) {
  if (!process.env.CANVAS_RUN) {
    throw new Error(
      `Run scenarios through run.mjs: pnpm --filter @wraps/e2e canvas run --scenario ${name}`
    );
  }
  const run = JSON.parse(process.env.CANVAS_RUN);
  const browser = await startFirefox();
  const { send } = browser;
  console.log(`${run.engine} ${browser.version} head ${run.head}`);
  const { context } = await send("browsingContext.create", {
    type: "window",
    background: false,
  });
  await send("browsingContext.setViewport", {
    context,
    viewport: { width: 1440, height: 1000 },
  });
  const state = JSON.parse(readFileSync(run.state, "utf8"));
  for (const c of state.cookies) {
    await send("storage.setCookie", {
      cookie: {
        name: c.name,
        value: { type: "string", value: c.value },
        domain: new URL(run.base).hostname,
        path: c.path,
        httpOnly: c.httpOnly,
        secure: c.secure,
        sameSite: c.sameSite.toLowerCase(),
      },
    });
  }
  const cookie = state.cookies.map((c) => `${c.name}=${c.value}`).join("; ");
  let casesRun = 0;
  let current = null;

  /** Evaluates `expression` in a context. Its value comes back as JSON. */
  async function evaluate(expression, target = context) {
    const r = await send("script.evaluate", {
      expression: `JSON.stringify(${expression})`,
      target: { context: target },
      awaitPromise: false,
    });
    if (r.type !== "success") throw new Error(r.exceptionDetails.text);
    return r.result.value === undefined
      ? undefined
      : JSON.parse(r.result.value);
  }

  async function until(what, read, ms = 90_000) {
    const t0 = Date.now();
    let why = "";
    for (;;) {
      const value = await read().catch((e) => {
        why = e.message;
        return null;
      });
      if (value) return value;
      if (Date.now() - t0 > ms)
        throw new Error(`timed out waiting for ${what} ${why}`);
      await pause(300);
    }
  }

  const frameContext = async () =>
    (await send("browsingContext.getTree", { root: context })).contexts[0]
      .children[0].context;
  const inFrame = async (expression) =>
    evaluate(expression, await frameContext());

  const act = (actions) =>
    send("input.performActions", {
      context,
      actions: [{ type: "pointer", id: "mouse", actions }],
    });
  const move = (x, y, duration = 40) => ({
    type: "pointerMove",
    x: Math.round(x),
    y: Math.round(y),
    duration,
  });
  const down = { type: "pointerDown", button: 0 };
  const up = { type: "pointerUp", button: 0 };
  const pointer = (x, y) => act([move(x, y, 0), down, up]);

  const keys = (actions) =>
    send("input.performActions", {
      context,
      actions: [{ type: "key", id: "keys", actions }],
    });
  const press = (value) =>
    keys([
      { type: "keyDown", value },
      { type: "keyUp", value },
    ]);
  const type = (text) =>
    keys(
      [...text].flatMap((value) => [
        { type: "keyDown", value },
        { type: "keyUp", value },
      ])
    );
  const selectAll = () =>
    keys([
      { type: "keyDown", value: CONTROL },
      { type: "keyDown", value: "a" },
      { type: "keyUp", value: "a" },
      { type: "keyUp", value: CONTROL },
    ]);
  const tap = async (...list) => {
    for (const key of list) {
      await press(key);
      await pause(200);
    }
  };

  const screenshot = async (suffix) => {
    const shot = await send("browsingContext.captureScreenshot", { context });
    writeFileSync(
      `${run.results.replace(/-results\.json$/, "")}-${suffix}.png`,
      Buffer.from(shot.data, "base64")
    );
  };

  // ---- The canvas frame ----

  const byText = (tag, text) =>
    `[...document.querySelectorAll(${JSON.stringify(tag)})].find((e) => e.textContent.trim() === ${JSON.stringify(text)})`;

  const frameBox = () =>
    evaluate(
      `(() => { const r = document.querySelector('iframe[title="Template canvas"]').getBoundingClientRect(); return { x: r.x, y: r.y }; })()`
    );

  /** The box of an element in the canvas, in page coordinates. `find` is an expression run in the frame. */
  async function canvasBox(find) {
    const frame = await frameBox();
    const r = await until(`${find} in the canvas`, () =>
      inFrame(
        `(() => { const el = ${find}; if (!el) return null; const r = el.getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height }; })()`
      )
    );
    return { x: frame.x + r.x, y: frame.y + r.y, w: r.w, h: r.h };
  }

  /** A point near the element's left edge, or near its right one. */
  async function canvasPoint(find, at = "left") {
    const r = await canvasBox(find);
    return {
      x: r.x + (at === "right" ? r.w - 8 : Math.min(20, r.w / 2)),
      y: r.y + r.h / 2,
    };
  }

  /**
   * Throws if something in the dashboard lies over the point, such as the toolbar over the block above the selected
   * one: a press there would test this script and not the canvas.
   */
  async function overCanvas({ x, y }) {
    const at = await evaluate(
      `(() => { const el = document.elementFromPoint(${x}, ${y}); return el && el.tagName; })()`
    );
    if (at !== "IFRAME") {
      throw new Error(
        `the point ${Math.round(x)},${Math.round(y)} is covered by ${at}, so it is not a press on the canvas`
      );
    }
  }

  async function pressCanvas(point) {
    await overCanvas(point);
    await pointer(point.x, point.y);
  }

  /**
   * Waits for `find` in the visual editor's canvas. The page shows another preview frame, with the same words, while
   * the editor loads, so the canvas's own frame has to be up first.
   */
  const untilCanvas = (find, ms = 120_000) =>
    until(
      "the canvas",
      async () =>
        (await evaluate(
          `!!document.querySelector('iframe[title="Template canvas"]')`
        )) && inFrame(`!!(${find})`),
      ms
    );

  // ---- The app ----

  /** Creates a template from a fixture through the app's own route. */
  async function createTemplate({ fixtureName, name: title, subject }) {
    const created = await fetch(
      `${run.base}/api/${run.slug}/emails/templates`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie,
          origin: run.base,
        },
        body: JSON.stringify({
          name: title,
          subject,
          source: fixture(fixtureName),
          emailType: "transactional",
        }),
        signal: AbortSignal.timeout(180_000),
      }
    );
    if (created.status !== 201) {
      throw new Error(`create ${created.status} ${await created.text()}`);
    }
    current = (await created.json()).id;
    return current;
  }

  const open = (id) =>
    send("browsingContext.navigate", {
      context,
      url: `${run.base}/${run.slug}/emails/templates/${id}`,
      wait: "complete",
    });

  /** The template's source as the database holds it. */
  async function savedSource() {
    const row = await (
      await fetch(
        `${run.base}/api/${run.slug}/emails/templates/${current}`,
        { headers: { cookie }, signal: AbortSignal.timeout(180_000) }
      )
    ).json();
    return row.source ?? row.template?.source ?? "";
  }

  /** From now on, keeps the body of every ops request the editor sends. */
  const watchOps = () =>
    evaluate(
      `(() => { window.__ops = []; const f = window.fetch.bind(window); window.fetch = (u, i) => { if (String(u).includes("/editor/ops")) window.__ops.push(JSON.parse(i.body)); return f(u, i); }; return true; })()`
    );

  // ---- The Outline panel ----

  const ROWS = `[...document.querySelectorAll('[role="treeitem"]')]`;
  const rows = () =>
    evaluate(
      `${ROWS}.map((e) => e.getAttribute("aria-level") + " " + e.textContent)`
    );
  const rowBox = (label) =>
    until(label, () =>
      evaluate(
        `(() => { const el = ${ROWS}.find((e) => e.textContent === ${JSON.stringify(label)}); if (!el) return null; const r = el.getBoundingClientRect(); return { x: r.x + 60, y: r.y + r.height / 2, bottom: r.bottom }; })()`
      )
    );
  const clickRow = async (label) => {
    const box = await rowBox(label);
    await pointer(box.x, box.y);
  };
  const canvasText = () =>
    inFrame(
      `document.querySelector("[data-wraps-canvas-selected]")?.textContent.trim() ?? null`
    );

  /** A fresh outline template, open with its rows and its canvas up. */
  async function openOutline(label) {
    const id = await createTemplate({
      fixtureName: "outline-tailwind",
      name: `${label} ${Date.now().toString(36)}`,
      subject: "Outline",
    });
    console.log(`== ${label} ${id}`);
    await open(id);
    await until(
      "the outline",
      async () => (await rows()).length === START.length,
      120_000
    );
    await untilCanvas(`document.body.textContent.includes("alpha")`);
    await pause(8000);
    await watchOps();
  }

  // ---- The run ----

  /** `cases` is an object of bodies by name. A case that throws fails, and the next one still runs. */
  async function runCases(cases) {
    const matches = (label) =>
      !run.only || label.toLowerCase().includes(run.only.toLowerCase());
    let reached = !run.from;
    for (const [label, body] of Object.entries(cases)) {
      reached ||= label === run.from;
      if (!(reached && matches(label))) continue;
      casesRun++;
      try {
        await body();
      } catch (e) {
        check(`${label}: the script threw`, false, e.message.split("\n")[0]);
        await screenshot("error").catch(() => {});
      }
    }
  }

  async function finish() {
    writeFileSync(
      run.results,
      JSON.stringify(
        {
          version: browser.version,
          results,
          failures: [],
          casesRun,
          restarts: {},
          reloads: [],
          discarded: [],
        },
        null,
        2
      )
    );
    await browser.close();
    process.exit(0);
  }

  return {
    context,
    send,
    evaluate,
    inFrame,
    until,
    act,
    move,
    down,
    up,
    pointer,
    keys,
    press,
    type,
    selectAll,
    tap,
    screenshot,
    byText,
    frameBox,
    canvasBox,
    canvasPoint,
    untilCanvas,
    overCanvas,
    pressCanvas,
    createTemplate,
    open,
    savedSource,
    watchOps,
    rows,
    rowBox,
    clickRow,
    canvasText,
    openOutline,
    runCases,
    finish,
  };
}
