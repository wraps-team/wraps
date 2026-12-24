// The case loop: a case whose canvas frame the driver lost is run again, up to three times. A case that stops saying
// anything is stopped: run again if its frame is lost, failed if it isn't.
import { check, note, results } from "./checks.mjs";
import { frameAnswers } from "./frame.mjs";
import {
  bounded,
  progressed,
  SETTLE_MS,
  STALL_MS,
  STALLED,
  tryStore,
  watchProgress,
} from "./stall.mjs";

/** Runs one try. Resolves to `{}`, `{ error }`, or `{ stalled: true, lost }`. */
async function tryCase(scenario, name, body) {
  const { page } = scenario;
  const state = { over: false };
  progressed();
  let stop;
  const stall = new Promise((resolve) => {
    stop = watchProgress(
      () => STALL_MS,
      () => resolve({ stalled: true })
    );
  });
  const work = tryStore
    .run(state, async () => body())
    .then(
      () => ({}),
      (error) => ({ error })
    );
  const outcome = await Promise.race([work, stall]);
  stop();
  if (!outcome.stalled) return outcome;

  state.over = true;
  const lost = !(await frameAnswers(page));
  console.log(
    `STALLED ${name}: ${STALLED}; the canvas frame ${lost ? "is lost" : "answers"}`
  );
  await bounded(scenario.shot(`${name.replaceAll(" ", "-")}-stalled`));
  // Leaving the page fails whatever was waiting on it, so the case can't drive the next one.
  await bounded(page.goto("about:blank"));
  if ((await bounded(work, SETTLE_MS)) === undefined)
    console.log(`STALLED ${name}: left behind, it never returned`);
  progressed();
  return { stalled: true, lost };
}

/**
 * `cases` is a list of [name, body]. `attempt` is called before each try and returns the test of whether that try's
 * error is a lost frame, so the case should start again.
 */
export async function runCases(scenario, cases, { attempt }) {
  const { page, only, from } = scenario;
  const matches = (name) =>
    !only || name.toLowerCase().includes(only.toLowerCase());
  let reached = !from;
  for (const [name, body] of cases) {
    reached ||= name === from;
    if (!(reached && matches(name))) continue;
    console.log(`== ${name}`);
    scenario.section = name;
    scenario.casesRun++;
    scenario.inCase = true;
    for (let tries = 1; ; tries++) {
      const start = results.length;
      const lostFrame = attempt();
      const { error, stalled, lost } = await tryCase(scenario, name, body);
      if (!(error || stalled)) break;
      await bounded(page.unroute("**/editor/ops"));
      await bounded(page.unroute("**/editor/tree*"));
      await bounded(page.mouse.up());
      const why = stalled ? STALLED : error.message.split("\n")[0];
      if (
        why.includes("ECONNREFUSED") ||
        why.includes("ERR_CONNECTION_REFUSED")
      ) {
        console.log(`ABORT: the web server is gone (${why})`);
        process.exit(3);
      }
      if (tries < 4 && (stalled ? lost : lostFrame(error))) {
        const dropped = results.splice(start);
        scenario.discarded.push(
          ...dropped
            .filter((r) => !(r.note || r.ok))
            .map((r) => ({
              case: name,
              try: tries,
              name: r.name,
              detail: r.detail,
            }))
        );
        results.push(...dropped.filter((r) => r.note));
        scenario.restarts[name] = tries;
        note(
          `${name}: the canvas frame was lost, case started again (${tries} of 3)`,
          why
        );
        continue;
      }
      check(`${name}: threw`, false, why);
      if (!stalled)
        await bounded(scenario.shot(`${name.replaceAll(" ", "-")}-error`));
      break;
    }
    scenario.inCase = false;
    progressed();
  }
}
