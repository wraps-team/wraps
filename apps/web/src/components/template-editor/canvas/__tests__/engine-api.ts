// The editor API as a test's stand-in for `fetch`, over the real engine.

import { act } from "@testing-library/react";
import {
  apply,
  bundleHash,
  type ModuleSet,
  OpError,
} from "@wraps/template-engine";
import { vi } from "vitest";
import { canvasTree, sourceOf } from "./engine-tree";

const BASE = "/api/acme/emails/templates/tpl_1/editor";

type Reply = { status: number; body: unknown };
type Call = { path: string; body: Record<string, unknown> | undefined };

/** The API over the real engine. `hold()` keeps the next op until it is released. */
export function engineApi(first: ModuleSet) {
  let start = first;
  let ms = first;
  /** What the template was before each staged seq. */
  const staged: { seq: number; before: ModuleSet }[] = [];
  let seq = 0;
  let held: Promise<Reply | undefined> | null = null;
  let heldUndo: Promise<void> | null = null;
  let treeFails = 0;
  let treeDownUntil = 0;
  let opsSeen = 0;
  /** The next call of this kind finds the draft gone, and the template as it was. */
  let gone: "read" | "undo" | null = null;
  /** The next keep answers this instead, and the template is `now`. */
  let keepReply: { status: 404 | 409; now: ModuleSet } | null = null;
  let unreadable = false;
  let rendersHeld: Promise<void> | null = null;
  let renderFails = false;
  /** Renders differ when the template does, as the real route's do. */
  let rendersBySource = false;
  const discard = (): Reply => {
    gone = null;
    ms = start;
    staged.length = 0;
    return { status: 404, body: {} };
  };
  const calls: Call[] = [];
  const ok = (body: unknown): Reply => ({ status: 200, body });

  const ops = (body: Record<string, unknown>): Reply => {
    try {
      const next = apply(ms, body.ops as unknown[], {
        bundleHash: body.bundleHash as string,
      }).moduleSet;
      seq += 1;
      staged.push({ seq, before: ms });
      ms = next;
    } catch (err) {
      if (err instanceof OpError) {
        return {
          status: 422,
          body: { error: "invalid_op", message: err.message },
        };
      }
      return { status: 409, body: { error: "conflict" } };
    }
    return ok({ seq, turnId: body.turnId, bundleHash: bundleHash(ms) });
  };

  const answer = async ({ path, body }: Call): Promise<Reply> => {
    if (path.startsWith("/tree")) {
      if (gone === "read" && path.includes("turnId")) {
        return discard();
      }
      if (treeDownUntil > opsSeen || treeFails > 0) {
        treeFails -= 1;
        return { status: 500, body: {} };
      }
      return ok(canvasTree(ms));
    }
    if (path === "/ops") {
      const wait = held;
      held = null;
      opsSeen += 1;
      // A held op either goes through or gets the reply the test gave.
      const reply = (await wait) ?? ops(body as Record<string, unknown>);
      if (unreadable) {
        unreadable = false;
        return ok({});
      }
      return reply;
    }
    if (path.endsWith("/undo")) {
      const wait = heldUndo;
      heldUndo = null;
      await wait;
      if (gone === "undo") {
        return discard();
      }
      const top = staged.pop();
      ms = top?.before ?? ms;
      return ok({
        bundleHash: bundleHash(ms),
        lastSeq: staged.at(-1)?.seq ?? null,
      });
    }
    if (path.endsWith("/keep") && keepReply) {
      const { status, now } = keepReply;
      keepReply = null;
      ms = now;
      staged.length = 0;
      return { status, body: {} };
    }
    if (path.endsWith("/keep")) {
      return ok({ turnId: "t", bundleHash: bundleHash(ms) });
    }
    if (path === "/render") {
      // The template as it was asked for, as the route renders it.
      const of = rendersBySource ? ` data-of="${bundleHash(ms)}"` : "";
      await rendersHeld;
      if (renderFails) {
        return { status: 500, body: {} };
      }
      return ok({ html: `<p${of}>rendered</p>`, issues: [] });
    }
    return ok({});
  };

  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init: RequestInit = {}) => {
      const call = {
        path: url.slice(BASE.length),
        body: init.body ? JSON.parse(init.body as string) : undefined,
      };
      calls.push(call);
      const reply = await answer(call);
      return new Response(JSON.stringify(reply.body), {
        status: reply.status,
      });
    })
  );

  return {
    ms: () => ms,
    source: () => sourceOf(ms),
    sent: () =>
      calls
        .filter((c) => c.path === "/ops")
        .flatMap((c) => c.body?.ops as Record<string, unknown>[]),
    undos: () => calls.filter((c) => c.path.endsWith("/undo")).length,
    renders: () => calls.filter((c) => c.path === "/render").length,
    failRenders() {
      renderFails = true;
    },
    /** From now on each template renders its own html, so the frame loads it. */
    renderBySource() {
      rendersBySource = true;
    },
    /** Fails every read of the tree until the `n`th op arrives. */
    failTreeUntilOp(n: number) {
      treeDownUntil = n;
    },
    /** Fails the keep with `status`; the template is `now` from then on. */
    failKeep(status: 404 | 409, now: ModuleSet = start) {
      keepReply = { status, now };
    },
    /**
     * No render answers until the result is called: the preview stays behind
     * the template.
     */
    holdRenders() {
      let release!: () => void;
      rendersHeld = new Promise<void>((resolve) => {
        release = resolve;
      });
      return release;
    },
    /** The next op lands, but its reply can't be read. */
    garbleNextOp() {
      unreadable = true;
    },
    /** Someone else saved the template as `now`; no draft was open. */
    replaceTemplate(now: ModuleSet) {
      start = now;
      ms = now;
    },
    /** The template is `now`, changed by someone else. */
    commitElsewhere(now: ModuleSet) {
      start = now;
    },
    dropDraftOn(call: "read" | "undo") {
      gone = call;
    },
    /** Fails the next `n` reads of the tree. */
    failTree(n: number) {
      treeFails = n;
    },
    /** Holds the next undo; the result releases it. */
    holdUndo() {
      let release!: () => void;
      heldUndo = new Promise<void>((resolve) => {
        release = resolve;
      });
      return () => act(async () => release());
    },
    /** Holds the next op; the result releases it, or answers it with `reply`. */
    hold() {
      let release!: (reply?: Reply) => void;
      held = new Promise((resolve) => {
        release = resolve;
      });
      return (reply?: Reply) => act(async () => release(reply));
    },
  };
}
