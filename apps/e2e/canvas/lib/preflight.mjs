// Before the first case: does the editor page stay loaded? A dev server can get into a reload loop, telling the page to
// reload each time it connects, and then every case fails for a reason that has nothing to do with the product. Then the
// editor's routes are compiled (see warmup.mjs).
import { launch } from "./engines.mjs";
import { outlineTree } from "./outline-tree.mjs";
import { bounded } from "./stall.mjs";
import { createTemplate } from "./templates.mjs";
import { warmEditorRoutes } from "./warmup.mjs";

/** How long the page must hold still once the outline is up. The loop reloaded every one to four seconds. */
const QUIET_MS = 15_000;

/**
 * `{ state, path }`, where state is "ok", "reloading" (the page loaded again by itself) or "no outline" (two tries, each
 * 180 s). The first visit also compiles the editor's routes, so the first case doesn't pay for that.
 */
export async function probeEditor({ base, slug, state, engine, ws }) {
  const browser = await launch(engine, ws);
  try {
    const ctx = await browser.newContext({
      viewport: { width: 1440, height: 1300 },
      storageState: state,
    });
    const page = await ctx.newPage();
    const id = await createTemplate(
      { ctx, base, slug },
      {
        fixtureName: "outline-tailwind",
        name: `Preflight ${Date.now().toString(36)}`,
        subject: "Outline",
      }
    );
    // Document loads of the page itself; redirects, history changes and the canvas frame don't count.
    let loads = 0;
    page.on("request", (r) => {
      if (
        r.isNavigationRequest() &&
        r.frame() === page.mainFrame() &&
        !r.redirectedFrom()
      )
        loads++;
    });
    const answer = (state) => ({ state, path: new URL(page.url()).pathname });
    const url = `${base}/${slug}/emails/templates/${id}`;
    // A second try: a first tree read that fails while the server is cold leaves the editor in its Design view.
    for (let attempt = 0; attempt < 2; attempt++) {
      loads = 0;
      await page.goto(url, { timeout: 180_000 });
      const outline = outlineTree(page).item("Text alpha");
      const t0 = Date.now();
      let shownAt = null;
      while (Date.now() - t0 < 180_000) {
        if (loads > 1) return answer("reloading");
        if (shownAt === null && (await outline.isVisible()))
          shownAt = Date.now();
        if (shownAt !== null && Date.now() - shownAt >= QUIET_MS) {
          await warmEditorRoutes({ ctx, base, slug }, id);
          return answer("ok");
        }
        await page.waitForTimeout(250);
      }
    }
    return answer("no outline");
  } finally {
    await bounded(browser.close());
  }
}
