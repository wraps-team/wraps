// What every scenario starts and ends with. run.mjs passes the run in CANVAS_RUN and reads the result file back.
import { writeFileSync } from "node:fs";
import { results } from "./checks.mjs";
import { launch } from "./engines.mjs";
import { outFile } from "./paths.mjs";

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
    restarts: {},
    /** Failed checks a restart threw away. */
    discarded: [],
    sleep: (ms) => page.waitForTimeout(ms),
    /** Where a file this scenario writes goes: .out/<engine>-<scenario>-<name>. */
    file: (suffix) => outFile(`${run.engine}-${name}-${suffix}`),
    shot: (suffix) => page.screenshot({ path: scenario.file(`${suffix}.png`) }),
    async finish({ failures = [] } = {}) {
      writeFileSync(
        run.results,
        JSON.stringify(
          {
            version: browser.version(),
            results,
            failures,
            casesRun: scenario.casesRun,
            restarts: scenario.restarts,
            discarded: scenario.discarded,
          },
          null,
          2
        )
      );
      await browser.close();
    },
  };
  return scenario;
}
