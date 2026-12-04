/**
 * Builds `src/renderer.ts` the way SST's nodejs build does for a function
 * (one esbuild bundle, ESM, platform node, minified, with SST's
 * createRequire banner and the renderer's `nodejs.plugins` file), and runs
 * the built handler in a child process.
 *
 * A child process because the handler deletes AWS credential variables and
 * calls `process.exit` by design; neither may touch the vitest worker.
 */
import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { build, type Plugin } from "esbuild";
// The plugin file both SST configs pass as the renderer's nodejs.plugins.
import rendererPlugins from "../../../../../infra/renderer-esbuild-plugins.mjs";

const API_ROOT = path.resolve(import.meta.dirname, "../../..");

export type RendererBundle = {
  file: string;
  bytes: number;
  /** esbuild metafile input paths, relative to apps/api. */
  inputs: string[];
  runner: string;
};

const RUNNER = `
import { readFileSync } from "node:fs";
const bundle = process.argv[2];
const { calls } = JSON.parse(readFileSync(0, "utf8"));
const t0 = performance.now();
const mod = await import(bundle);
const out = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
out({ kind: "loaded", ms: performance.now() - t0, credentials: ["AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_SESSION_TOKEN"].filter((k) => k in process.env), sst: Object.keys(process.env).filter((k) => k.startsWith("SST_")) });
for (const call of calls) {
  if (call.pollute) { Array.prototype.__renderer_test_marker = 1; }
  const s = performance.now();
  const result = await mod.handler(call.event, call.tenantId === undefined ? {} : { tenantId: call.tenantId });
  out({ kind: "result", ms: performance.now() - s, result });
}
`;

export async function buildRendererBundle(): Promise<RendererBundle> {
  const dir = mkdtempSync(path.join(tmpdir(), "wraps-renderer-"));
  const file = path.join(dir, "renderer.mjs");
  const result = await build({
    entryPoints: [path.join(API_ROOT, "src/renderer.ts")],
    absWorkingDir: API_ROOT,
    bundle: true,
    format: "esm",
    platform: "node",
    target: "node24",
    minify: true,
    outfile: file,
    metafile: true,
    logLevel: "silent",
    plugins: rendererPlugins as Plugin[],
    banner: {
      js: "import { createRequire as topLevelCreateRequire } from 'module';const require = topLevelCreateRequire(import.meta.url);",
    },
  });
  const runner = path.join(dir, "runner.mjs");
  writeFileSync(runner, RUNNER);
  const meta = result.metafile;
  return {
    file,
    bytes: meta.outputs[path.relative(API_ROOT, file)]?.bytes ?? 0,
    inputs: Object.keys(meta.inputs),
    runner,
  };
}

export type RendererCall = {
  event: unknown;
  tenantId?: string;
  /** Change Array.prototype before this call: stands in for an escape. */
  pollute?: boolean;
};

export type RunOutcome = {
  code: number | null;
  loaded: { ms: number; credentials: string[]; sst: string[] } | null;
  results: Array<{ ms: number; result: unknown }>;
  stderr: string;
};

/** Runs the built handler over `calls` in one fresh process (one "environment"). */
export function runRenderer(
  bundle: RendererBundle,
  calls: RendererCall[],
  env: Record<string, string> = {}
): Promise<RunOutcome> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [bundle.runner, bundle.file], {
      env: { PATH: process.env.PATH ?? "", NODE_ENV: "production", ...env },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => {
      stdout += d;
    });
    child.stderr.on("data", (d) => {
      stderr += d;
    });
    child.on("error", reject);
    child.on("close", (code) => {
      const lines = stdout
        .split("\n")
        .filter(Boolean)
        .map((l) => JSON.parse(l));
      resolve({
        code,
        loaded: lines.find((l) => l.kind === "loaded") ?? null,
        results: lines.filter((l) => l.kind === "result"),
        stderr,
      });
    });
    child.stdin.end(JSON.stringify({ calls }));
  });
}
