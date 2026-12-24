// Reads of the canvas frame that notice a lost one, and a hold on the ops route.
import { bounded } from "./stall.mjs";

export class FrameLost extends Error {}

export const canvasFrame = (page) =>
  page.frameLocator('iframe[title="Template canvas"]');

/** The lost-frame probe: a frame locator call answers within 5 s. */
export const frameAnswers = async (page) =>
  (await bounded(canvasFrame(page).locator("body").count(), 5000)) !==
  undefined;

/** A canvas read; Playwright's Firefox can lose a live srcdoc frame, and then every frame call hangs. */
export async function inCanvas(read) {
  const value = await Promise.race([
    read().then(
      (v) => ({ v }),
      (e) => ({ e })
    ),
    new Promise((r) => setTimeout(() => r(null), 15_000)),
  ]);
  if (!value || value.e) {
    throw new FrameLost(value?.e?.message ?? "the canvas did not answer");
  }
  return value.v;
}

/** Holds each /ops request until released; `release(i, reply)` lets the i-th go, or answers it. */
export async function gate(page) {
  const held = [];
  const handler = async (route) => {
    const reply = await new Promise((resolve) => held.push(resolve));
    if (reply) await route.fulfill(reply);
    else await route.continue();
  };
  await page.route("**/editor/ops", handler);
  return {
    held: () => held.length,
    async arrived(n) {
      const t0 = Date.now();
      while (held.length < n && Date.now() - t0 < 30_000)
        await page.waitForTimeout(100);
      return held.length >= n;
    },
    release: (i, reply) => held[i](reply),
    off: () => page.unroute("**/editor/ops", handler),
  };
}

export const REFUSAL = {
  status: 422,
  contentType: "application/json",
  body: JSON.stringify({
    error: "invalid_op",
    message: "refused by the browser check",
  }),
};
