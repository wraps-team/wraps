// What Playwright can't do with the installed Firefox, which it drives over WebDriver BiDi, stood in for in that engine
// only. Scenarios call these in every engine; anywhere else each one is the driver's own call.
//
// - A double-click never fires `dblclick`: each pointer event goes as its own command. The editor is opened by two real
//   clicks and a dispatched `dblclick`.
// - A request's body reads as null: the page's `fetch` hands each one to Node as it is sent.
// - `requestfailed` never fires for a request a route holds that the page gives up on: `fetch` reports that too.
// - `route.fetch` of a POST hangs unless it is given the body.
import { INSTALLED } from "./firefox.mjs";

/** A frame read in the installed Firefox has taken 4.8 s with the frame still alive. */
export const frameReadMs = (engine) => (engine === INSTALLED ? 15_000 : 5000);

/** By browser context: the bodies the page sent and the give-ups it saw. */
const contexts = new WeakMap();

const keyOf = (method, url) => `${method} ${url}`;

/** In the page. Each request that isn't a GET, before it leaves, and each one `fetch` then rejects. */
const SHIM = () => {
  if (window !== window.top) return;
  const real = window.fetch.bind(window);
  const doc = Math.random().toString(36).slice(2);
  let sent = 0;
  const tell = (message) => window.__canvasFetch?.(message).catch(() => {});
  window.fetch = (input, init) => {
    const method = String(init?.method ?? input?.method ?? "GET").toUpperCase();
    if (method === "GET") return real(input, init);
    sent += 1;
    const id = `${doc}-${sent}`;
    const url = new URL(input?.url ?? input, location.href).href;
    const body = typeof init?.body === "string" ? init.body : null;
    tell({ id, method, url, body });
    return real(input, init).catch((error) => {
      tell({ id, gaveUp: error?.name ?? String(error) });
      throw error;
    });
  };
};

/** Call before the context's first page: it sees every request and script from then on. */
export async function installGaps(context, engine) {
  if (engine !== INSTALLED) return;
  const state = {
    /** Sent and not yet matched to the driver's request, oldest first, by method and URL. */
    waiting: new Map(),
    byId: new Map(),
    byRequest: new WeakMap(),
    listeners: new Set(),
    given: new WeakSet(),
  };
  contexts.set(context, state);
  await context.exposeBinding("__canvasFetch", (_source, message) => {
    if (message.gaveUp) {
      const entry = state.byId.get(message.id);
      if (!entry) return;
      entry.gaveUp = message.gaveUp;
      if (entry.request) giveUp(state, entry.request, message.gaveUp);
      return;
    }
    const entry = { ...message };
    state.byId.set(message.id, entry);
    const key = keyOf(message.method, message.url);
    if (!state.waiting.has(key)) state.waiting.set(key, []);
    state.waiting.get(key).push(entry);
  });
  await context.addInitScript(SHIM);
  // Before any page's own listeners, so requests are matched in the order they were sent.
  context.on("request", (request) => entryOf(state, request));
  context.on("requestfailed", (request) =>
    giveUp(state, request, request.failure()?.errorText)
  );
}

/** The record of what the page sent for this request. The binding's message arrives before the driver's event. */
function entryOf(state, request) {
  if (state.byRequest.has(request)) return state.byRequest.get(request);
  if (request.method() === "GET") return;
  const entry = state.waiting
    .get(keyOf(request.method(), request.url()))
    ?.shift();
  if (!entry) return;
  state.byRequest.set(request, entry);
  entry.request = request;
  if (entry.gaveUp) giveUp(state, request, entry.gaveUp);
  return entry;
}

/** Once for each request, whether `fetch` or the driver says it first. */
function giveUp(state, request, reason) {
  if (state.given.has(request)) return;
  state.given.add(request);
  for (const listener of state.listeners) listener(request, reason);
}

const stateOf = (request) => contexts.get(request.frame().page().context());

/** `request.postData()`. */
export function postData(request) {
  const state = stateOf(request);
  if (!state) return request.postData();
  return entryOf(state, request)?.body ?? null;
}

/** `request.postDataJSON()`. */
export function postDataJSON(request) {
  if (!stateOf(request)) return request.postDataJSON();
  const body = postData(request);
  if (body === null) {
    throw new Error(
      `no body was recorded for ${request.method()} ${request.url()}`
    );
  }
  return JSON.parse(body);
}

/** `route.fetch()`. */
export function routeFetch(route) {
  const request = route.request();
  if (!stateOf(request)) return route.fetch();
  const body = postData(request);
  return route.fetch(body === null ? {} : { postData: body });
}

/** Calls `listener(request, reason)` for each request the page gave up on. */
export function onGivenUp(page, listener) {
  const state = contexts.get(page.context());
  if (state) state.listeners.add(listener);
  else {
    page.on("requestfailed", (r) => listener(r, r.failure()?.errorText));
  }
}

/** Whether an answer that arrives now is for a request already counted as given up. */
export const wasGivenUp = (page, request) =>
  !!contexts.get(page.context())?.given.has(request);

/** Opens the text editor on `locator`: a double-click, or what stands in for one. */
export async function openEditor(engine, locator, options) {
  if (engine !== INSTALLED) return locator.dblclick(options);
  await locator.click(options);
  await locator.click(options);
  const at = await locator.evaluate((el) => {
    const box = el.getBoundingClientRect();
    return {
      clientX: box.x + box.width / 2,
      clientY: box.y + box.height / 2,
    };
  });
  await locator.dispatchEvent("dblclick", { ...at, detail: 2 }, options);
}
