// A scenario's checks and notes, in the order they happen.
import { progressed, tryStore } from "./stall.mjs";

export const results = [];

/** Records a line, unless it comes from a try that the no-progress limit already stopped. */
function record(result, line) {
  if (tryStore.getStore()?.over) {
    console.log(`(not counted, said after the no-progress limit) ${line}`);
    return;
  }
  progressed();
  results.push(result);
  console.log(line);
}

export const check = (name, ok, detail = "") =>
  record(
    { name, ok: !!ok, detail },
    `${ok ? "PASS" : "FAIL"} ${name}${detail ? ` (${detail})` : ""}`
  );

export const note = (name, detail) =>
  record({ name, note: true, detail }, `NOTE ${name} (${detail})`);
