# Wraps API

Elysia.js API running on AWS Lambda.

## Critical Rules

### 1. ALWAYS Await Async Operations

Lambda terminates when the handler returns. Fire-and-forget = dead code.

```typescript
// BAD - Lambda kills this
emitTopicSubscribed({ ... }).catch(console.error);

// GOOD - Awaited
await emitTopicSubscribed({ ... }).catch(console.error);

// GOOD - Parallel awaits
await Promise.all([
  emitContactCreated({ ... }),
  checkSegmentEntry({ ... }),
]).catch(console.error);
```

### 2. Always Scope by Organization

```typescript
// BAD - Security hole
const contact = await db.select().from(contact).where(eq(contact.id, id));

// GOOD - Scoped
const contact = await db.select().from(contact).where(
  and(eq(contact.id, id), eq(contact.organizationId, authContext.organizationId))
);
```

### 3. REST Semantics

- **PATCH** = Add/modify without removing existing data
- **PUT** = Replace entirely

### 4. Emit Workflow Events

| Action | Events to Emit |
|--------|----------------|
| Contact created | `emitContactCreated`, `checkSegmentEntry`, `emitTopicSubscribed` (if topics) |
| Contact updated | `emitContactUpdated`, `checkSegmentEntry`, `checkSegmentExit` |
| Topic subscribed | `emitTopicSubscribed` |
| Topic unsubscribed | `emitTopicUnsubscribed` |
| Topics replaced (PUT) | `emitTopicSubscribed` (new), `emitTopicUnsubscribed` (removed), segment checks |

### 5. Pair Every SQS Queue with a DLQ and a DLQ Consumer

Each work queue (`infra/queues.ts`, `infra/marketplace.ts`, `infra/selfhost.config.ts`) has a
dead-letter queue, and a consumer drains each DLQ: `src/workers/batch-dlq-consumer.ts`,
`src/workers/marketplace-dlq-consumer.ts`, `src/(ee)/workers/workflow-dlq-consumer.ts`. When
you add a queue, add both. Nothing processes messages in an undrained DLQ: the batch
consumer is what re-enqueues a broadcast's next chunk, so without it the broadcast stalls
for good.

## Ops API (rollout)

`src/routes/templates-ops.ts` (plan 089a) serves the template editor's ops: `GET /v1/templates/:id/tree`, `GET /:id/inline?nodeId=&turnId=` (the canvas's rich-text read: the engine's `inlineBlockFor` for the text block around `nodeId`, plus `variables` from the saved row's `variableSchema`; 200 `{ bundleHash, ok: false, reason }` when the block can't be rich text; `nodeId` must match `^\d+(?:\.\d+)*#[0-9a-f]{6}$`, at most 1024 characters), `POST /:id/ops`, `GET /:id/ops?after=&limit=` (the poll), `GET /:id/drafts`, `POST /:id/drafts/:turnId/keep`, `POST /:id/drafts/:turnId/undo`, `DELETE /:id/drafts/:turnId`, and `POST /:id/render` (plan 089b). The store side is `@wraps/template-store`'s `src/ops.ts` (its CLAUDE.md rule 7).

- **Gate order, in every handler:** `requireRollout(ctx, "template-editor")`, then `requirePermission(ctx, "templates", [read|write])`, then zod on params, query and body. No Elysia `body`/`query`/`params` schema: it would answer invalid input with a 422 before the rollout gate and reveal the route. Every route sets `detail: { hide: true }` until GA (`openapi-hidden-routes.test.ts`). What a refused org can still tell apart from an unknown path is listed on `requireRollout`.
- **Pending by default.** `POST /:id/ops` stages into the draft for `turnId` (server-generated when absent) unless `commit: true`. A person keeps it with `.../keep`. Commit and keep check the compile budget (`lib/compile-budget.ts`, 429) and write a `template.updated` audit row in the store's transaction (`services/template-ops.ts`); staging, undo and discard write none.
- **Change poll** (`GET /:id/ops/head`, `templates:read`, `templatesOpsHeadRoutes`) returns `{ lastSeq, currentBundleHash, updatedAt, draftsUpdatedAt, drafts }` (open drafts only) without op rows; 422 `unsupported_template` for an SMS or non-react-email template, which the poll hook treats as a stop. It is its own route group, outside `rateLimitMiddleware`, and counted in the handler after the rollout gate (`lib/head-poll-limit.ts`): any session (dashboard, and a CLI device session, which the API authenticates as a session too) gets 120 a minute per (org, user) on its own counter, an API key counts against the plan's minute counter, self-host is not limited, a DynamoDB error fails open. Self-host editors poll this route (there is no WebSocket there).
- **Render** (`POST /:id/render`, body `{ testData?, turnId?, nodeIds? }`, `templates:read`) renders the saved template, or the open draft for `turnId`, with `testData` (default: the row's, checked against the same cap as the body's: 422 `invalid_request` when over it) and returns `{ html, text, issues, bundleHash }`; `bundleHash` is null for an unparseable entry, which renders to the engine's issue. It checks the compile budget (429) and writes nothing. It goes through `renderWithRenderer` (`lib/template-compiler.ts`), which sends the renderer Lambda `mode: "render"` and re-runs `verifyHtml` on the answer at the `"source"` stage. A renderer from before 089b refuses that input with `(root) unrecognized_keys`: 503 `render_unavailable`. Every other renderer failure, other refusals included, is `render_failed` with the status `POST /v1/templates/compile` uses.
  - **`nodeIds: true`** (plan 091a, for the canvas) puts each entry node's tree id on its element as `data-node-id`. The adapter sends the renderer `nodeIds` only when it is true, so a plain render still works against a renderer that predates it, and a `nodeIds` render against one gets the same 503 `render_unavailable`. The adapter's `verifyHtml` accepts an id only if it is one of the entry's ids from `trimModuleSet`'s trusted parse (none for an unparseable entry); any other id fails as `verification` (502). Same budget and response shape as a plain render. `compile` never emits ids, and compiled HTML with one fails `verifyHtml`.
  - **Consumers:** `html` is verified at the source stage only, so it must never be fed to Handlebars, SES or a sender; show it in a sandboxed iframe. `text` and the `issues` strings are unverified: show them as text only. The canvas reads `data-node-id` from the parsed DOM (`getAttribute`), never with a regex over the HTML string: the verifier checks the value parse5 decodes, and only a DOM read sees that same value.
- **Errors** are `{ error: <code>, message, ... }`: 409 `conflict` with `reason` `bundleHash` / `id` / `not_last` and `currentBundleHash`; 422 `invalid_op` (with `opIndex`), `invalid_request`, `library_edit_unsupported`, `unsupported_template`, `draft_limit`; 404 `not_found`; render's `render_failed` (with the renderer failure `kind` and a fixed message, never the adapter's log line; status 413, 502, 503 or 504) and 503 `render_unavailable`.
- Ops are validated with the engine's public `opSchema` only, never `internalOpSchema`; `inverse` is never returned. The routes run `parse` in-process and never `compile` or `render`, which run in the renderer (`renderer-architecture.test.ts`).
- `template_op.source` is `"api"` for an API key and `"dashboard"` for a session; the body's `client` is a display label only.
- **Canvas draft reaper** (`src/workers/canvas-draft-reaper.ts`, every 15 minutes): an open draft with `source` "dashboard", no API key and `client` "canvas" idle for over 1 hour is kept as its creator (audit `via: "reaper"`), or discarded when the keep is refused or the creator can no longer write templates, or left when the library no longer parses (a later run keeps it once the file is fixed). Each run pages on `(updated_at, id)` and counts `left` drafts apart from the 50 it handles. MCP and API-key drafts are never touched.
- **Template push** (`src/routes/templates-sync.ts`): `POST /v1/templates/push` and `/push/batch` answer 409 when the template may not be overwritten. Each template takes an optional `ifMatch` (source hash or `"empty"`) and `ifUpdatedAt` (the `updatedAt` last seen, used only with `ifMatch`); with neither, a template last edited from the dashboard or the API is refused unless `force` (`@wraps/template-store` rule 5). Every written template answers with its `updatedAt`.
- **Template library** (`src/routes/templates-library.ts`, hidden, same gate order and `rateLimitMiddleware`; the store side is `@wraps/template-store`'s `src/library.ts`): `GET /v1/templates/library` (`templates:read`) answers `{ files: [{ path, sourceHash, version, updatedAt, lastEditedFrom, usedBy }] }`, where `version` is the file's newest version and `usedBy` counts org templates whose stored `libraryImports` has the path (each template's last compile, not the current library). `GET /library/file?path=` (`templates:read`) answers `{ path, source, sourceHash, version, updatedAt, lastEditedFrom }`, 404 `not_found` when absent. `PUT /library/file` (`templates:write`), body `{ path, source, ifMatch?, client? }` with `ifMatch` a 64-hex hash or `"empty"` and `client` only `"cli"`: 200 `{ path, sourceHash, version, created, unchanged }`; 409 `conflict` with `current: { sourceHash, version } | null`; 422 `invalid_path`, `path_case_collision`, `library_full` (`reason: "files" | "bytes"`), or `invalid_request` (bad body, or a source over the engine's per-file limit). The write records `lastEditedFrom` `"cli"` when `client` says so, else `"api"` for a key and `"dashboard"` for a session. It recompiles and republishes nothing, and open drafts stay keepable and undoable (store rule 7).
- **Known gaps (not fixed):**
  - Response size. `GET /:id/ops` projects only `replaceSource` to `{ op, path, chars }`. Other ops' strings (`setText.text`, `setProp.value`, `setComponentProp.value`, `insert.node.text`) are unbounded by the public schema, so a page of 200 rows, or the change lists in `GET /:id/drafts`, can pass Lambda's 6 MB response limit.
  - `GET /:id/drafts` also returns each open draft's whole-entry diff; 20 drafts of entries near 512 kB can pass 6 MB on their own.
  - Either fix: project long strings to `{ chars }`, or stop a page at a byte budget and let the client page on with `after`.
  - `POST /:id/render` returns `html` and `text` of up to 2,000,000 characters each (`renderResultSchema`); as UTF-8 JSON they can pass 6 MB. On the renderer's answer that fails closed (`crashed`, 502); on the API's own response it is unhandled.

## Commands

```bash
# Typecheck
pnpm --filter @wraps/api typecheck

# Run tests
pnpm --filter @wraps/api test

# Run specific test
pnpm --filter @wraps/api test:coverage src/__tests__/my-test.test.ts
```

## Auth Middleware

Two auth methods, both via `Authorization: Bearer <token>`:

1. **API Keys** (`wraps_*` prefix) — SHA256 hashed in DB, checked against `api_key` table
2. **Session Tokens** — better-auth session lookup with org membership JOIN

```typescript
type AuthContext = {
  apiKeyId: string | null;      // Set if API key auth
  organizationId: string;        // Always set
  userId: string | null;         // the session's user, or an API key's creator (null if gone); use apiKeyId to tell a key from a session
  planId: string | null;         // null if no valid subscription
  apiKeyScopes?: string[];       // the key's scopes, API key auth only
  sessionId?: string | null;     // the session for session auth; null for API key auth
};
```

Access via `ctx.auth` in authenticated routes. Use `createAuthenticatedRoutes()` to create route groups with auth middleware.

`POST /v1/api-keys` also needs a sign-in from the last 10 minutes:
`requireRecentAuth(getAuth(ctx).sessionId)` from `@wraps/auth/step-up/session`,
after the API-key refusal and the permission check. On failure it returns 403
`{ error: "REAUTH_REQUIRED", message }`.

## Key Files

- `src/routes/` - API route handlers
- `src/services/workflow-events.ts` - Event emission helpers
- `src/middleware/auth.ts` - Authentication middleware
