// What the page does with its draft: the writes that change it, the reads of its tree and the keeps that save it.
//
// The editor keeps a draft 5 s after an edit, and again as the page is left. When the page is left while the first keep
// is still out, the browser drops its reply, so the page, which still holds the draft open, sends a second one. The API
// answers 404 because the first landed. That retry protects the edit, so such a 404 isn't a failed request, as long as
// all of these can be shown: the same draft had a keep before, the page was being left, no earlier keep had been
// answered when it began to leave, and the saved template holds what the draft held. It is noted each time. Anything
// less stays a failure. A keep sent again after its answer arrived would be a fault in the editor.
import { note } from "./checks.mjs";
import { postDataJSON } from "./installed.mjs";

const OPS = /\/editor\/ops$/;
const UNDO = /\/editor\/drafts\/([^/]+)\/undo$/;
const KEEP = /\/templates\/([^/]+)\/editor\/drafts\/[^/]+\/keep$/;
const TREE = /\/editor\/tree$/;

/** How long the editor is meant to wait, from the answer to a write, before it keeps the draft. */
const IDLE_KEEP_MS = 5000;

const clock = (ms) => new Date(ms).toISOString().slice(11, 23);

export function watchDrafts({ page, ctx, base, slug }) {
  /** Orders what the page does: each event takes the next number. */
  let at = 0;
  /** A write whose draft couldn't be told: no 404 after it can be shown to have lost nothing. */
  let unread = 0;
  let lastWrite = 0;
  let lastKeep = 0;
  /** Wall clock: when the last write was answered, and when the last keep was sent. */
  let answeredAt = 0;
  let keepSentAt = 0;
  let lastNavigation = 0;
  let navigating = false;
  /** By draft id: writes sent and unanswered, the last write event, and the last tree the page read of it. */
  const drafts = new Map();
  /** By keep URL, which names the draft: its requests, oldest first. A draft id lives in one page's memory. */
  const keeps = new Map();
  const sentKeep = new WeakMap();
  let undos = 0;
  const pending = [];

  const draft = (id) => {
    if (!drafts.has(id)) drafts.set(id, { out: 0, written: 0, tree: null });
    return drafts.get(id);
  };
  /** The draft a write changes, or null for a request that writes nothing. */
  const writes = (request) => {
    if (request.method() !== "POST") return null;
    const { pathname } = new URL(request.url());
    const undo = UNDO.exec(pathname);
    if (undo) {
      undos += 1;
      return undo[1];
    }
    return OPS.test(pathname) ? postDataJSON(request).turnId : null;
  };
  /** The draft each write and tree read in flight belongs to, and when a tree read was sent. */
  const sentWrite = new WeakMap();
  const sentRead = new WeakMap();

  page.on("request", (request) => {
    if (request.isNavigationRequest() && request.frame() === page.mainFrame()) {
      at += 1;
      lastNavigation = at;
      navigating = true;
      return;
    }
    const url = new URL(request.url());
    const turnId = url.searchParams.get("turnId");
    if (request.method() === "GET" && TREE.test(url.pathname) && turnId) {
      at += 1;
      sentRead.set(request, { turnId, at });
    } else if (request.method() === "POST" && KEEP.test(url.pathname)) {
      at += 1;
      lastKeep = at;
      keepSentAt = Date.now();
      if (!keeps.has(request.url())) keeps.set(request.url(), []);
      const earlier = keeps.get(request.url());
      const keep = {
        request,
        at,
        time: new Date().toISOString().slice(11, 23),
        leaving:
          navigating || (earlier.length > 0 && lastNavigation > earlier[0].at),
        /** The navigation the page was leaving by, when it was. */
        navigation: lastNavigation,
      };
      earlier.push(keep);
      sentKeep.set(request, keep);
    } else {
      let id;
      try {
        id = writes(request);
      } catch (e) {
        at += 1;
        lastWrite = at;
        unread = at;
        console.log(`could not tell which draft a write changed: ${e.message}`);
        return;
      }
      if (!id) return;
      at += 1;
      lastWrite = at;
      const written = draft(id);
      written.out += 1;
      written.written = at;
      sentWrite.set(request, written);
    }
  });
  page.on("response", (response) => {
    const request = response.request();
    const keep = sentKeep.get(request);
    if (keep) {
      at += 1;
      keep.answered = at;
    }
    const written = sentWrite.get(request);
    if (written) {
      at += 1;
      written.out -= 1;
      written.written = at;
      answeredAt = Date.now();
    }
    const read = sentRead.get(request);
    if (read && response.status() === 200) {
      // Read at once: a page that is then left no longer has the body.
      draft(read.turnId).tree = {
        at: read.at,
        body: response.json().catch(() => null),
      };
    }
  });
  page.on("framenavigated", (frame) => {
    if (frame === page.mainFrame()) navigating = false;
  });

  /** The note to print if `response` is the 404 of a late second keep that lost nothing, otherwise null. */
  async function lateKeep(response) {
    const request = response.request();
    const sent = keeps.get(request.url()) ?? [];
    const mine = sent.findIndex((k) => k.request === request);
    if (mine < 1 || !sent[mine].leaving) return null;
    // Compared with the navigation, not with this keep: a reply the browser drops on the way out counts as none.
    if (sent.slice(0, mine).some((k) => k.answered < sent[mine].navigation))
      return null;
    const templateId = KEEP.exec(new URL(request.url()).pathname)[1];
    const turnId = decodeURIComponent(request.url().split("/").at(-2));
    const { out, written, tree } = drafts.get(turnId) ?? {};
    // The page's last read of the draft has to be from after its last write, or it says nothing about that write.
    if (!tree || out !== 0 || tree.at < written || tree.at < unread)
      return null;
    const held = await tree.body;
    const saved = await ctx.request.get(
      `${base}/api/${slug}/emails/templates/${templateId}/editor/tree`,
      { timeout: 60_000 }
    );
    if (!(held?.nodes?.length && saved.ok())) return null;
    const { nodes } = await saved.json();
    if (JSON.stringify(nodes) !== JSON.stringify(held.nodes)) return null;
    return `template ${templateId}: /keep sent at ${sent[0].time} and again at ${sent[mine].time} as the page was left; the saved template's ${nodes.length} nodes are the draft's`;
  }

  return {
    /**
     * Why Undo has nothing left to take back, when a keep was sent since the last write, otherwise null. A keep sent
     * too soon after the write's answer is the editor's doing; a later one means the script was too slow.
     */
    keptSinceEdit() {
      if (lastKeep <= lastWrite) return null;
      const waited = keepSentAt - answeredAt;
      const after = `${(waited / 1000).toFixed(1)} s after the last write was answered (answer ${clock(answeredAt)}, /keep ${clock(keepSentAt)})`;
      return waited < IDLE_KEEP_MS
        ? `the editor kept the draft ${after}, sooner than its 5 s, so Undo went off early`
        : `the draft was already kept, ${after}: the script was too slow to undo`;
    },
    /** How many undo requests the page has sent. */
    undos: () => undos,
    /** Calls `fail(body)` for a failed editor request, unless it is a late second keep that lost nothing. */
    failUnlessLateKeep(response, fail) {
      // Read at once: a page that is then left no longer has the body.
      const body = response.text().catch(() => "");
      const { pathname } = new URL(response.url());
      const late =
        response.status() === 404 && KEEP.test(pathname)
          ? lateKeep(response).catch((e) => {
              console.log(`could not judge a keep's 404: ${e.message}`);
              return null;
            })
          : Promise.resolve(null);
      pending.push(
        late.then(async (why) =>
          why
            ? note("a late second /keep is not counted as failed", why)
            : fail(await body)
        )
      );
    },
    /** Resolves once every failure so far is recorded or noted. Await it before counting failures. */
    judged: () => Promise.all(pending),
  };
}
