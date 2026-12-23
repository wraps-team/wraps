// The case loop: a case whose canvas frame the driver lost is run again, up to three times.
import { check, note, results } from "./checks.mjs";

/**
 * `cases` is a list of [name, body]. `attempt` is called before each try and returns the test of whether that try's
 * error is a lost frame, so the case should start again.
 */
export async function runCases(scenario, cases, { attempt }) {
  const { page, only, from } = scenario;
  const matches = (name) => !only || name.toLowerCase().includes(only.toLowerCase());
  let reached = !from;
  for (const [name, body] of cases) {
    reached ||= name === from;
    if (!(reached && matches(name))) continue;
    console.log(`== ${name}`);
    scenario.section = name;
    scenario.casesRun++;
    for (let tries = 1; ; tries++) {
      const start = results.length;
      const lostFrame = attempt();
      try {
        await body();
        break;
      } catch (e) {
        await page.unroute("**/editor/ops").catch(() => {});
        await page.unroute("**/editor/tree*").catch(() => {});
        await page.mouse.up().catch(() => {});
        const why = e.message.split("\n")[0];
        if (why.includes("ECONNREFUSED") || why.includes("ERR_CONNECTION_REFUSED")) {
          console.log(`ABORT: the web server is gone (${why})`);
          process.exit(3);
        }
        if (tries < 4 && lostFrame(e)) {
          const dropped = results.splice(start);
          scenario.discarded.push(
            ...dropped
              .filter((r) => !(r.note || r.ok))
              .map((r) => ({ case: name, try: tries, name: r.name, detail: r.detail }))
          );
          results.push(...dropped.filter((r) => r.note));
          scenario.restarts[name] = tries;
          note(`${name}: the canvas frame was lost, case started again (${tries} of 3)`, why);
          continue;
        }
        check(`${name}: threw`, false, why);
        await scenario.shot(`${name.replaceAll(" ", "-")}-error`).catch(() => {});
        break;
      }
    }
  }
}
