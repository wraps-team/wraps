// The web app and API the checks run against, on this checkout's own test database branch.
import { execFileSync, spawn } from "node:child_process";
import { closeSync, openSync, rmSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { CLI } from "./args.mjs";
import {
  API,
  ensureOut,
  outFile,
  ROOT,
  readJson,
  WEB,
  writeJson,
} from "./paths.mjs";
import { freePort, HOST, listening } from "./ports.mjs";
import { stopWebkit } from "./webkit.mjs";

const SERVERS = "servers.json";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * The connection string of this checkout's own test branch, or null. The resolver answers with the shared database
 * whenever it can't give a branch, so that answer is refused. Never printed.
 */
async function branchDatabaseUrl() {
  const load = (path) => import(pathToFileURL(path).href);
  // The resolver names the branch after the checkout it is run from.
  process.chdir(WEB);
  const { loadEnv } = await load(
    join(WEB, "node_modules/vite/dist/node/index.js")
  );
  const { resolveTestDatabaseUrl } = await load(
    join(ROOT, "scripts/test-db/resolve-branch.mjs")
  );
  const env = loadEnv("test", WEB, "");
  const url = await resolveTestDatabaseUrl(env.DATABASE_URL, env);
  return url && url !== env.DATABASE_URL ? url : null;
}

/** Packages the two apps import, and the canvas island: a stale one would test old code. */
function build() {
  const pnpm = (...args) =>
    execFileSync("pnpm", args, { cwd: ROOT, stdio: "inherit" });
  pnpm(
    "exec",
    "turbo",
    "run",
    "build",
    "--filter=@wraps/web^...",
    "--filter=@wraps/api^..."
  );
  pnpm(
    "--filter",
    "@wraps/web",
    "exec",
    "node",
    "scripts/build-canvas-island.mjs"
  );
}

/** What a PID is running, or "" when nothing is. */
function commandOf(pid) {
  try {
    return execFileSync("ps", ["-ww", "-o", "args=", "-p", String(pid)], {
      encoding: "utf8",
    }).trim();
  } catch {
    return "";
  }
}

const startedByUs = (server) => commandOf(server.pid) === server.command;

function groupAlive(pid) {
  try {
    process.kill(-pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** The ports of the running servers. Throws when `serve` hasn't started them or one is gone. */
export async function serving() {
  const state = readJson(SERVERS);
  const up =
    state &&
    state.servers.length === 2 &&
    state.servers.every(startedByUs) &&
    (await listening(state.web)) &&
    (await listening(state.api));
  if (!up) throw new Error(`the servers aren't running. Run: ${CLI} serve`);
  return {
    web: state.web,
    api: state.api,
    base: `http://${HOST}:${state.web}`,
  };
}

export async function serve({ webPort, apiPort }) {
  if (readJson(SERVERS)?.servers.some(startedByUs)) {
    console.log(`already serving. To start again, run: ${CLI} stop`);
    return 1;
  }
  const databaseUrl = await branchDatabaseUrl();
  if (!databaseUrl) {
    console.log(
      "refusing to serve: no test database branch of this checkout's own, and the shared database is never used. apps/web/.env.test needs DATABASE_URL, NEON_API_KEY and NEON_PROJECT_ID."
    );
    return 1;
  }
  build();

  const state = {
    web: webPort ?? (await freePort()),
    api: apiPort ?? (await freePort()),
    servers: [],
  };
  for (const port of [state.web, state.api]) {
    if (await listening(port)) {
      console.log(
        `port ${port} is in use. Pass another with --web-port or --api-port.`
      );
      return 1;
    }
  }
  const web = `http://${HOST}:${state.web}`;
  const api = `http://${HOST}:${state.api}`;
  const shell = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.startsWith("AWS_"))
  );
  const env = {
    ...shell,
    DATABASE_URL: databaseUrl,
    DATABASE_POOL_MAX: "10",
    WRAPS_ROLLOUT_TEMPLATE_EDITOR_ORGS: "*",
    BETTER_AUTH_URL: web,
    NEXT_PUBLIC_APP_URL: web,
    NEXT_PUBLIC_API_URL: api,
    WRAPS_API_URL: api,
    CORS_ORIGIN: web,
    PASSKEY_RP_ID: HOST,
    // Empty on purpose, and empty beats the env files: no captcha, no contact or event in Wraps' own account,
    // no analytics, no error reports.
    NEXT_PUBLIC_TURNSTILE_SITE_KEY: "",
    TURNSTILE_SECRET_KEY: "",
    WRAPS_API_KEY: "",
    NEXT_PUBLIC_POSTHOG_KEY: "",
    SENTRY_DSN: "",
    NEXT_PUBLIC_SENTRY_DSN: "",
    NEXT_TELEMETRY_DISABLED: "1",
  };

  ensureOut();
  const exited = [];
  const start = (name, cwd, command, args, extra = {}) => {
    const log = openSync(outFile(`${name}.log`), "a");
    const child = spawn(command, args, {
      cwd,
      env: { ...env, ...extra },
      detached: true,
      stdio: ["ignore", log, log],
    });
    closeSync(log);
    child.on("error", () => exited.push(name));
    child.on("exit", () => exited.push(name));
    child.unref();
    if (!child.pid) return;
    // Recorded as soon as it exists, so `stop` can reach it whatever happens next.
    state.servers.push({ name, pid: child.pid, command: commandOf(child.pid) });
    writeJson(SERVERS, state);
    console.log(`${name}: pid ${child.pid}, log ${outFile(`${name}.log`)}`);
  };
  // Next run by path under node, not through its shell shim, so its command stays what `stop` recorded.
  start("web", WEB, process.execPath, [
    join(WEB, "node_modules/next/dist/bin/next"),
    "dev",
    "--turbopack",
    "-H",
    HOST,
    "-p",
    String(state.web),
  ]);
  start(
    "api",
    API,
    "bun",
    ["run", "--env-file=../web/.env.local", "src/index.ts"],
    { PORT: String(state.api) }
  );

  const t0 = Date.now();
  while (!((await listening(state.web)) && (await listening(state.api)))) {
    if (exited.length || Date.now() - t0 > 180_000) {
      console.log(
        `${exited[0] ?? "a server"} did not come up; see the logs in ${outFile("")}`
      );
      await stop();
      return 1;
    }
    await sleep(500);
  }
  console.log(`serving web ${web} and api ${api}`);
  return 0;
}

export async function stop() {
  let failed = 0;
  try {
    stopWebkit();
  } catch (e) {
    // A container docker won't stop must not leave the servers running.
    console.log(
      `webkit: the container is still recorded: ${(e.stderr || e.message).trim()}`
    );
    failed = 1;
  }
  const code = await stopServers();
  return failed || code;
}

async function stopServers() {
  const state = readJson(SERVERS);
  if (!state) {
    console.log("no servers to stop");
    return 0;
  }
  for (const server of state.servers) {
    if (!startedByUs(server)) {
      console.log(
        `${server.name}: pid ${server.pid} is not running what was started, so it is not signalled`
      );
      continue;
    }
    // Each server leads its own process group, so its children go with it.
    process.kill(-server.pid, "SIGTERM");
    const t0 = Date.now();
    while (groupAlive(server.pid) && Date.now() - t0 < 15_000) await sleep(200);
    if (groupAlive(server.pid)) process.kill(-server.pid, "SIGKILL");
    console.log(`${server.name}: stopped pid ${server.pid}`);
  }
  await sleep(500);
  const busy = [];
  for (const port of [state.web, state.api]) {
    if (await listening(port)) busy.push(port);
  }
  if (busy.length) {
    console.log(
      `still listening on ${busy.join(", ")}; nothing else was signalled`
    );
    return 1;
  }
  rmSync(outFile(SERVERS), { force: true });
  console.log(`ports ${state.web} and ${state.api} are free`);
  return 0;
}
