// The signed-in account `setup` leaves behind: its cookies and its organization's slug.
import { existsSync } from "node:fs";
import { outFile, readJson, writeJson } from "./paths.mjs";

export const STATE_FILE = outFile("state.json");

export function loadLogin() {
  const login = readJson("login.json");
  return login && existsSync(STATE_FILE)
    ? { ...login, state: STATE_FILE }
    : null;
}

export async function saveLogin(context, slug) {
  await context.storageState({ path: STATE_FILE });
  writeJson("login.json", { slug });
}
