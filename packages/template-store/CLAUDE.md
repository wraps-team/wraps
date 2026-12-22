# Wraps Template Store (packages/template-store)

The one write path for `template` rows. Every writer in `apps/web` and `apps/api` (dashboard save, create, duplicate, version restore and snapshot, API create/PATCH/duplicate, CLI push, publish and unpublish) calls this package, so compile-on-write, hashes, `ifMatch` and version rows are implemented once. Design: template-editor design §1.2-1.5 and §5; plan 088.

Public API (`src/index.ts`): `createTemplate`, `saveTemplateSource`, `patchTemplate`, `duplicateTemplate`, `restoreTemplateVersion`, `snapshotTemplateVersion`, `prepareCliPushes`, `upsertTemplateFromCli`, `markPublished`, `markUnpublished`, the ops path (`src/ops.ts`, plan 089a): `loadTemplateModuleSet`, `applyTemplateOps`, `keepDraft`, `undoDraftChange`, `discardDraft`, `listTemplateOps`, `listOpenDrafts`, and the library (`src/library.ts`, `src/library-path.ts`): `putLibraryFile`, `listLibraryFiles`, `getLibraryFile`, `validateLibraryPath`.

`@wraps/template-store/publish` (`src/publish.ts`) serves `markPublished` and `markUnpublished` alone, taking a `PublishContext` (`{ db, organizationId }`). The workflow worker Lambda imports it, so `src/publish.ts` must import only `@wraps/db` and `drizzle-orm`: nothing relative, nothing that reaches the engine (`src/__tests__/publish-subpath.test.ts` checks).

`@wraps/template-store/if-match` (`src/if-match.ts`) serves `IF_MATCH_EMPTY` alone. The dashboard's browser code imports it, so the file must import nothing at all (`src/__tests__/if-match-subpath.test.ts` checks).

## Critical Rules

### 1. Every function takes a `StoreContext` and scopes by its org

`{ db | tx, organizationId, userId, apiKeyId, origin, compile, compileTimeoutMs?, compileConcurrency?, log? }`. `compileConcurrency` is the CLI batch width; it defaults to 4. Every query carries `organizationId` (invariant 4), lookups by id included. A version is read only through a join on its org-scoped template, after the template is resolved under the org. Pass a transaction as `db` to put the store's writes in the caller's transaction (an audit row, say); never call the store concurrently on one transaction. `putLibraryFile` takes the org's library advisory lock: keep it out of a transaction that holds a template row lock, so the org-wide lock is never held across a compile.

### 2. Compile is injected; never import the engine's `compile` here

`compile: TemplateCompiler` comes from the app (`apps/*/src/lib/template-compiler.ts`), so the render can move to an isolated renderer without touching this package. A rejection or a timeout is "not compiled": the write still succeeds with the writer's fallback. `parse`, `bundleHash`, `bundleHashOf` and `sourceHash` from `@wraps/template-engine` are fine to import.

"Compiled" means `codeOnly === false` and no issues. Only then does a dashboard or API write store the engine's `compiledHtml`, `compiledText`, `variables` and `variableSchema` (the compiler's, or null when it sends none), with `visualEditable = true`; otherwise `variableSchema` is null. A CLI push always stores the CLI's output; `visualEditable` is true, and the engine's `variableSchema` is stored, only when the engine's HTML is identical (else null), and a difference is the `cli_html_mismatch` issue. `variableSchema` always describes the stored `compiledHtml`: version rows copy the row they are written beside, and a not-compiled duplicate copies the original's with its HTML.

### 3. Hashes are the server's

`sourceHash` is always computed here (sha256 hex of the UTF-8 source). `bundleHash` is set only when the template compiled, and computing it never fails a write. `markPublished` stores the `bundleHash` the caller read with the HTML it sent to SES, never the row's value at UPDATE time (a save can land during the SES round trip). A source-less patch that changes compiled output sets `visualEditable = false`, `bundleHash = null` and `variableSchema = null`. A null `bundleHash` or `publishedBundleHash` means "unknown", never "behind". `libraryImports` is the import closure even when the compiler rejected or timed out; null means "not computed" (engine skipped, or the entry doesn't parse), never "imports nothing". A library write changes no `template` row: `bundleHash`, `visualEditable`, `engineIssues` and `libraryImports` describe the template's last compile, not the current library, and go stale on purpose. The ops path computes the current hash instead (rule 7), and the stored `bundleHash` keeps describing the stored `compiledHtml`, which publish pairs it with.

### 4. `lastEditedFrom` = origin on content writes only

Create, save, patch, duplicate, restore and CLI push set it. `markPublished`/`markUnpublished` are status changes and never touch it, or a dashboard publish would block the next CLI push.

### 5. `ifMatch` lives in the UPDATE's WHERE

Never pre-check it with a SELECT. Zero rows updated while the row exists is a conflict (`{ kind: "conflict", current }`); null or absent keeps last-write-wins. `IF_MATCH_EMPTY` (`"empty"`) matches only a row whose source IS NULL, so the first write to a template created without a source can't overwrite one written elsewhere; an empty-string source has a hash and is not "empty". `ifMatchPredicate` (`src/write-helpers.ts`) is the one implementation, and `upsertTemplateFromCli` puts it in its UPDATE's WHERE as well. The push routes take an optional `ifMatch` per template; without it, the old rule (a row last edited from the dashboard or the API refuses the push unless `force`) sits in the same WHERE. The hash covers the source only, so they also take `ifUpdatedAt`, used only with `ifMatch`: a row last written by the dashboard or the API is then overwritten only when its `updatedAt` (to the millisecond) is that one. So every dashboard or API write to a column a push sets must bump `updatedAt`. A push creates a missing row with `ON CONFLICT (organization_id, slug) DO NOTHING`, so two first pushes of one slug never hit the unique index. The library write (`putLibraryFile`) follows the same rule against its own table.

### 6. Store only `compiledHtml` from a compile that compiled

The engine's rule 2 and 3 (`packages/template-engine/CLAUDE.md`): only `compiledHtml` may reach a Handlebars or SES path, and only when `codeOnly === false` and `issues` is empty. The store never imports `render` and never stores `render`'s `html`; a compile with issues leaves the writer's fallback in place, never its partial output.

### 7. The ops path: lock first, compute the hash, keep `inverse` private

`src/ops.ts` applies the engine's JSON ops (plan 089a, design §3.1). One apply call is one `template_op` row: `commit` saves the entry through `saveTemplateSource`; otherwise it stages into the open `template_draft` for its `turnId` (opening one when the turn has none).

- **Lock.** `applyTemplateOps`, `keepDraft`, `undoDraftChange` and `discardDraft` start their transaction with `SELECT ... FROM template ... FOR UPDATE`, and only then read the draft and assign `seq` (`coalesce(max(seq),0)+1` per template). `saveTemplateSource` joins that transaction (pass `{ ...ctx, db: tx }`, never the outer `db`, or its UPDATE waits on your own lock). A commit or keep holds the lock across one compile, so at most the compile timeout (5 s default). Every query inside uses `tx`: the pool holds two connections.
- **Current bundleHash is computed, never read.** It is `bundleHash` over the org library plus the entry (or the draft's entry), inside a `try`: a `TemplateParseError` there is "unparseable". `template.bundle_hash` can be null or lag a library edit, so the ops path never reads it.
- **Drafts store the entry only.** v1 refuses any apply whose diffs touch a file other than the entry (`library_edit_unsupported`), so a draft's module set is always the current library plus `entry`. A draft whose `base_entry` is no longer the template's `source` is stale, and keep refuses it as a `bundleHash` conflict. `stale` is also true for every draft of a template that no longer parses. A library write changes no draft: keep compares entries, not hashes, so a draft stays keepable across library writes. When the entry didn't move but the draft's entry no longer parses against the current library, keep answers `unparseable`, and the reaper leaves the draft.
- **Undo is last in, first out.** Only the draft's newest `staged` change undoes, by applying its stored `inverse` with `allowInternal: true`, against the draft's current hash. Nothing re-checks that an inverse restored the previous entry, except that an undo leaving no staged change logs a warning if the entry differs from `base_entry`: the engine's inverse contract and the store's undo round-trip test (`ops-db.test.ts`) carry that.
- **Stored hashes are informational.** `template_draft.base_bundle_hash` and `bundle_hash`, and `template_op.base_bundle_hash` and `result_bundle_hash`, describe the library as of the write that stored them. `GET /:id/ops` and `GET /:id/drafts` return them as written; no check reads them.
- **`inverse` never leaves the server.** The list functions select columns without it and show a `replaceSource` op as `{ op, path, chars }`.
- **Bounds.** 20 open drafts per template, 100 changes per draft (`draft_limit`). Rows are never pruned yet (retention is an open item). The API's canvas draft reaper scans every `template_draft` row each run; when the table passes 100k rows, add a partial index `ON template_draft (updated_at) WHERE status = 'open'` (a migration plus `index-manifest.ts`).
- **`idleBefore`.** `keepDraft` and `discardDraft` take an optional `idleBefore`: a draft updated at or after it is `not_idle`, checked under the template lock. Only the reaper passes it.

## Commands

```bash
pnpm --filter @wraps/template-store test       # real DB: the worktree's wt-* Neon branch (docs/agents/test-database.md)
pnpm --filter @wraps/template-store typecheck
```

Tests namespace every row by a per-run prefix (`src/__tests__/fixtures.ts`) and need the branch to have the current schema: `node scripts/test-db/ci-branch.mjs push-worktree` after a schema change.
