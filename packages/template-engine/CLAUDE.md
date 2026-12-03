# Wraps Template Engine (packages/template-engine)

Parses, edits, renders and compiles React Email TSX templates without executing them. The TSX is the document: edits are byte-range patches to the source, and the visual editor, the API and the MCP server all go through `apply`. Design: template-editor design §1.1, §2.1-2.4, §2.7, §5.3.

Public API (`src/index.ts`): `parse`, `apply`, `render`, `compile`, `bundleHash`, `sourceHash`, `opSchema`, `internalOpSchema`, `LIMITS`.

## Critical Rules

### 1. Nothing in `src/` executes template code

No `eval`, no `Function` constructor, no dynamic `import()`, no `require`. `src/interpreter.ts` walks the Babel AST with allowlists (components, HTML tags, methods, globals) and budgets (`LIMITS`). Anything it can't do renders as nothing and becomes an entry in `issues`. `test/security.test.ts` greps `src/` for these and runs hostile templates; keep both passing.

esbuild is a dev dependency used only by `test/corpus.test.ts` to build the byte-identical reference. Never import it from `src/`.

### 2. Trust `compile` only when `codeOnly` is false and `issues` is empty

`compile` and `render` never throw for template problems. On a code-only template (an import outside the allowlist, a `{{#each}}` block, a handlebars block spanning elements) they return partial output. A caller that publishes or sends must refuse unless `codeOnly === false && issues.length === 0`.

### 3. Op addressing

- A public op list addresses the **input** module set: every id and index refers to the tree passed in, even after earlier ops in the list moved things. The engine maps them forward.
- `inverse` addresses the **output** and is **sequential**: each op in it addresses the state left by the one before. `apply(out, result.inverse, { bundleHash: bundleHash(out), allowInternal: true })` returns the input byte for byte.
- Ids are `<index path>#<6-hex sha256>` (e.g. `0.2.1#a1b2c3`). A stale id throws `StaleOpError` with reason `"id"`; a stale `bundleHash` throws it with reason `"bundleHash"`.

### 4. Internal ops only via `allowInternal`

`restoreOpeningTag`, `restoreNode`, `restoreImports`, raw `setText` and `remove` with `before`/`after` carry raw source. They appear only in `inverse` and are accepted only when the caller passes `{ allowInternal: true }`. The API and MCP validate with `opSchema`, which rejects them. Never expose `internalOpSchema` to an external caller.

### 5. `bundleHash` is a persisted contract

`bundleHash = sha256(sourceHash(entry) + "\n" + sorted "path:sourceHash(file)" lines for each library file in the import closure)`, joined by `\n`, entry excluded from the list. `sourceHash` is hex sha256 of the UTF-8 source (the Postgres backfill uses `encode(sha256(convert_to(src,'UTF8')),'hex')`). `test/hash.test.ts` pins a vector; changing the format invalidates every stored hash.

### 6. The corpus gate

`test/fixtures/corpus/` is a copy of `wraps/templates`. Every template must render byte-identical HTML, text and variables to the esbuild reference, with no issues. Ops round-trip through their inverse on a sample of nodes per template (`test:corpus-full` runs every node, about 90 s). When `wraps/templates` changes, re-copy it and keep the gate green.

## Commands

```bash
pnpm --filter @wraps/template-engine test        # vitest: corpus gate, ops, security, hash
pnpm --filter @wraps/template-engine typecheck
pnpm --filter @wraps/template-engine build       # tsdown
pnpm --filter @wraps/template-engine test:corpus-full   # op round-trips on every node of every template (~90 s)
CORPUS_TABLE=1 pnpm --filter @wraps/template-engine test  # also write the corpus and op-count reports to node_modules/.cache/template-engine-reports/
```
