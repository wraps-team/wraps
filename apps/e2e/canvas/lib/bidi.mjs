// The installed Firefox over WebDriver BiDi, with no Playwright between: one `input.performActions` command can then
// hold a whole gesture, so a double-click is a double-click.
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { FIREFOX, firefoxEnv } from "./firefox.mjs";
import { ensureOut, outFile } from "./paths.mjs";
import { freePort } from "./ports.mjs";
import { bounded } from "./stall.mjs";

/** No command here takes this long unless the browser has stopped answering. */
const COMMAND_MS = 200_000;

/** Starts Firefox on an empty profile and opens a session. `close` stops the process this started. */
export async function startFirefox() {
  ensureOut();
  const profile = mkdtempSync(outFile("bidi-profile-"));
  const port = await freePort();
  const child = spawn(
    FIREFOX,
    [
      "--headless",
      "--no-remote",
      "--profile",
      profile,
      `--remote-debugging-port=${port}`,
    ],
    { env: firefoxEnv(), stdio: ["ignore", "pipe", "pipe"] }
  );
  const exited = new Promise((resolve) => child.once("exit", resolve));
  const kill = () => child.kill("SIGKILL");
  process.once("exit", kill);
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
    process.once(signal, () => process.exit(1));
  }
  const close = async () => {
    child.kill("SIGTERM");
    await bounded(exited, 15_000);
    if (child.exitCode === null && child.signalCode === null) kill();
    await bounded(exited, 5000);
    rmSync(profile, { recursive: true, force: true });
  };

  try {
    let said = "";
    const url = await new Promise((resolve, reject) => {
      const read = (data) => {
        said += data;
        const found = /WebDriver BiDi listening on (ws:\S+)/.exec(said);
        if (found) resolve(found[1]);
      };
      child.stdout.on("data", read);
      child.stderr.on("data", read);
      child.once("error", reject);
      child.once("exit", (code) =>
        reject(new Error(`Firefox exited (${code}) before it listened`))
      );
      setTimeout(
        () => reject(new Error("Firefox did not listen within 120 s")),
        120_000
      ).unref();
    });

    const ws = new WebSocket(`${url}/session`);
    await new Promise((resolve, reject) => {
      ws.onopen = resolve;
      ws.onerror = () => reject(new Error(`no connection to ${url}`));
    });
    let id = 0;
    const waiting = new Map();
    ws.onmessage = (message) => {
      const data = JSON.parse(message.data);
      const reply = waiting.get(data.id);
      if (!reply) return;
      waiting.delete(data.id);
      clearTimeout(reply.timer);
      if (data.type === "success") reply.resolve(data.result);
      else reply.reject(new Error(`${data.error} ${data.message}`));
    };
    const send = (method, params = {}) =>
      new Promise((resolve, reject) => {
        id += 1;
        const timer = setTimeout(
          () => reject(new Error(`${method} did not answer`)),
          COMMAND_MS
        );
        waiting.set(id, { resolve, reject, timer });
        ws.send(JSON.stringify({ id, method, params }));
      });
    const session = await send("session.new", { capabilities: {} });
    return {
      version: session.capabilities.browserVersion,
      send,
      async close() {
        await bounded(send("session.end"), 10_000);
        ws.close();
        await close();
      },
    };
  } catch (e) {
    await close();
    throw e;
  }
}
