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

`run` takes `--engine chromium|webkit|firefox|firefox-installed`, `--scenario <name>` (the table below), `--only <text in a case name>`
and `--from <case name>` (rich-text is one flow and takes neither). `serve` picks free ports unless you pass `--web-port` and
`--api-port`.

`serve` refuses to start unless it gets a test database branch of its own: `apps/web/.env.test` needs `DATABASE_URL`,
`NEON_API_KEY` and `NEON_PROJECT_ID`. Both apps also read `apps/web/.env.local`. Logs, screenshots, results and the login go to
`canvas/.out/`, which git ignores.

`run` exits non-zero on a failed check, a crash, a run with no case, an expected check that didn't happen, or a restart that
counts. The expected names are in `scenarios/<name>.checks.json`, so a new check goes there too. An `--only` or `--from` run
doesn't judge missing names, and says so.

A case whose canvas frame the driver lost is run again, up to three times. Which restarts count:

- `chromium`, `webkit` and `firefox-installed`: any restart, a reload that got a lost frame back included. They don't lose
  frames, so it is a finding to look at.
- `firefox`: a restart that threw away a failed check, which is printed.

`run` doesn't wait forever on a lost frame. A case that goes 5 minutes without a `PASS`, `FAIL` or `NOTE` line is stopped:
if its canvas frame no longer answers it is run again like any lost frame, otherwise it fails. The same silence outside a
case (all of `rich-text`, which has none) fails the scenario.

The editor gives its first read of a template 10 s, and makes it once more. When a very busy machine runs both out, the
template opens on Design instead of Visual and no canvas comes, so `inspector` reloads the page. That is the editor's
behaviour, not a lost frame, but `inspector` can't tell the two apart: it prints this reload as one for a lost frame and
counts it as a restart.

## Browsers

```bash
pnpm --filter @wraps/e2e exec playwright-core install chromium firefox
```

WebKit runs in Docker, in `mcr.microsoft.com/playwright:v<playwright-core version>-noble` on the host network, so it needs
Linux and a working `docker`. `run` starts the container; `stop` removes it.

`firefox-installed` is the machine's own `/usr/bin/firefox`, run headless with a `HOME` under `.out/`, a new profile and no
display, so a Firefox you have open and its profile are not touched. The system's package manager moves its version, so `run`
prints it and first checks that it launches, reads a canvas-like frame and blurs the page on a click into it.

## What `firefox-installed` does differently

Playwright drives it over WebDriver BiDi, where four things are missing. `lib/installed.mjs` stands in for them, in this
engine only:

- A double-click never fires `dblclick`. The text editor is opened by two real clicks and a `dblclick` the script dispatches.
  This does not show that a person's double-click opens the editor, or that it selects the word. The `real-slash` scenario
  checks the first with a real double-click.
- A request's body reads as null, so the page's `fetch` is wrapped to hand each body to the script.
- `requestfailed` never fires for a held request the page gives up on, so the wrapped `fetch` reports that too.
- `route.fetch` of a POST hangs without the body, which is passed in.

It is also slower, so the check that the canvas frame is alive, which `inspector` and `rich-text` make before they press or
read in it, gets 15 s here and 5 s in the other engines: one has taken 4.8 s with the frame still alive. A canvas that
takes 5 to 15 s to answer is accepted here, where in Chromium or WebKit the case would reload and fail the run.

`inspector`'s "D (Weight)" and "D (Insert below)" checks ("a pick as the lock starts sends no edit") make no pick in this
engine, nor in Chromium or WebKit: the popup has closed by itself before the script would click. There they show only that
it closes and that no edit is sent.

A double-click on an item of the insert menu is left as it is: two clicks land there, so it no longer tests a double-click.

## Scenarios

| Scenario | What it checks |
|---|---|
| `rich-text` | Editing text in the canvas: marks, links, variables, paste, a refused or conflicting save, the Code view |
| `inspector` | Style groups, alignment, column count and widths, and the lock while a text edit is open |
| `outline` | The Outline panel: selection, drag and keyboard moves, and what happens while a move is out |
| `slash` | The `/` insert menu: where it opens, what it inserts, where focus goes, when it stays shut |
| `toolbar` | The toolbar over the selected block: its place, each action and its Undo, what stays clickable around it, when it is away, where focus goes |
| `padding` | The grips that set the selected block's padding: a drag of each side and its Undo, when nothing is sent, which sides have a grip, and what stays clickable around them |
| `columns` | The grips on the edges between a Row's columns: a drag and its Undo, which Rows have them, the 5% limit, both preview widths and a change of width mid-drag, clicks beside a grip, and how they sit with the padding grips and `/` |
| `real-inspector` | A press on another block with a value typed but not sent, and focus after a column width is set |
| `real-outline` | Picked-up rows against presses into the canvas and another window, keyboard moves, a held drag |
| `real-slash` | Where focus goes around the insert menu, and a real double-click opening the text editor |
| `real-padding` | A padding drag over the frame and out of its pane, where focus goes around it, and real double-clicks past the grips |
| `real-columns` | A column drag over the frame, where focus goes around it, one Undo, and a double-click beside a grip |

The `real-*` scenarios run in `firefox-installed` alone. They drive Firefox over WebDriver BiDi with no Playwright between,
so each gesture is the browser's own. They don't check Firefox's quick find on `/`: headless Firefox has no quick find bar.

## Which engine is required

| Scenario | `chromium` | `webkit` | `firefox` | `firefox-installed` |
|---|---|---|---|---|
| `rich-text` | required | required | information | required |
| `inspector` | required | required | information | required |
| `outline` | required | required | information | required |
| `slash` | required | required | information | required |
| `toolbar` | required | required | information | required |
| `padding` | required | required | information | required |
| `columns` | required | required | information | required |
| `real-inspector`, `real-outline`, `real-slash`, `real-padding`, `real-columns` | not run | not run | not run | required |

`firefox` is Playwright's build, not the Firefox people run. A scenario's result there is information, not a gate, once
`firefox-installed` has passed that scenario in full three runs in a row. `run` still exits non-zero when it fails.

No required engine makes the pick in `inspector`'s two D checks. A pass there means "popup closes, no edit sent; pick not
exercised". Only Playwright's Firefox still has the popup open and makes the pick, and it fails both checks, so it can't gate a
change; run it there when you change the inspector's popups or its lock. The editor's unit test
"while a text edit is open, saving or refused, edit and undo are refused and edit requests ignored" covers that such an edit
is refused. It opens no popup, so it doesn't cover the control showing the old value and closing.

`slash`'s "double-click on an item" check is two clicks in `firefox-installed`, so dropping Playwright's Firefox for `slash`
loses the only Firefox run that double-clicks a menu item. `chromium` and `webkit` still test it as a double-click;
`real-slash`'s double-click is on canvas text.

Playwright's Firefox can lose the canvas frame (`FRAME EVAL about:srcdoc evaluate hung`), so a run may need repeating. Names it
can't test are in each scenario's `.checks.json` under `skip`, with the reason.

Known failures in Playwright's Firefox, which still fail the run:

- `inspector`: "D (Weight)" and "D (Insert below)": the pick sends an edit. The case then stops: after three restarts it also
  prints "D weight: threw" and "D insert: threw", and its two "unlocks" checks are reported missing.

Two `outline` checks run in `firefox-installed` alone, the one engine here whose driver blurs the window when a second page
is brought to the front: "window left while picked up: the row stays up meanwhile" and "then a click straight into the canvas:
the row goes back".

## A second keep that isn't a failure

The editor keeps a draft 5 s after an edit, and again as the page is left. When a case leaves the page while the first keep
is still out, the browser drops its reply, so the page sends a second keep and gets a 404. That retry protects the edit, so
"no failed editor requests" doesn't count such a 404, in any engine, when all of these hold: the same draft had a keep
before, the page was being left, no earlier keep of the draft had been answered when it began to leave, and the saved
template's tree is the tree the page last read of the draft, in a read sent after its last write was answered, with no
write still out. It is printed as a `NOTE` each time. Any other 404 on a keep fails as before (`lib/drafts.mjs`).

A case that undoes reads what it compares first and then presses Undo as soon as it is on (`lib/undo.mjs`): the draft is kept
5 s after an edit, and there is nothing to undo from then on. A case that finds it already kept fails at once and says how long
after the last write's answer the keep was sent: under 5 s the editor kept it too soon, otherwise the script was too slow.
A keep that comes too soon is looked for only where a case presses Undo.

## Before the first case

`run` first opens one editor page. It stops with one line if the page keeps reloading by itself (the dev server's "HMR hash
mismatch" loop, seen after a server restart; cause not known: run `stop`, then `serve`), or if the outline never shows. Seen
twice: once a restart alone didn't clear the loop, and both times deleting `apps/web/.next/dev` while the servers were stopped
did. `serve` doesn't delete it by itself. `setup` meets the same loop as a timeout on `/auth`.
It then sends one edit, undo and keep on a scratch template, so `next dev` has compiled the editor's routes: a first compile
can take longer than the 10 s the editor waits for a reply, which would fail whichever case got there first.
