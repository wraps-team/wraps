# Canvas browser checks

Browser checks of the template editor's canvas against the checkout you are in: a real sign-up, real templates and this
checkout's own test database branch. They don't run in CI.

## Commands

From the repo root:

```bash
pnpm --filter @wraps/e2e canvas serve   # builds what the apps import and the canvas island, starts web and API
pnpm --filter @wraps/e2e canvas setup   # signs up a throwaway account and saves its login
pnpm --filter @wraps/e2e canvas run     # every scenario in every engine; takes over an hour
pnpm --filter @wraps/e2e canvas stop    # stops what serve and run started
```

`run` takes `--engine chromium|webkit|firefox`, `--scenario rich-text|inspector|outline|slash|toolbar`, `--only <text in a case name>`
and `--from <case name>` (rich-text is one flow and takes neither). `serve` picks free ports unless you pass `--web-port` and
`--api-port`.

`serve` refuses to start unless it gets a test database branch of its own: `apps/web/.env.test` needs `DATABASE_URL`,
`NEON_API_KEY` and `NEON_PROJECT_ID`. Both apps also read `apps/web/.env.local`. Logs, screenshots, results and the login go to
`canvas/.out/`, which git ignores.

`run` exits non-zero on a failed check, a crash, a run with no case, an expected check that didn't happen, or a restart that
counts. The expected names are in `scenarios/<name>.checks.json`, so a new check goes there too. An `--only` or `--from` run
doesn't judge missing names, and says so.

A case whose canvas frame the driver lost is run again, up to three times. Which restarts count:

- `chromium` and `webkit`: any restart. They don't lose frames, so it is a finding to look at.
- `firefox`: a restart that threw away a failed check, which is printed.

`run` doesn't wait forever on a lost frame. A case that goes 5 minutes without a `PASS`, `FAIL` or `NOTE` line is stopped:
if its canvas frame no longer answers it is run again like any lost frame, otherwise it fails. The same silence outside a
case (all of `rich-text`, which has none) fails the scenario.

## Browsers

```bash
pnpm --filter @wraps/e2e exec playwright-core install chromium firefox
```

WebKit runs in Docker, in `mcr.microsoft.com/playwright:v<playwright-core version>-noble` on the host network, so it needs
Linux and a working `docker`. `run` starts the container; `stop` removes it.

## Scenarios

| Scenario | What it checks |
|---|---|
| `rich-text` | Editing text in the canvas: marks, links, variables, paste, a refused or conflicting save, the Code view |
| `inspector` | Style groups, alignment, column count and widths, and the lock while a text edit is open |
| `outline` | The Outline panel: selection, drag and keyboard moves, and what happens while a move is out |
| `slash` | The `/` insert menu: where it opens, what it inserts, where focus goes, when it stays shut |
| `toolbar` | The toolbar over the selected block: its place, each action and its Undo, what stays clickable around it, when it is away, where focus goes |

## Which engine is required

| Scenario | `chromium` | `webkit` | `firefox` |
|---|---|---|---|
| `rich-text` | required | required | required |
| `inspector` | required | required | required |
| `outline` | required | required | required |
| `slash` | required | required | required |
| `toolbar` | required | required | required |

`firefox` is Playwright's build, not the Firefox people run. It can lose the canvas frame (`FRAME EVAL about:srcdoc evaluate
hung`), so a run may need repeating. Names it can't test are in each scenario's `.checks.json` under `skip`, with the reason.

Known failures in Playwright's Firefox, which still fail the run:

- `inspector`: "D (Weight)" and "D (Insert below)": the pick sends an edit. The case then stops: after three restarts it also
  prints "D weight: threw" and "D insert: threw", and its two "unlocks" checks are reported missing.
- `slash`: "no failed editor requests": the page sends a second save of a draft that was already saved, and gets a 404.

Two `outline` checks run in no engine, because no driver here blurs the window: "window left while picked up: the row stays up
meanwhile" and "then a click straight into the canvas: the row goes back".

## Before the first case

`run` first opens one editor page. It stops with one line if the page keeps reloading by itself (the dev server's "HMR hash
mismatch" loop, seen twice after a server restart; cause not known: run `stop`, then `serve`), or if the outline never shows.
It then sends one edit, undo and keep on a scratch template, so `next dev` has compiled the editor's routes: a first compile
can take longer than the 10 s the editor waits for a reply, which would fail whichever case got there first.
