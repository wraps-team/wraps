# Wraps Template Engine (packages/template-engine)

Parses, edits, renders and compiles React Email TSX templates without executing them. The TSX is the document: edits are byte-range patches to the source, and the visual editor, the API and the MCP server all go through `apply`. Design: template-editor design §1.1, §2.1-2.4, §2.7, §5.3.

Public API (`src/index.ts`): `parse`, `apply`, `render`, `compile`, `verifyHtml`, `bundleHash`, `bundleHashOf` (the same hash over a closure the caller already has), `sourceHash`, `migrateVariables` (hand-written `{{name}}` strings rewritten as JSX over the component's props, `src/migrate-variables.ts`; takes the file's path under `wraps/` and rewrites only a template entry; sites are positions only, and an `engine-only` one either compiles the same only in symbolic mode, or is computed by the template's own code and may differ there too), `opSchema`, `internalOpSchema`, `LIMITS`, `parseInline` (a block's runs, for `setInline`) with the `InlineRun`/`InlineMark` types and `inlineRunsSchema`, `inlineBlockFor` (the canvas's read: takes any node id and answers for the text block that is it or holds it, as `blockId` plus `parseInline`'s fields, `stringOnlyKeys` and `keyNodeIds`; `{ ok: false, reason }` with no `blockId` when no text block encloses the id), `deriveVariableSchema` and its `VariableSchemaEntry` type (plan 099a: one entry per variable, `required` read from the compiled HTML only, never the subject; `compile` returns it as `variableSchema`, `[]` when the compile failed; `test/__snapshots__/corpus-variable-schema.json` pins the corpus's, regenerate with `vitest -u` only for a deliberate change), and `isSenderSupplied` / `SENDER_SUPPLIED_VARIABLES` (re-exported from `@wraps/template-render`, where the batch sender can import them without the engine).

Subpath `./handlebars-rule` (`src/handlebars-rule.ts`, plan 099b): exposes `bareUnguardedNames` to the send workers without loading the engine. It must stay import-free; `test/handlebars-rule-subpath.test.ts` checks that.

Subpath `./inline-schema` (`src/inline-schema.ts`): the runs schemas and types (`inlineRunsSchema`, `inlineRunSchema`, `inlineMarkSchema`, `MARK_TYPES`, `ATOM_TYPES`) for the dashboard's browser code and its canvas island. Its source graph must stay `inline-schema`, `inline/schema`, `inline/run-types` and `values`, with only `zod`; `test/inline-schema-subpath.test.ts` walks it. Put run-shape constants in the import-free `src/inline/run-types.ts`, never in `analyze.ts`.

Subpath `./style-read` (`src/style-read.ts`, also exported by `src/index.ts`): `readStyle(props, key)` and `readStyles(props)`, with the `StyleRead`/`StyleProps` types, for the dashboard's browser code. They read an element's current value for a style key from its `props` (the engine's `DocProp[]` or the tree's JSON), in the order `styleOutcome` (`src/apply.ts`) writes in: `unset`, a `value` (inline `style` or `className` token), a named `token` with no CSS value here, or `code` (a `style` that isn't an object literal, a non-literal entry, or a literal entry other than text, a number, `null` or `undefined`). An inline `null` or `undefined` entry reads `unset`, even beside a class token that sets the key. They see props only, so callers handle library components themselves. Change one side's precedence, change the other: `test/style-read.test.ts` writes every `TAILWIND_STYLE_KEYS` key with `setStyle` and reads it back. Not every write reads back as written: over an existing class token, for example, `fontWeight: "bold"` reads as the token `font-bold`, and a non-zero number reads with `px` (except for `lineHeight`). The module must import nothing but `tailwind-style`; `test/style-read-subpath.test.ts` walks the graph.

Subpath `./stack` (`src/stack.ts`): "Stack on phones", for `apply` and the dashboard's browser code. It holds the two classes every `<Column>` of a stacked Row carries (`STACK_CLASS_NAME`, the Row carries none), `placeCanStack(ancestors, childrenOf)` (the nearest `<Tailwind>` holds a `<Head>`, with only React Email elements, HTML tags and fragments on the way) and `columnsCanStack(children)` (plain `<Column>`s, none setting `display`), both with the reason when the answer is no, and `stackState`, `withStack`, `withoutStack`. The module must import nothing; `test/stack-subpath.test.ts` checks that. It takes plain data, so give a React Email element `origin: "react-email"` only when it is imported under its own name. `apply` can tell; the dashboard's tree has no import names, so it can't, and can't see another component imported under one of these names. `insert` (the `Columns` palette) and `setColumns` on an empty `<Row>` write the classes where `placeCanStack` allows; `setColumns` also gives them to a Column it adds to a Row whose Columns all have them. `setProp` `className` `null` removes the attribute, which is how turning it off leaves no `className` behind.

## Threat model (design §5.13)

Templates are untrusted code from any org. The guarantees are split three ways:

- **(a) The interpreter alone** guarantees two things, with no outer sandbox:
  - no native reach: a template can't get a native object or function, a prototype, `Function`, `process` or `globalThis`, and can't change an intrinsic;
  - no script, event handler or unsafe URL in the output: in `render`'s `html`, and in `compile`'s `compiledHtml` as a Handlebars template, before any values are substituted.

  **Outside (a): HTML after Handlebars substitution.** SES, the dashboard preview and the test sends fill `{{name}}` and `{{{name}}}` without escaping. The values come from the sending org (its API call or its contacts), which can already send arbitrary HTML, so `{{{name}}}` is allowed. Rule 2 covers what this means for the surfaces that show substituted output.
- **(b) Compile's CPU and memory** are bounded in production by where it runs. `compile` (and any `render` on the API) runs only inside plan 097's renderer Lambda (`apps/api/src/renderer.ts`), on its main thread. The renderer has two input modes: compile (no `mode` key) and `mode: "render"` (plan 089b, `render(moduleSet, { props, nodeIds? })` with test data, answering `{ html, text, issues }`); the same backstops below wrap both.
  - CPU: `LIMITS.timeMs`, the API's abort (9 s or less), then the function's 10 s timeout.
  - Memory: the function's 1024 MB, and an RSS recycle at 768 MiB: a call that finds RSS over the limit exits the environment before doing any work, and the API retries it once in a new environment.
  - **SaaS currently runs without tenant isolation** (`TEMPLATE_RENDERER_ISOLATION: "none"`, `infra/renderer.ts`): AWS rejected `tenancyConfig` for this account (2026-12-04), so a warm environment can serve several orgs in turn, and module-level state, the engine's caches included, persists across their calls. Until PER_TENANT is restored, cross-org separation rests on (a) alone. The design intent is one org per environment (Lambda tenant isolation). Self-host is single-tenant, so its environments serve all of the operator's orgs.
  - Never assume a fresh realm per call. A changed built-in prototype exits the process (`intrinsicsDrift`). `LIMITS.timeMs` is restored after each call, but nothing else resets.
  - The engine's budgets (`LIMITS`) still stop the cases they can see.
  - Work inside React, Tailwind and Button happens after interpretation, and (b) is what bounds it.
- **(c) What runs in-process** in the API and web must be bounded on its own: `parse`, `importClosure`, `bundleHash`, `sourceHash`, `apply`, `migrateVariables`, `verifyHtml` when a host re-runs it, and `bareUnguardedNames`, which the API's send workers run on each published template's `compiledHtml` (plan 099b).
  - The closure's sizes are checked before any parse: `LIMITS.sourceBytes` per file and `LIMITS.closureBytes` in total.
  - No template-controlled regex can backtrack: they are bounded or replaced with `indexOf` scans.
  - `sourceHash` is linear.
  - `bareUnguardedNames` is a linear scan.
  - `migrateVariables` checks `LIMITS.sourceBytes` before parsing and the JSX caps on the parsed tree; its walk is a loop over an explicit stack, and it counts bindings as it goes instead of searching for them.
  - `verifyHtml` caps its input at 4 x `LIMITS.outputBytes`. It then counts what parse5 actually builds, through its tree adapter's hooks, and stops the parse the moment any cap is passed:
    - depth on parse5's own stack (`onItemPush`/`onItemPop`): 64;
    - nodes built: 50,000 (elements, comments, new text nodes, and foster-parented text);
    - tags read: 100,000;
    - entries in parse5's list of active formatting elements: 256 (`VERIFY_CAPS.formattingEntries`), a backstop read from `parser.activeFormattingElements` after each tag;
    - open handlebars blocks: 32;
    - a second `<html>` or `<body>` start tag (parse5 merges its attributes into the first, quadratically, with no node and no parse error);
    - attributes on one tag: 64, counted in the tokenizer before its quadratic duplicate-name check runs (parse5 is pinned at 8.0.1 because this hooks `_leaveAttrName`, and reads `activeFormattingElements`);
    - every element must be in the tag allowlist, so the only raw text is `<style>`.

    The parse also stops at the first refused parse error. parse5 reports few tree-construction errors, so the caps, not the errors, are what bound misnested input.
  - `parse` caps the entry's JSX at `LIMITS.jsxDepth` (128) and `LIMITS.jsxNodes` (20,000) before it builds any id, because an id is as long as its node's depth.
  - A file with more than one default export (`export default`, or `{ x as default }`) is refused: JavaScript forbids it, Babel accepts it, and finding the component was quadratic in the duplicates.
  - The closure is capped at `LIMITS.closureFiles` (256), and each file is charged at least 256 characters against `LIMITS.closureBytes`.
  - `test/in-process.test.ts` times each of these at the caps, on the worst-case content the reviews found. The bound is 20 s of CPU time (`process.cpuUsage`), so it holds at any load; the cases that do real work at a cap also assert that 8x the input takes under 24x the CPU time (a collection runs between samples), which catches a quadratic step on any machine.

## Critical Rules

### 1. Templates are untrusted code, interpreted inside a closed value domain

This is guarantee (a). `src/` never hands template code to the JavaScript engine: no `eval`, no `Function` constructor, no dynamic `import()`, no `require`. `src/interpreter.ts` walks the Babel AST.

- **Components (`src/interpreter.ts`).** `RE_COMPONENTS` is the allowlist of `@react-email/components` names a template may import. `src/` imports each one from its own package (`@react-email/body`, ...), pinned in `dependencies` at the version the `@react-email/components` barrel pins, plus `code-block` and `code-inline`, which `@react-email/tailwind` imports statically. The barrel is a devDependency only, for the reference renders in the corpus tests. `test/security.test.ts` fails if `src/` imports it or if a pin drifts from the barrel's. Tailwind's import still loads Prism through `code-block`; 097 aliases `@react-email/code-block` to a stub in its own bundle.
- **Values (`src/values.ts`).** A template only holds:
  - primitives;
  - arrays and null-prototype objects the interpreter built;
  - interpreter functions;
  - the props Proxy;
  - React elements the interpreter built (a `WeakSet`);
  - in symbolic mode only, `Var`, `TextBlock` and `Block` values: empty frozen objects marked in a `WeakMap` that holds what they stand for (`SymbolicInfo`, kinds `var`, `text` and `elements`). See "Symbolic mode" below.

  Elements are opaque. Property reads take own data properties only. `isRecord` requires a null prototype, so engine objects such as module bindings never count as data. `constructor`, `prototype`, `__proto__` and `$$typeof` are refused as identifiers, keys and members.
- **Symbolic mode (`compile(moduleSet, { symbolic: true })`, `src/symbolic.ts`).** Opt-in and off by default; no production code passes it, and `render` never does. The engine emits every variable itself, so a conditional on a prop compiles to an `{{#if}}` block with both branches instead of keeping one.
  - A prop read is a `Var`, and so is a dotted read of one (`contact.firstName`). `?:`, `&&`, `||`, `??` and a direct `!x` on a `Var` make a `TextBlock` (every branch is text: one handlebars string) or a `Block` (a branch has elements: opaque). Only `build()` writes them out, for HTML tags and React Email components; a template's own components receive the values.
  - Any other site that reads, compares, converts or tests a value must refuse all three: call `refuseSymbolic`, or `truthy` for a condition. They are objects, so a site that forgets compiles a wrong branch with no issue, which `verifyHtml` can't see. Add each new site to the matrix in `test/sandbox.test.ts`.
  - Both branches are evaluated, so a branch can't assign an outer variable or call `.reverse()`.
  - Known limits:
    - a template literal or `+` over bare `Var`s and plain strings is a plain string holding `{{x}}`, as in default mode, so `` `${x}`.toLowerCase() `` renames the variable, `===` compares placeholder text, and a fallback is dropped because the string is always truthy (`` `${x}` || "there" ``, `[first, last].join(" ") || "there"`);
    - a destructuring default (`{ name = "there" }`) never applies, because a `Var` is never `undefined` (on a conditional that may be `undefined` it is an issue);
    - an attribute whose branch shows nothing is written empty, not left out: `border={x ? 1 : undefined}` gives `border=""`, which HTML reads as 1px, and `<Html lang={x ? "fr" : undefined}>` loses the component's `en`;
    - a compound condition (`a && b ? X : Y`) is an issue that names the nested form to write.
- **Methods (`src/natives.ts`).** These are our own per-type tables. Arguments must be primitives, or a template function where a callback goes. Results are capped. Nothing is ever looked up on a native receiver: never write `recv[name]`. Walk template arrays with index loops.
- **Adding a method or global.** Add it to a table in `natives.ts` with the same checks, plus a hostile case in `test/sandbox.test.ts`. Never pass a native object or function into the domain.
- **Props (`src/props.ts`).** Each React Email component and HTML tag has a prop allowlist (`propProblem`). `render` checks it before React sees an element, and `apply` checks it before `setProp` writes an attribute.
  - URL props (React's URL attributes plus `srcSet`, `poster` and `background`) must be strings with an allowed scheme.
  - `className` must be a string from a character allowlist: no `\`, `<`, quotes or braces. css-tree decodes CSS escapes inside Tailwind's `<style>`.
  - `Heading`'s `as` takes only `h1` to `h6`.
  - `Tailwind`, `Preview` and `Head` take no props, so `config` is refused.
  - Button paddings over 1000px are refused, read the way Button and Tailwind read them.
  - To allow a new component or prop, first read its `dist` for:
    - raw HTML (`dangerouslySetInnerHTML`);
    - a tag taken from a prop;
    - loops driven by props.

    Then add it to `props.ts` with a hostile test.
- **React (`build`).** React only receives primitives, elements from the `WeakSet`, and arrays and records of those.
  - Each element stores its rendered cost. Placing an element a second time charges its whole subtree again.
  - The elements and class names under one `<Tailwind>` are capped.
  - Tailwind runs through `CheckedTailwind`, which refuses generated CSS containing `<` before React writes it out.
- **Components.** `Markdown` and `Font` are not allowed, because they write unescaped strings into raw HTML. `CodeInline` is not allowed, because it writes a `<style>` into the body, which `verifyHtml` refuses.
- **Budgets (`LIMITS`).** These cover steps (charged in proportion to size), call depth, string length, array length, output bytes and wall-clock time. Steps, time and output are whole-render budgets: running out stops the render with one issue.
- **Tests.**
  - `test/sandbox.test.ts`, `test/security.test.ts` and `test/output.test.ts` hold the hostile cases (`test/review2-cases.ts`, `test/review3-cases.ts`), and check after each test that no intrinsic prototype changed.
  - `test/security.test.ts` also greps `src/` for the forbidden calls.
  - `test/verify.test.ts` holds the HTML verifier's cases.

esbuild is a dev dependency used only by `test/corpus.test.ts` to build the byte-identical reference. Never import it from `src/`.

### 2. Rendered HTML is untrusted, and verified before it is returned

- **Prevention:** the prop allowlist (rule 1).
- **Backstop:** `verifyHtml` (`src/verify.ts`) parses the finished HTML with parse5.
  - It allowlists tags, attributes, comments and parse errors, and checks every URL-bearing attribute's final value against the scheme allowlist.
  - `<style>` is allowed only in `<head>`, with no `<` in it, and every `</style` in the text must close a `<style>`.
  - The meta `content` is pinned to `text/html; charset=UTF-8`. `data-node-id` and `data-wraps-*` are reserved for the editor's canvas. `verifyHtml(html, { stage: "source", nodeIds })` accepts a `data-node-id` only when its decoded value is in `nodeIds`; the set is ignored at the compiled stage, `compile` never passes one, and `data-wraps-*` is always refused. `render(…, { nodeIds: true })` passes the entry's own `parse` ids (plan 091a).
  - **The handlebars rule** (`src/handlebars-rule.ts`) is an allowlist (Jarod, after 087 review 4; design §5.13). In `compiledHtml`, every `{{` must begin exactly one of five forms, with no other whitespace. In `compiledHtml` a NAME is one segment, `[A-Za-z_][A-Za-z0-9_]{0,63}`: dotted names are refused there (087 review 6), because the transform camel-cases a dotted `{{NAME}}` but not a dotted `{{#if NAME}}`. Before the transform (the source stage) a NAME may be dot-separated segments of `[A-Za-z_][A-Za-z0-9_]*`, none empty, at most 64 characters. Either way its first segment is not `else`, `if`, `this` or `each` (handlebars.js lexes `{{else.}}` as an else branch, 087 review 5):
    - `{{NAME}}`, `{{{NAME}}}`, `{{#if NAME}}`, `{{else}}`, `{{/if}}`.

    Everything else is refused, which includes:
    - comments of any kind, `~`, `[`, `]`, quotes, `\` and helpers inside a tag;
    - a `\` right before `{{`, and a `}` right after a tag's `}}` (handlebars.js reads `{{x}}}` as one close);
    - any `{{` outside text and attribute values (tag and attribute names, the doctype, comments, `<style>`), checked by counting every `{{` in the input against the ones the rule read;
    - `{` or `}` in tag names, attribute names and doctype fields;
    - character references for braces;
    - at the compiled stage, HTML that `transformVariablesForSes` would change (a backstop: the allowlist already refuses dotted names and fallbacks). Every send path evaluates the transform's output, so `compiledHtml` must be a fixed point of it.

    The rule doesn't model handlebars.js's lexer. It refuses every construct where the two lexers could find different tag boundaries or give a tag a different role (variable, `#if`, `else`, close).

    Structurally, every tag lies inside one text run or one attribute value. A block opens, branches and closes inside one attribute value, or across text runs at the same element depth with whole elements between.

    `render`'s HTML (before the transform) is checked the same way, and may also hold the source forms `{{ NAME }}` and `{{NAME|fallback}}`, where the fallback has no `{`, `}` or `\`.
  - **Only `compiledHtml` may reach a Handlebars path** (SES, `renderForPreview`, the senders, a 088 or 091 caller), or a string that has passed `verifyHtml` at the `"compiled"` stage. Never hand `render`'s `html` to one: it is checked at the source stage, before the transform.
  - **So templates using `{{#each}}`, `{{#unless}}`, `{{#with}}`, partials or helpers get an issue from `render` and `compile`:** no HTML, nothing to publish. In the visual editor they are code-only (§5.13). The CLI's push path stores its own HTML and is unaffected.
  - **What this buys:** substitution can only remove whole elements, never markup inside a tag. It holds because every tag the rule allows ends at the same `}}` and has the same role in handlebars.js, and because the compiled-stage HTML is unchanged by `transformVariablesForSes`, so the string checked is the string evaluated.
  - `render` runs it on `html` (source stage), and `compile` runs it on `compiledHtml` (compiled stage), after `transformVariablesForSes`. On any finding they return no HTML and an issue. It never rewrites.
  - The allowlists are the 46 corpus renders, widened to what the interpreter's own allowlists can emit.
- **Re-running it:** `verifyHtml` is exported so a host (097's API adapter) can re-run it on the trusted side of the renderer boundary.
- **Still untrusted:** the HTML can be slow or large to show, and it carries arbitrary CSS. Anything showing it in a browser must isolate it in a sandboxed iframe. Never inject it with `dangerouslySetInnerHTML`.
- **Substituted HTML is outside (a).** No `allow-scripts` surface may show `compiledHtml` with values filled by Handlebars. Plan 091's canvas previews test data through `render({ props: testData })`, which escapes values and checks URLs. If a surface must show substituted HTML, it shows it where scripts can't run, or it re-runs `verifyHtml` on the substituted result and refuses on a finding.
- **For 091's island script:** an element `id` can shadow a global name (DOM clobbering), so the island must not read globals.

### 3. Trust `compile` only when `codeOnly` is false and `issues` is empty

`compile` and `render` never throw for template problems. They return partial output when:
- a template is `codeOnly`, which happens only for an import outside the allowlist or a relative import that doesn't resolve;
- the interpreter reported issues.

A caller that publishes or sends must refuse unless `codeOnly === false && issues.length === 0`.

`{{#each}}` blocks and handlebars blocks spanning elements don't make a template `codeOnly`: `parse` makes them `code` nodes, which can't be edited visually. But the handlebars allowlist (rule 2) refuses their HTML, so `render` and `compile` return an issue for them.

### 4. Op addressing

- A public op list addresses the **input** module set: every id and index refers to the tree passed in, even after earlier ops in the list moved things. The engine maps them forward.
- `inverse` addresses the **output** and is **sequential**: each op in it addresses the state left by the one before. `apply(out, result.inverse, { bundleHash: bundleHash(out), allowInternal: true })` returns the input byte for byte.
- Ids are `<index path>#<6-hex sha256>` (e.g. `0.2.1#a1b2c3`). The path counts every child, not only elements. A stale id throws `StaleOpError` with reason `"id"`; a stale `bundleHash` throws it with reason `"bundleHash"`.

### 5. `allowInternal` is about edit integrity, not privilege

`restoreOpeningTag`, `restoreChildren`, `restoreNode`, `restoreImports`, raw `setText` and `remove` with `before`/`after` carry raw source. They appear only in `inverse` and are accepted only when the caller passes `{ allowInternal: true }`. The API and MCP validate with `opSchema`, which rejects them, so never expose `internalOpSchema` to an external caller.

They give no extra power over the source, because public `replaceSource` already rewrites a whole file. What they guard is that undo restores exact bytes. Keep `inverse` lists on the server (plan 089).

`restoreChildren {id, source}` is `setInline`'s inverse: it replaces `[openEnd, closeStart)` of one element and refuses a source that changes the element's own tag or range. An element's id survives a children-only edit, so the inverse addresses the same id.

`setInline {id, runs}` (rich text inside one block, `src/inline/`) writes only that block's children, plus a `Link` import when a new link needs one (its inverse ends with `restoreImports`). It writes some strings into the TSX, so it validates like `setProp` (`src/inline/validate.ts`): a `code`, `ref` or `hb` atom and a link's `hrefExpr` must already be in the block; a new `var` must be `{{NAME}}` under the source-stage rule; every `href` passes `isAllowedUrl`; the attributes of a new mark element pass `propProblem`. Library components that act as marks are the constant `LIB_MARKS` in `src/inline/analyze.ts` (site-kit's `A` and `Code`); `STRING_ONLY` lists the components whose `children` is a string, so no marks nest inside them: those two plus `PrimaryButton` and `SecondaryButton` (a block inside one of those is plain text only). Extend both lists there. More rules of `setInline`:
- A new mark's tag must pass the real allowlists, not a copy: the interpreter's `HTML_ALLOWED` and `verify`'s `TAGS` for a lowercase tag, `RE_COMPONENTS` for a component (`tagProblem` in `validate.ts`).
- A new mark copies the template's own tag and its literal attributes: strings, bare flags and an all-literal `style={{ ... }}` object (string or number values, no identifiers or calls). Any other expression or spread attribute is dropped. A strike is a `span` with `style={{ textDecoration: "line-through" }}`, and a `span` with that style reads back as strike.
- `LIMITS.inlineTotalChars` caps the characters of all runs in one op, on top of the per-run caps.
- A mark's `key` is `e<offset>` of its element counted from the end of the block's opening tag (`openEnd`), so it survives an earlier op moving the block in the file.
- A `setInline` is refused when its block's children were already edited earlier in the same list: its marks' keys and the op's `runs` were read from the base source. Send that `setInline` in its own apply.

`replaceSource` accepts only the entry and the files in its import closure, which are the files `bundleHash` covers.

### 6. What callers must bound

This is guarantee (c) in practice.
- **The module set** must contain only the calling org's rows.
- **Sizes before parsing.** `importClosure` checks sizes before parsing anything: `LIMITS.sourceBytes` per file, `LIMITS.closureBytes` per closure (each file charged at least 256 characters) and `LIMITS.closureFiles` files. That covers `parse`, `render`, `compile`, `bundleHash` and `apply`.
- **`apply`** re-parses the entry once per op.
  - It caps ops at `LIMITS.opsPerApply` and `replaceSource` text at `LIMITS.sourceBytes`. Every parse it does (a move does two) is charged, before it runs, against `LIMITS.applyParseBytes` (2,000,000 per call), and no edit may grow the entry past `LIMITS.sourceBytes`.
  - Its patches stop searching past 2000 edits and fall back to a whole-file patch, since Myers' diff is quadratic on a large rewrite.
- **What the store calls in-process on a write** (088 `packages/template-store/src/engine.ts`):
  - `parse` (the import closure);
  - `bundleHash`;
  - `sourceHash`.

  `compile` goes through the injected 097 compiler, and the store adds its own timeout.
- **The module-level caches are bounded:**
  - parsed files: a `Map` by path, at most 512 entries and about 1 MB of source plus their ASTs; files over 200 kB and intermediate `apply` states are not cached;
  - node hashes: inputs over 256 characters are not memoised;
  - Tailwind's compiler: its class set is process-wide and grows with every distinct class it sees. The per-render caps bound one render; the renderer's RSS recycle (768 MiB) bounds the rest, and on SaaS that growth stays inside one org's execution environments.
- **What `compile` returns is capped:** `testData` (`LIMITS.testDataBytes`, walked without `JSON.stringify` or `toJSON`), `variables` (`LIMITS.variables` names of up to `LIMITS.variableName` characters), and `variableSchema` (one entry per variable, so bounded by `variables`; `example` at most 1024 characters, `EXAMPLE_MAX` in `src/variable-schema.ts`).

### 7. `bundleHash` is a persisted contract

`bundleHash = sha256(sourceHash(entry) + "\n" + sorted "path:sourceHash(file)" lines for each library file in the import closure)`, joined by `\n`, with the entry excluded from the list. `sourceHash` is the hex sha256 of the UTF-8 source; the Postgres backfill uses `encode(sha256(convert_to(src,'UTF8')),'hex')`. `test/hash.test.ts` pins a vector, and changing the format invalidates every stored hash.

### 8. The corpus gate

`test/fixtures/corpus/` is a copy of `wraps/templates`.
- Every template must render HTML, text and variables byte-identical to the esbuild reference, with no issues.
- `compiledHtml` and `compiledText` must equal the CLI push pipeline's.
- Both hold in default mode, for every template. In symbolic mode each template must equal the frozen golden, except those in `PROP_CONDITIONAL_TEMPLATES` (`test/corpus.test.ts`): site-kit's `Shell` tests their `preferencesUrl`, so their output gains one `{{#if preferencesUrl}}` block and must equal the golden without its tags. The list is closed; any other difference is a bug, not a new entry.
- `migrateVariables` is proven here too (`test/corpus-migrate.test.ts`): what it writes with `engineOnly: false` must compile in default mode to the golden and push to it through the esbuild path, and the full rewrite must compile in symbolic mode as the original does. Anywhere but the corpus its output is a proposal.
- Ops round-trip through their inverse on a sample of nodes per template; `test:corpus-full` runs every node, in 2-3 minutes.

When `wraps/templates` changes, re-copy it and keep the gate green. That includes `EXPECTED_REQUIRED` (the 23 required pairs) and the `toHaveLength(46)` in `test/variable-schema.test.ts`, the corpus schema snapshot `test/__snapshots__/corpus-variable-schema.json` (`vitest -u`), and the frozen golden `test/__snapshots__/corpus-compiled.json`: update all of them in the same change. `vitest -u` doesn't touch the golden. Commit the re-copied fixtures, then rewrite it from this folder with `../../node_modules/.bin/tsx test/scripts/freeze-corpus-goldens.ts --replace` and review its diff; the same command with `--symbolic` added rewrites `test/__snapshots__/corpus-variable-schema-symbolic.json`.

## Commands

```bash
pnpm --filter @wraps/template-engine test        # vitest: corpus gate, ops, sandbox, output, verify, security, hash
pnpm --filter @wraps/template-engine typecheck
pnpm --filter @wraps/template-engine build       # tsdown
pnpm --filter @wraps/template-engine test:corpus-full   # op round-trips on every node of every template (2-3 min)
CORPUS_TABLE=1 pnpm --filter @wraps/template-engine test  # also write the corpus and op-count reports to node_modules/.cache/template-engine-reports/
```
