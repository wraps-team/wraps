// `run`: each scenario in each engine, in its own process, then judged against its committed list.
import { execFileSync, spawn } from "node:child_process";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { CLI, GESTURES } from "./args.mjs";
import { INSTALLED } from "./firefox.mjs";
import { loadLogin } from "./login.mjs";
import { ensureOut, outFile, ROOT, readJson, SCENARIO_DIR } from "./paths.mjs";
import { probeEditor } from "./preflight.mjs";
import { describe, judge } from "./report.mjs";
import { serving } from "./servers.mjs";
import { smokeInstalled } from "./smoke.mjs";
import { ensureWebkit } from "./webkit.mjs";

const scenarioProcess = (scenario, run) =>
  new Promise((resolve) => {
    const child = spawn(
      process.execPath,
      [join(SCENARIO_DIR, `${scenario}.mjs`)],
      {
        stdio: "inherit",
        env: { ...process.env, CANVAS_RUN: JSON.stringify(run) },
      }
    );
    child.on("close", (code) => resolve(code));
  });

const git = (...args) =>
  execFileSync("git", args, { cwd: ROOT, encoding: "utf8" }).trim();

/**
 * The commit under test, marked when the code a run loads differs from it. `.claude` is left out: in a worktree it is a
 * link, which git reports as changed.
 */
function headLabel() {
  const head = git("rev-parse", "--short=9", "HEAD");
  const dirty = git("status", "--porcelain", "--", ":/apps", ":/packages");
  return dirty ? `${head} + uncommitted changes` : head;
}

export async function runScenarios({ engines, scenarios, only, from }) {
  const { base } = await serving();
  const login = loadLogin();
  if (!login) throw new Error(`no saved login. Run: ${CLI} setup`);
  ensureOut();
  const head = headLabel();
  const partial = only !== undefined || from !== undefined;
  const summary = [];
  const wsFor = async (engine) =>
    engine === "webkit" ? await ensureWebkit() : undefined;

  if (engines.includes(INSTALLED)) await smokeInstalled();
  const editor = await probeEditor({
    base,
    slug: login.slug,
    state: login.state,
    engine: engines[0],
    ws: await wsFor(engines[0]),
  });
  if (editor.state === "reloading") {
    console.log(
      `the dev server is in a reload loop: run \`${CLI} stop\`, then \`${CLI} serve\`; if it still loops, delete apps/web/.next/dev between the two`
    );
    return 1;
  }
  if (editor.state === "no outline") {
    console.log(
      `the editor never showed its outline (the page is at ${editor.path}), so no case was run. See ${outFile("web.log")}; a lost login needs \`${CLI} setup\``
    );
    return 1;
  }

  for (const engine of engines) {
    for (const scenario of scenarios) {
      if (GESTURES.includes(scenario) && engine !== INSTALLED) continue;
      const file = `${engine}-${scenario}-results.json`;
      rmSync(outFile(file), { force: true });
      console.log(`\n#### ${scenario} in ${engine}`);
      const t0 = Date.now();
      const ws = await wsFor(engine);
      const code = await scenarioProcess(scenario, {
        engine,
        ws,
        base,
        slug: login.slug,
        state: login.state,
        only,
        from,
        head,
        results: outFile(file),
      });
      const minutes = ((Date.now() - t0) / 60_000).toFixed(1);
      const result = readJson(file);
      if (code !== 0 || !result) {
        summary.push(
          `CRASH ${scenario} in ${engine}: exit ${code} after ${minutes} min`
        );
        // Exit 3 is a scenario that found the web server gone: nothing after it can run.
        if (code === 3) return finish(summary);
        continue;
      }
      const list = JSON.parse(
        readFileSync(join(SCENARIO_DIR, `${scenario}.checks.json`), "utf8")
      );
      const verdict = judge({ list, engine, result, partial });
      console.log(describe({ scenario, engine, head, result, verdict }));
      summary.push(
        `${verdict.ok ? "OK  " : "FAIL"} ${scenario} in ${engine}: ${verdict.passed}/${verdict.passed + verdict.failed.length}, ${verdict.missing.length} missing, ${verdict.skipped.length} skipped, ${verdict.restarts} restarts, ${minutes} min${partial ? " (partial, missing names not judged)" : ""}`
      );
    }
  }
  return finish(summary);
}

function finish(summary) {
  console.log(`\n${summary.join("\n")}`);
  return summary.every((line) => line.startsWith("OK")) ? 0 : 1;
}
