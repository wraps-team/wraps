// The no-progress limit. A driver call on a lost frame can wait forever, so `run` watches for PASS, FAIL and NOTE lines.
import { AsyncLocalStorage } from "node:async_hooks";

/** How long a case, or a scenario outside its cases, may go without such a line. */
export const STALL_MS = 5 * 60_000;
/** How long a stopped case's pending calls get to fail once its page is gone, before it is left behind. */
export const SETTLE_MS = 200_000;
export const STALLED = `no PASS, FAIL or NOTE line for ${STALL_MS / 60_000} minutes`;

/** The try a check comes from. One that hit the limit is `over`, and what it says later doesn't count. */
export const tryStore = new AsyncLocalStorage();

let at = Date.now();
export const progressed = () => {
  at = Date.now();
};
export const idleFor = () => Date.now() - at;

/** Calls `onStall` once if `limit()` passes without progress. Returns the stop function. */
export function watchProgress(limit, onStall) {
  const timer = setInterval(() => {
    if (idleFor() < limit()) return;
    clearInterval(timer);
    onStall();
  }, 1000);
  return () => clearInterval(timer);
}

/** `promise`, or `undefined` after `ms`: for cleanup calls that could hang themselves. A failure is `undefined` too. */
export function bounded(promise, ms = 30_000) {
  let timer;
  return Promise.race([
    promise.catch(() => undefined),
    new Promise((resolve) => {
      timer = setTimeout(resolve, ms);
    }),
  ]).finally(() => clearTimeout(timer));
}
