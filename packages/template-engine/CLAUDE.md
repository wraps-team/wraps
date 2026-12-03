# Wraps Template Engine (packages/template-engine)

Parses, edits, renders and compiles React Email TSX templates without executing them. The TSX is the document: edits are byte-range patches to the source, and the visual editor, the API and the MCP server all go through `apply`. Design: template-editor design §1.1, §2.1-2.4, §2.7, §5.3.

Public API (`src/index.ts`): `parse`, `apply`, `render`, `compile`, `bundleHash`, `sourceHash`, `opSchema`, `internalOpSchema`, `LIMITS`.

## Critical Rules

### 1. Templates are untrusted code, interpreted inside a closed value domain

`src/` never hands template code to the JavaScript engine: no `eval`, no `Function` constructor, no dynamic `import()`, no `require`. `src/interpreter.ts` walks the Babel AST, and it must stay safe on its own, in-process. No outer sandbox is assumed.

- **Values (`src/values.ts`).** A template only holds:
  - primitives;
  - arrays and null-prototype objects the interpreter built;
  - interpreter functions;
  - the props Proxy;
  - React elements the interpreter built (a `WeakSet`).

  Elements are opaque. Property reads take own data properties only. `constructor`, `prototype`, `__proto__` and `$$typeof` are refused as identifiers, keys and members.
- **Methods (`src/natives.ts`).** These are our own per-type tables. Arguments must be primitives, or a template function where a callback goes. Results are capped. Nothing is ever looked up on a native receiver: never write `recv[name]`. Walk template arrays with index loops.
- **Adding a method or global.** Add it to a table in `natives.ts` with the same checks, plus a hostile case in `test/sandbox.test.ts`. Never pass a native object or function into the domain.
- **React (`build`).** React only receives primitives, elements from the `WeakSet`, and arrays and records of those.
- **Components.** Some React Email components write strings into raw HTML unescaped, or loop outside the budgets:
  - `Markdown` and `Font` are not allowed;
  - `Tailwind`'s `config` prop is refused, because its theme values reach `<style>`;
  - `Button` paddings over 1000px are refused, whether from `style` or a Tailwind arbitrary value, because Button loops once per 10px of padding.

  Before allowing a new component or prop, read its `dist` for `dangerouslySetInnerHTML` and for loops driven by props.
- **Budgets (`LIMITS`).** These cover steps (charged in proportion to size), call depth, string length, array length, output bytes and wall-clock time. Steps, time and output are whole-render budgets: running out stops the render with one issue.
- **Tests.**
  - `test/sandbox.test.ts` and `test/security.test.ts` hold the hostile cases, and check after each test that no intrinsic prototype changed.
  - `test/security.test.ts` also greps `src/` for the forbidden calls.
  - Keep both suites passing.

esbuild is a dev dependency used only by `test/corpus.test.ts` to build the byte-identical reference. Never import it from `src/`.

### 2. Rendered HTML is untrusted

Like `packages/template-render` rule 2, the HTML that `render` and `compile` produce is only allowlisted, not sanitised:
- `href` and `src` take only http, https, mailto and tel URLs, fragments and relative URLs;
- `on*`, `dangerously*` and `ref` props are refused;
- a `className` containing `<` is refused, and so is a `Tailwind` `config`.

Anything showing it in a browser must isolate it in a sandboxed iframe. Never inject it with `dangerouslySetInnerHTML`.

### 3. Trust `compile` only when `codeOnly` is false and `issues` is empty

`compile` and `render` never throw for template problems. They return partial output when:
- a template is `codeOnly`, which happens only for an import outside the allowlist or a relative import that doesn't resolve;
- the interpreter reported issues.

A caller that publishes or sends must refuse unless `codeOnly === false && issues.length === 0`.

`{{#each}}` blocks and handlebars blocks spanning elements don't make a template `codeOnly`. They become `code` nodes, which render normally but can't be edited visually.

### 4. Op addressing

- A public op list addresses the **input** module set: every id and index refers to the tree passed in, even after earlier ops in the list moved things. The engine maps them forward.
- `inverse` addresses the **output** and is **sequential**: each op in it addresses the state left by the one before. `apply(out, result.inverse, { bundleHash: bundleHash(out), allowInternal: true })` returns the input byte for byte.
- Ids are `<index path>#<6-hex sha256>` (e.g. `0.2.1#a1b2c3`). The path counts every child, not only elements. A stale id throws `StaleOpError` with reason `"id"`; a stale `bundleHash` throws it with reason `"bundleHash"`.

### 5. `allowInternal` is about edit integrity, not privilege

`restoreOpeningTag`, `restoreNode`, `restoreImports`, raw `setText` and `remove` with `before`/`after` carry raw source. They appear only in `inverse` and are accepted only when the caller passes `{ allowInternal: true }`. The API and MCP validate with `opSchema`, which rejects them, so never expose `internalOpSchema` to an external caller.

They give no extra power over the source, because public `replaceSource` already rewrites a whole file. What they guard is that undo restores exact bytes. Keep `inverse` lists on the server (plan 089).

`replaceSource` accepts only the entry and the files in its import closure, which are the files `bundleHash` covers.

### 6. What callers must bound

- **The module set** must contain only the calling org's rows.
- **`apply` re-parses the entry once per op.** Callers (088) must cap template source size and ops per request.
- **The module-level caches are bounded:**
  - parsed files: about 1 MB of source plus their ASTs; files over 200 kB and intermediate `apply` states are not cached;
  - node hashes: inputs over 256 characters are not memoised.

### 7. `bundleHash` is a persisted contract

`bundleHash = sha256(sourceHash(entry) + "\n" + sorted "path:sourceHash(file)" lines for each library file in the import closure)`, joined by `\n`, with the entry excluded from the list. `sourceHash` is the hex sha256 of the UTF-8 source; the Postgres backfill uses `encode(sha256(convert_to(src,'UTF8')),'hex')`. `test/hash.test.ts` pins a vector, and changing the format invalidates every stored hash.

### 8. The corpus gate

`test/fixtures/corpus/` is a copy of `wraps/templates`.
- Every template must render HTML, text and variables byte-identical to the esbuild reference, with no issues.
- `compiledHtml` and `compiledText` must equal the CLI push pipeline's.
- Ops round-trip through their inverse on a sample of nodes per template; `test:corpus-full` runs every node, in about 90 s.

When `wraps/templates` changes, re-copy it and keep the gate green.

## Commands

```bash
pnpm --filter @wraps/template-engine test        # vitest: corpus gate, ops, sandbox, security, hash
pnpm --filter @wraps/template-engine typecheck
pnpm --filter @wraps/template-engine build       # tsdown
pnpm --filter @wraps/template-engine test:corpus-full   # op round-trips on every node of every template (~90 s)
CORPUS_TABLE=1 pnpm --filter @wraps/template-engine test  # also write the corpus and op-count reports to node_modules/.cache/template-engine-reports/
```
