/**
 * Realtime WebSocket probe: checks a deployed stage's ticket route and socket
 * end to end. Not run in CI.
 *
 * Usage:
 *   node scripts/realtime-probe.ts --api <api url> --key <api key> \
 *     --template <template id> --other-template <another org's template id>
 *
 *   --api             the stage's API URL (sst output apiUrl), e.g. https://api.wraps.dev
 *   --key             an API key with campaigns:read on an org in the
 *                     template-editor rollout
 *   --template        a template of that org
 *   --other-template  a template of a different org
 *
 * Checks, one PASS or FAIL line each (exit 1 on any FAIL):
 *   1. mint a ticket, connect, send a ping, receive a pong;
 *   2. a second connect with the same ticket fails;
 *   3. a ticket request for the other org's template answers 404;
 *   4. a fresh ticket re-signed with a different key fails to connect.
 *
 * Node built-ins only (global fetch and WebSocket, node:crypto). It prints
 * no ticket and no key.
 */
import { createHmac, randomBytes } from "node:crypto";
import { parseArgs } from "node:util";

const { values } = parseArgs({
  options: {
    api: { type: "string" },
    key: { type: "string" },
    template: { type: "string" },
    "other-template": { type: "string" },
  },
});
const api = values.api?.replace(/\/+$/, "");
const key = values.key;
const template = values.template;
const otherTemplate = values["other-template"];
if (!(api && key && template && otherTemplate)) {
  console.error(
    "usage: node scripts/realtime-probe.ts --api <api url> --key <api key> --template <id> --other-template <id>"
  );
  process.exit(2);
}

const TIMEOUT_MS = 10_000;

type Minted = { status: number; ticket?: string; url?: string };

async function mint(templateId: string): Promise<Minted> {
  const res = await fetch(`${api}/v1/realtime/tickets`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${key}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({ templateId }),
  });
  if (res.status !== 200) {
    await res.body?.cancel();
    return { status: res.status };
  }
  const body = (await res.json()) as { ticket: string; url: string };
  return { status: res.status, ticket: body.ticket, url: body.url };
}

function socketUrl(url: string, ticket: string): string {
  const u = new URL(url);
  u.searchParams.set("ticket", ticket);
  return u.toString();
}

/** Open a socket; "open" with the socket, or "refused" if it closes or errors first. */
function open(
  url: string
): Promise<{ kind: "open"; ws: WebSocket } | { kind: "refused" }> {
  return new Promise((resolve) => {
    const ws = new WebSocket(url);
    const timer = setTimeout(() => {
      ws.close();
      resolve({ kind: "refused" });
    }, TIMEOUT_MS);
    ws.addEventListener("open", () => {
      clearTimeout(timer);
      resolve({ kind: "open", ws });
    });
    const refused = () => {
      clearTimeout(timer);
      resolve({ kind: "refused" });
    };
    ws.addEventListener("error", refused);
    ws.addEventListener("close", refused);
  });
}

/** Send a ping and wait for the next frame. */
function ping(ws: WebSocket): Promise<unknown> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), TIMEOUT_MS);
    ws.addEventListener(
      "message",
      (event) => {
        clearTimeout(timer);
        try {
          resolve(JSON.parse(String(event.data)));
        } catch {
          resolve(String(event.data));
        }
      },
      { once: true }
    );
    ws.send(JSON.stringify({ type: "ping" }));
  });
}

/** The same header and payload, signed HS256 with a random key. */
function resign(ticket: string): string {
  const [header, payload] = ticket.split(".");
  const signature = createHmac("sha256", randomBytes(32))
    .update(`${header}.${payload}`)
    .digest("base64url");
  return `${header}.${payload}.${signature}`;
}

let failed = 0;
function report(name: string, ok: boolean, detail: string) {
  if (!ok) {
    failed += 1;
  }
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}: ${detail}`);
}

// 1 and 2: mint, connect, ping, pong; then replay the same ticket.
const first = await mint(template);
if (first.ticket && first.url) {
  const socket = await open(socketUrl(first.url, first.ticket));
  if (socket.kind === "open") {
    const answer = await ping(socket.ws);
    report(
      "mint, connect, ping, pong",
      JSON.stringify(answer) === '{"type":"pong"}',
      `mint 200, connected to ${first.url}, ping answered ${JSON.stringify(answer)}`
    );
    socket.ws.close();
  } else {
    report("mint, connect, ping, pong", false, "mint 200, connect refused");
  }
  const replay = await open(socketUrl(first.url, first.ticket));
  report(
    "replayed ticket refused",
    replay.kind === "refused",
    `second connect with the same ticket: ${replay.kind}`
  );
  if (replay.kind === "open") {
    replay.ws.close();
  }
} else {
  report("mint, connect, ping, pong", false, `mint answered ${first.status}`);
  report("replayed ticket refused", false, "no ticket to replay");
}

// 3: another org's template.
const other = await mint(otherTemplate);
report(
  "other org's template is 404",
  other.status === 404,
  `ticket request answered ${other.status}`
);

// 4: a fresh, unspent ticket re-signed with a different key.
const fresh = await mint(template);
if (fresh.ticket && fresh.url) {
  const forged = await open(socketUrl(fresh.url, resign(fresh.ticket)));
  report(
    "re-signed ticket refused",
    forged.kind === "refused",
    `connect with a re-signed ticket: ${forged.kind}`
  );
  if (forged.kind === "open") {
    forged.ws.close();
  }
} else {
  report("re-signed ticket refused", false, `mint answered ${fresh.status}`);
}

process.exit(failed > 0 ? 1 : 0);
