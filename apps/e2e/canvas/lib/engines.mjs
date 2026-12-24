// The browser each engine name stands for.
import { chromium, firefox, webkit } from "playwright-core";

export const ENGINES = ["chromium", "webkit", "firefox"];

/** `ws` is the endpoint of the WebKit server in Docker; the other two are launched here. */
export function launch(engine, ws) {
  if (engine === "webkit") return webkit.connect(ws, { timeout: 60_000 });
  return { chromium, firefox }[engine].launch();
}
