# Wraps Template Store (packages/template-store)

The one write path for `template` rows. Every writer in `apps/web` and `apps/api` (dashboard save, create, duplicate, version restore and snapshot, API create/PATCH/duplicate, CLI push, publish and unpublish) calls this package, so compile-on-write, hashes, `ifMatch` and version rows are implemented once. Design: template-editor design §1.2-1.5 and §5; plan 088.

Public API (`src/index.ts`): `createTemplate`, `saveTemplateSource`, `patchTemplate`, `duplicateTemplate`, `restoreTemplateVersion`, `snapshotTemplateVersion`, `prepareCliPushes`, `upsertTemplateFromCli`, `markPublished`, `markUnpublished`.

`@wraps/template-store/publish` (`src/publish.ts`) serves `markPublished` and `markUnpublished` alone, taking a `PublishContext` (`{ db, organizationId }`). The workflow worker Lambda imports it, so `src/publish.ts` must import only `@wraps/db` and `drizzle-orm`: nothing relative, nothing that reaches the engine (`src/__tests__/publish-subpath.test.ts` checks).

## Critical Rules

### 1. Every function takes a `StoreContext` and scopes by its org

`{ db | tx, organizationId, userId, apiKeyId, origin, compile, compileTimeoutMs?, compileConcurrency?, log? }`. `compileConcurrency` is the CLI batch width; it defaults to 4. Every query carries `organizationId` (invariant 4), lookups by id included. A version is read only through a join on its org-scoped template, after the template is resolved under the org. Pass a transaction as `db` to put the store's writes in the caller's transaction (an audit row, say); never call the store concurrently on one transaction.

### 2. Compile is injected; never import the engine's `compile` here

`compile: TemplateCompiler` comes from the app (`apps/*/src/lib/template-compiler.ts`), so the render can move to an isolated renderer without touching this package. A rejection or a timeout is "not compiled": the write still succeeds with the writer's fallback. `parse`, `bundleHash`, `bundleHashOf` and `sourceHash` from `@wraps/template-engine` are fine to import.

"Compiled" means `codeOnly === false` and no issues. Only then does a dashboard or API write store the engine's `compiledHtml`, `compiledText`, `variables` and `variableSchema` (the compiler's, or null when it sends none), with `visualEditable = true`; otherwise `variableSchema` is null. A CLI push always stores the CLI's output; `visualEditable` is true, and the engine's `variableSchema` is stored, only when the engine's HTML is identical (else null), and a difference is the `cli_html_mismatch` issue. `variableSchema` always describes the stored `compiledHtml`: version rows copy the row they are written beside, and a not-compiled duplicate copies the original's with its HTML.

### 3. Hashes are the server's

`sourceHash` is always computed here (sha256 hex of the UTF-8 source). `bundleHash` is set only when the template compiled, and computing it never fails a write. `markPublished` stores the `bundleHash` the caller read with the HTML it sent to SES, never the row's value at UPDATE time (a save can land during the SES round trip). A source-less patch that changes compiled output sets `visualEditable = false`, `bundleHash = null` and `variableSchema = null`. A null `bundleHash` or `publishedBundleHash` means "unknown", never "behind". `libraryImports` is the import closure even when the compiler rejected or timed out; null means "not computed" (engine skipped, or the entry doesn't parse), never "imports nothing".

### 4. `lastEditedFrom` = origin on content writes only

Create, save, patch, duplicate, restore and CLI push set it. `markPublished`/`markUnpublished` are status changes and never touch it, or a dashboard publish would block the next CLI push.

### 5. `ifMatch` lives in the UPDATE's WHERE

Never pre-check it with a SELECT. Zero rows updated while the row exists is a conflict (`{ kind: "conflict", current }`); null or absent keeps last-write-wins. `upsertTemplateFromCli` accepts `ifMatch` in TypeScript, but the push routes don't expose it yet (plan 096), so pushes keep the old `lastEditedFrom` rule.

### 6. Store only `compiledHtml` from a compile that compiled

The engine's rule 2 and 3 (`packages/template-engine/CLAUDE.md`): only `compiledHtml` may reach a Handlebars or SES path, and only when `codeOnly === false` and `issues` is empty. The store never imports `render` and never stores `render`'s `html`; a compile with issues leaves the writer's fallback in place, never its partial output.

## Commands

```bash
pnpm --filter @wraps/template-store test       # real DB: the worktree's wt-* Neon branch (docs/agents/test-database.md)
pnpm --filter @wraps/template-store typecheck
```

Tests namespace every row by a per-run prefix (`src/__tests__/fixtures.ts`) and need the branch to have the current schema: `node scripts/test-db/ci-branch.mjs push-worktree` after a schema change.
