// 087 review 2: every hostile input, run in-process with a per-test timeout.
// The red run (on f3d225b8) ran the same cases one per child process under
// `timeout`, because several hung there; see test/run-review2-case.ts.
import { describe, expect, it } from "vitest";
import { guardIntrinsics } from "./intrinsics";
import { CASES } from "./review2-cases";

guardIntrinsics();

describe("review 2 inputs are refused or bounded", () => {
  it.each(CASES.map((c) => [c.name, c] as const))(
    "%s",
    async (_name, c) => {
      const r = await c.run();
      expect(r, r.detail).toMatchObject({ ok: true });
    },
    20_000
  );
});
