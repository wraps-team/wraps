// The browser each engine name stands for.
import { chromium, firefox, webkit } from "playwright-core";
import { FIREFOX, firefoxEnv, INSTALLED } from "./firefox.mjs";

export const ENGINES = ["chromium", "webkit", "firefox", INSTALLED];

/** `ws` is the endpoint of the WebKit server in Docker; the others are launched here. */
export function launch(engine, ws) {
  if (engine === "webkit") return webkit.connect(ws, { timeout: 60_000 });
  if (engine === INSTALLED) {
    // Without the channel Playwright speaks its own protocol, which only its own Firefox build understands.
    return firefox.launch({
      channel: "moz-firefox",
      executablePath: FIREFOX,
      headless: true,
      args: ["--no-remote"],
      env: firefoxEnv(),
    });
  }
  return { chromium, firefox }[engine].launch();
}
