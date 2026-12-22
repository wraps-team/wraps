import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

// scripts/setup-worktree.sh and scripts/review-checkout.sh must hand out current
// origin/main, never the shared checkout's local main. These tests run the real
// scripts against a throwaway repo with a local bare origin whose main is one
// commit ahead of everything the main tree knows about, and a fake pnpm, so no
// install, env file or database branch is involved.
const SCRIPTS = join(dirname(fileURLToPath(import.meta.url)), "..");
const SETUP = join(SCRIPTS, "setup-worktree.sh");
const REVIEW = join(SCRIPTS, "review-checkout.sh");

let root: string;
let main: string;
let origin: string;
let other: string;
let wt: string;
let review: string;
let staleSha: string;
let freshSha: string;

/** No GIT_* leaking in from a hook, and no user or system git config. */
function env(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const clean = Object.fromEntries(
    Object.entries(process.env).filter(
      ([k]) => !(k.startsWith("GIT_") || k.startsWith("WORKTREE_"))
    )
  );
  return {
    ...(clean as NodeJS.ProcessEnv),
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    PATH: `${join(root, "bin")}${delimiter}${process.env.PATH}`,
    ...extra,
  };
}

function git(cwd: string, ...args: string[]): string {
  const r = spawnSync("git", args, { cwd, encoding: "utf8", env: env() });
  if (r.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${r.stderr}`);
  }
  return r.stdout.trim();
}

function commit(cwd: string, file: string): string {
  writeFileSync(join(cwd, file), `${file}\n`);
  git(cwd, "add", file);
  git(cwd, "commit", "-q", "-m", file);
  return git(cwd, "rev-parse", "HEAD");
}

function identify(cwd: string): void {
  git(cwd, "config", "user.email", "t@example.com");
  git(cwd, "config", "user.name", "t");
}

function runScript(
  script: string,
  args: string[] = [],
  extra: Record<string, string> = {},
  cwd = main
) {
  const r = spawnSync("bash", [script, ...args], {
    cwd,
    encoding: "utf8",
    env: env(extra),
  });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

function branchExists(name: string): boolean {
  return git(main, "branch", "--list", name) !== "";
}

function breakOrigin(): void {
  git(main, "remote", "set-url", "origin", join(root, "no-such-origin.git"));
}

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "setup-worktree-")));
  main = join(root, "wraps");
  origin = join(root, "origin.git");
  other = join(root, "other");
  wt = join(root, "wraps.feature");
  review = join(root, "wraps.review-main");

  mkdirSync(join(root, "bin"));
  writeFileSync(
    join(root, "bin", "pnpm"),
    '#!/bin/sh\necho "$@" > pnpm-ran.txt\n'
  );
  chmodSync(join(root, "bin", "pnpm"), 0o755);

  git(root, "init", "-q", "--bare", "-b", "main", origin);
  git(root, "init", "-q", "-b", "main", main);
  identify(main);
  staleSha = commit(main, "a.txt");
  git(main, "remote", "add", "origin", origin);
  git(main, "push", "-q", "origin", "main");
  // Someone else merges. The main tree has not fetched since.
  git(root, "clone", "-q", origin, other);
  identify(other);
  freshSha = commit(other, "b.txt");
  git(other, "push", "-q", "origin", "main");
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("setup-worktree.sh", () => {
  it("starts a new branch at origin/main, not the stale local main", () => {
    // A config that would otherwise make the new branch track its start point.
    git(main, "config", "branch.autoSetupMerge", "always");

    const r = runScript(SETUP, ["feature"]);

    expect(r.code).toBe(0);
    expect(git(wt, "rev-parse", "HEAD")).toBe(freshSha);
    expect(git(main, "rev-parse", "main")).toBe(staleSha);
    expect(r.out).toContain(
      `Starting feature from origin/main (${git(main, "rev-parse", "--short", freshSha)})`
    );
    expect(
      git(main, "for-each-ref", "--format=%(upstream)", "refs/heads/feature")
    ).toBe("");
    expect(readFileSync(join(wt, "pnpm-ran.txt"), "utf8")).toContain("install");
  });

  it("honors WORKTREE_BASE", () => {
    git(main, "branch", "parent");
    git(main, "switch", "-q", "parent");
    const parentSha = commit(main, "parent.txt");
    git(main, "switch", "-q", "main");

    const r = runScript(SETUP, ["feature"], { WORKTREE_BASE: "parent" });

    expect(r.code).toBe(0);
    expect(git(wt, "rev-parse", "HEAD")).toBe(parentSha);
  });

  it("stops on an unknown WORKTREE_BASE and creates nothing", () => {
    const r = runScript(SETUP, ["feature"], { WORKTREE_BASE: "nope" });

    expect(r.code).toBe(1);
    expect(r.err).toContain("nope");
    expect(existsSync(wt)).toBe(false);
    expect(branchExists("feature")).toBe(false);
  });

  it.each([
    ["no WORKTREE_BASE", {}],
    ["a remote-tracking WORKTREE_BASE", { WORKTREE_BASE: "origin/main" }],
  ])("stops when the fetch fails with %s", (_label, extra) => {
    breakOrigin();

    const r = runScript(SETUP, ["feature"], extra as Record<string, string>);

    expect(r.code).toBe(1);
    expect(r.err).toContain("fetch");
    expect(r.err).toContain("WORKTREE_BASE");
    expect(existsSync(wt)).toBe(false);
    expect(branchExists("feature")).toBe(false);
  });

  it("builds on a local WORKTREE_BASE when the fetch fails", () => {
    breakOrigin();

    const r = runScript(SETUP, ["feature"], { WORKTREE_BASE: "main" });

    expect(r.code).toBe(0);
    expect(r.err).toContain("fetch");
    expect(git(wt, "rev-parse", "HEAD")).toBe(staleSha);
  });

  it("checks out an existing branch where it is, without fetching", () => {
    git(main, "branch", "feature", staleSha);
    breakOrigin();

    const r = runScript(SETUP, ["feature"]);

    expect(r.code).toBe(0);
    expect(git(wt, "symbolic-ref", "--short", "HEAD")).toBe("feature");
    expect(git(wt, "rev-parse", "HEAD")).toBe(staleSha);
  });

  it("provisions an existing worktree in place, without fetching", () => {
    git(main, "worktree", "add", "-q", "-b", "feature", wt);
    breakOrigin();

    const r = runScript(SETUP, ["feature"]);

    expect(r.code).toBe(0);
    expect(git(wt, "rev-parse", "HEAD")).toBe(staleSha);
  });
});

describe("review-checkout.sh", () => {
  const lastLine = (out: string) => out.trimEnd().split("\n").at(-1);
  const heads = () => git(main, "for-each-ref", "refs/heads");

  it("creates a detached checkout of origin/main and moves it forward", () => {
    const before = heads();

    const first = runScript(REVIEW);

    expect(first.code).toBe(0);
    expect(lastLine(first.out)).toBe(review);
    expect(git(review, "rev-parse", "HEAD")).toBe(freshSha);
    expect(git(review, "rev-parse", "--abbrev-ref", "HEAD")).toBe("HEAD");

    const nextSha = commit(other, "c.txt");
    git(other, "push", "-q", "origin", "main");
    // Run from inside the checkout itself.
    const second = runScript(REVIEW, [], {}, review);

    expect(second.code).toBe(0);
    expect(lastLine(second.out)).toBe(review);
    expect(git(review, "rev-parse", "HEAD")).toBe(nextSha);
    expect(heads()).toBe(before);
  });

  it.each(["a.txt", "scratch.txt"])(
    "refuses uncommitted work in %s and leaves it",
    (file) => {
      expect(runScript(REVIEW).code).toBe(0);
      writeFileSync(join(review, file), "work in progress\n");
      commit(other, "c.txt");
      git(other, "push", "-q", "origin", "main");

      const r = runScript(REVIEW);

      expect(r.code).toBe(1);
      expect(r.err).toContain(file);
      expect(r.out).not.toContain(review);
      expect(git(review, "rev-parse", "HEAD")).toBe(freshSha);
      expect(readFileSync(join(review, file), "utf8")).toBe(
        "work in progress\n"
      );
    }
  );

  it("refuses a checkout with a branch in it and leaves the branch", () => {
    git(main, "worktree", "add", "-q", "-b", "busy", review);

    const r = runScript(REVIEW);

    expect(r.code).toBe(1);
    expect(r.err).toContain("busy");
    expect(git(review, "symbolic-ref", "--short", "HEAD")).toBe("busy");
    expect(git(main, "rev-parse", "busy")).toBe(staleSha);
  });

  it("refuses a directory that is not a worktree of this repo", () => {
    mkdirSync(review);

    const r = runScript(REVIEW);

    expect(r.code).toBe(1);
    expect(r.err).toContain("not a worktree");
  });

  it("stops when the fetch fails and prints no path", () => {
    expect(runScript(REVIEW).code).toBe(0);
    breakOrigin();

    const r = runScript(REVIEW);

    expect(r.code).toBe(1);
    expect(r.err).toContain("fetch");
    expect(r.out).not.toContain(review);
  });
});
