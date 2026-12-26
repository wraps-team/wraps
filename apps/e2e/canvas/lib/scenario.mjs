// What every scenario starts and ends with. run.mjs passes the run in CANVAS_RUN and reads the result file back.
import { writeFileSync } from "node:fs";
import { check, results } from "./checks.mjs";
import { watchDrafts } from "./drafts.mjs";
import { launch } from "./engines.mjs";
import {
  frameReadMs,
  installGaps,
  openEditor,
  postData,
  postDataJSON,
  routeFetch,
} from "./installed.mjs";
import { outFile } from "./paths.mjs";
import { bounded, STALL_MS, STALLED, watchProgress } from "./stall.mjs";

export async function openScenario(name, { viewport }) {
  if (!process.env.CANVAS_RUN) {
    throw new Error(
      `Run scenarios through run.mjs: pnpm --filter @wraps/e2e canvas run --scenario ${name}`
    );
  }
  const run = JSON.parse(process.env.CANVAS_RUN);
  const browser = await launch(run.engine, run.ws);
  console.log(`${run.engine} ${browser.version()} head ${run.head}`);
  const ctx = await browser.newContext({ viewport, storageState: run.state });
  await installGaps(ctx, run.engine);
  const page = await ctx.newPage();
  page.setDefaultTimeout(60_000);

  const scenario = {
    engine: run.engine,
    base: run.base,
    slug: run.slug,
    only: run.only,
    from: run.from,
    browser,
    ctx,
    page,
    /** The case running now, for log lines. */
    section: "setup",
    casesRun: 0,
    /** Set while runCases has a case going: it applies the no-progress limit itself. */
    inCase: false,
    restarts: {},
    /** Frames the scenario got back by reloading the page. Each counts as a restart. */
    reloads: [],
    /** Failed checks a restart threw away. */
    discarded: [],
    sleep: (ms) => page.waitForTimeout(ms),
    /** The driver's own calls, or what stands in for one the engine lacks (see installed.mjs). */
    openEditor: (locator, options) => openEditor(run.engine, locator, options),
    postData,
    postDataJSON,
    routeFetch,
    frameReadMs: frameReadMs(run.engine),
    /** Where a file this scenario writes goes: .out/<engine>-<scenario>-<name>. */
    file: (suffix) => outFile(`${run.engine}-${name}-${suffix}`),
    shot: (suffix) => page.screenshot({ path: scenario.file(`${suffix}.png`) }),
    async finish({ failures = [] } = {}) {
      stopWatching();
      save(failures);
      await bounded(browser.close());
      // The result is on disk. A browser that wouldn't close must not keep `run` waiting.
      process.exit(0);
    },
  };

  const save = (failures) =>
    writeFileSync(
      run.results,
      JSON.stringify(
        {
          version: browser.version(),
          results,
          failures,
          casesRun: scenario.casesRun,
          restarts: scenario.restarts,
          reloads: scenario.reloads,
          discarded: scenario.discarded,
        },
        null,
        2
      )
    );

  // Before any scenario's own listeners, so a failed keep is judged on everything the page did before it.
  scenario.drafts = watchDrafts(scenario);

  // The same limit for everything outside a case, which fails the scenario. Inside one it is only the backstop.
  const stopWatching = watchProgress(
    () => (scenario.inCase ? STALL_MS * 3 : STALL_MS),
    async () => {
      check("scenario stalled", false, STALLED);
      await bounded(scenario.shot("stalled"));
      save([]);
      process.exit(0);
    }
  );
  return scenario;
}
