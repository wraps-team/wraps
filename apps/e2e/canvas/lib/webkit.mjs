// WebKit runs in Playwright's image, as a server the scenarios connect to: its build doesn't run on every distribution.
import { execFileSync } from "node:child_process";
import { rmSync } from "node:fs";
import { createRequire } from "node:module";
import { basename } from "node:path";
import { outFile, ROOT, readJson, writeJson } from "./paths.mjs";
import { freePort, HOST, listening } from "./ports.mjs";

const STATE = "webkit.json";
/** The client and the server must be the same Playwright. */
const { version } = createRequire(import.meta.url)(
  "playwright-core/package.json"
);
const IMAGE = `mcr.microsoft.com/playwright:v${version}-noble`;
const NAME = `canvas-webkit-${basename(ROOT).replace(/[^\w.-]/g, "-")}`;

const docker = (...args) =>
  execFileSync("docker", args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();

function running(id) {
  try {
    return docker("inspect", "-f", "{{.State.Running}}", id) === "true";
  } catch {
    return false;
  }
}

/** The endpoint of this checkout's WebKit server, starting the container if it isn't up. `stop` removes it. */
export async function ensureWebkit() {
  const saved = readJson(STATE);
  if (saved && running(saved.id)) return `ws://${HOST}:${saved.port}/`;
  const port = await freePort();
  const id = docker(
    "run",
    "-d",
    "--rm",
    "--name",
    NAME,
    "--network",
    "host",
    "--init",
    IMAGE,
    "/bin/sh",
    "-c",
    `npx -y playwright@${version} run-server --port ${port} --host ${HOST}`
  );
  writeJson(STATE, { id, name: NAME, port });
  console.log(`webkit: container ${NAME} from ${IMAGE}`);
  const t0 = Date.now();
  // The first start pulls the image and downloads the package.
  while (!(await listening(port))) {
    if (!running(id) || Date.now() - t0 > 300_000) {
      throw new Error(`the WebKit server in ${NAME} did not come up`);
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
  return `ws://${HOST}:${port}/`;
}

/** Stops the container `ensureWebkit` recorded, and no other. */
export function stopWebkit() {
  const saved = readJson(STATE);
  if (!saved) return;
  if (running(saved.id)) {
    docker("stop", saved.id);
    console.log(`webkit: stopped container ${saved.name}`);
  }
  rmSync(outFile(STATE), { force: true });
}
