// 087 reviews 2, 3, 4 and 5: every hostile input, run in-process with a per-test
// timeout. The red runs (on f3d225b8 and 48c21cac) ran the same cases one
// per child process under `timeout`, because several hung there; see
// test/run-review-case.ts.
import { describe, expect, it } from "vitest";
import { guardIntrinsics } from "./intrinsics";
import { CASES as R2 } from "./review2-cases";
import { CASES as R3 } from "./review3-cases";
import { CASES as R4 } from "./review4-cases";
import { CASES as R5 } from "./review5-cases";

guardIntrinsics();

// Each case's bound is CPU time, checked inside the case (see review3-cases.ts),
// so it holds at any load. This timeout is not a bound on anything: most cases
// are synchronous, which Vitest cannot interrupt, so it only reports after the
// call returns. It has to outlast the wall time a loaded machine needs for the
// CPU a case costs (a 15 MB verifyHtml: ~5 s of CPU, 30-60 s of wall at load
// 60-100), and still end a case that awaits something that never settles.
const CASE_WALL_ALLOWANCE_MS = 300_000;

describe.each([
  ["review 2", R2],
  ["review 3", R3],
  ["review 4", R4],
  ["review 5", R5],
])("%s inputs are refused or bounded", (_review, cases) => {
  it.each(cases.map((c) => [c.name, c] as const))(
    "%s",
    async (_name, c) => {
      const r = await c.run();
      expect(r, r.detail).toMatchObject({ ok: true });
    },
    CASE_WALL_ALLOWANCE_MS
  );
});
