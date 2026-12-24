// The machine's own Firefox, as every launch of it here is made: headless, with a HOME of its own and no display, so
// a Firefox the person has running, and its profile, are never touched.
import { mkdirSync } from "node:fs";
import { outFile } from "./paths.mjs";

export const INSTALLED = "firefox-installed";
export const FIREFOX = "/usr/bin/firefox";

/** What would lead the browser to the person's own session or settings. */
const PERSONAL = [
  "DISPLAY",
  "WAYLAND_DISPLAY",
  "MOZ_ENABLE_WAYLAND",
  "XDG_CONFIG_HOME",
  "XDG_CACHE_HOME",
  "XDG_DATA_HOME",
  "XDG_RUNTIME_DIR",
  "DBUS_SESSION_BUS_ADDRESS",
];

export function firefoxEnv() {
  const home = outFile("firefox-home");
  mkdirSync(home, { recursive: true });
  const env = { ...process.env, HOME: home };
  for (const key of PERSONAL) delete env[key];
  return env;
}
