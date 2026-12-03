// Runs one review-2 case by index and prints its result as JSON. Used by the
// red run: each case runs in its own process under `timeout`, so an input
// that hangs is recorded as a hang instead of stalling the suite.
import { CASES } from "./review2-cases";

const i = Number(process.argv[2]);
const c = CASES[i];
if (c) {
  const r = await c.run();
  console.log(JSON.stringify({ i, name: c.name, ...r }));
} else {
  console.log(JSON.stringify({ count: CASES.length }));
}
