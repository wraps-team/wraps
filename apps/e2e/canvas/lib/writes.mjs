// Counts the editor's writes (ops and undo) and the renders that follow them.
import { onGivenUp as onPageGaveUp, wasGivenUp } from "./installed.mjs";

const WRITE = /\/editor\/(ops|drafts\/[^/]+\/undo)/;
const OPS_ONLY = /\/editor\/ops/;

/**
 * `onWrite` sees each write as it is sent, `onGivenUp` each write the page gave up on (its own 10 s limit), with the
 * reason. With
 * `undo: false` only ops are counted, so a wait for "one more write" after an Undo press lasts its full time.
 */
export function watchWrites(page, { onWrite, onGivenUp, undo = true } = {}) {
  const pattern = undo ? WRITE : OPS_ONLY;
  const isWrite = (r) => r.method() === "POST" && pattern.test(r.url());
  const writes = { sent: 0, done: 0, renderedAfter: 0 };
  page.on("request", (r) => {
    if (!isWrite(r)) return;
    writes.sent++;
    onWrite?.(r);
  });
  page.on("response", (r) => {
    if (isWrite(r.request()) && !wasGivenUp(page, r.request())) writes.done++;
    if (r.url().includes("/editor/render") && r.status() === 200) {
      writes.renderedAfter = writes.done;
    }
  });
  // A write the page gave up on is answered too, as far as waiting goes.
  onPageGaveUp(page, (r, reason) => {
    if (!isWrite(r)) return;
    writes.done++;
    onGivenUp?.(r, reason);
  });
  /** Every write so far answered, and a render after the last one is in the frame. */
  writes.settled = async (expect = 0) => {
    const sleep = (ms) => page.waitForTimeout(ms);
    const t0 = Date.now();
    while (writes.sent < expect && Date.now() - t0 < 30_000) await sleep(100);
    while (writes.done < writes.sent && Date.now() - t0 < 60_000)
      await sleep(200);
    while (writes.renderedAfter < writes.done && Date.now() - t0 < 90_000)
      await sleep(200);
    await sleep(2000);
  };
  return writes;
}
