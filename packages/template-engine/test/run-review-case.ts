// Runs one review case by index and prints its result as JSON: each case runs
// in its own process under `timeout`, so an input that hangs is recorded as a
// hang instead of stalling the suite. Usage: run-review-case.ts <2|3|4|5> <index>.
import { CASES as R2 } from "./review2-cases";
import { CASES as R3 } from "./review3-cases";
import { CASES as R4 } from "./review4-cases";
import { CASES as R5 } from "./review5-cases";

const cases =
  { "2": R2, "3": R3, "4": R4, "5": R5 }[process.argv[2] ?? ""] ?? R2;
const i = Number(process.argv[3]);
const c = cases[i];
if (c) {
  const r = await c.run();
  console.log(JSON.stringify({ i, name: c.name, ...r }));
} else {
  console.log(JSON.stringify({ count: cases.length }));
}
