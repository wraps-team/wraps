// The command line of run.mjs.
import { parseArgs } from "node:util";
import { ENGINES } from "./engines.mjs";
import { INSTALLED } from "./firefox.mjs";

/** Real gestures over WebDriver BiDi: these run in firefox-installed alone. */
export const GESTURES = [
  "real-inspector",
  "real-outline",
  "real-slash",
  "real-padding",
  "real-columns",
];
export const SCENARIOS = [
  "rich-text",
  "inspector",
  "outline",
  "slash",
  "toolbar",
  "padding",
  "columns",
  ...GESTURES,
];
const COMMANDS = ["serve", "setup", "run", "stop"];
export const CLI = "pnpm --filter @wraps/e2e canvas";

export class UsageError extends Error {}

const oneOf = (flag, value, allowed, example) => {
  if (value === undefined || allowed.includes(value)) return value;
  throw new UsageError(
    `${flag} must be one of ${allowed.join(", ")}, not "${value}". Try: ${CLI} ${example}`
  );
};

const port = (flag, value) => {
  if (value === undefined) return;
  const n = Number(value);
  if (Number.isInteger(n) && n > 0 && n < 65_536) return n;
  throw new UsageError(
    `${flag} must be a port number, not "${value}". Try: ${CLI} serve ${flag} 4000`
  );
};

export function parse(argv) {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        engine: { type: "string" },
        scenario: { type: "string" },
        only: { type: "string" },
        from: { type: "string" },
        "web-port": { type: "string" },
        "api-port": { type: "string" },
      },
    });
  } catch (e) {
    throw new UsageError(`${e.message}. Try: ${CLI} run --scenario slash`);
  }
  const { values, positionals } = parsed;
  const [command, ...rest] = positionals;
  if (!COMMANDS.includes(command) || rest.length) {
    throw new UsageError(
      `Give one command: ${COMMANDS.join(", ")}. Try: ${CLI} serve`
    );
  }
  const engine = oneOf(
    "--engine",
    values.engine,
    ENGINES,
    "run --engine chromium"
  );
  const scenario = oneOf(
    "--scenario",
    values.scenario,
    SCENARIOS,
    "run --scenario slash"
  );
  const scenarios = scenario ? [scenario] : SCENARIOS;
  const { only, from } = values;
  for (const [flag, value] of [
    ["--only", only],
    ["--from", from],
  ]) {
    if (value === "") {
      throw new UsageError(
        `${flag} needs a value. Try: ${CLI} run --scenario slash --only scroll`
      );
    }
  }
  if (
    (only !== undefined || from !== undefined) &&
    scenarios.includes("rich-text")
  ) {
    throw new UsageError(
      `rich-text is one flow and takes no --only or --from: name another scenario, e.g. ${CLI} run --scenario slash --only scroll`
    );
  }
  const gesture = GESTURES.includes(scenario);
  if (gesture && engine && engine !== INSTALLED) {
    throw new UsageError(
      `${scenario} runs in ${INSTALLED} alone, not "${engine}". Try: ${CLI} run --scenario ${scenario}`
    );
  }
  const all = gesture ? [INSTALLED] : ENGINES;
  return {
    command,
    engines: engine ? [engine] : all,
    scenarios,
    only,
    from,
    webPort: port("--web-port", values["web-port"]),
    apiPort: port("--api-port", values["api-port"]),
  };
}
