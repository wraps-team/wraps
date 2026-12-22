/**
 * An in-memory stand-in for the templates routes `push` and `pull` call, with
 * the server's conflict rules, plus a temp project to run the commands in.
 */
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

export const sha = (s: string) =>
  createHash("sha256").update(s, "utf8").digest("hex");

export type Origin = "cli" | "api" | "dashboard";

export type ServerFile = { source: string; lastEditedFrom: Origin };

export type ServerTemplate = ServerFile & {
  id: string;
  subject?: string;
  updatedAt?: string;
};

export type Request = {
  method: string;
  /** Path below the API base, with the query string. */
  path: string;
  org: string | null;
  body: any;
};

type Interceptor = {
  method: string;
  path: RegExp;
  times: number;
  respond: (request: Request) => Promise<Response | null> | Response | null;
};

const json = (
  status: number,
  body: unknown,
  headers?: Record<string, string>
) => new Response(JSON.stringify(body), { status, headers });

export function createFakeApi() {
  const templates = new Map<string, ServerTemplate>();
  let clock = Date.UTC(2026, 11, 1);
  const tick = () => {
    clock += 1000;
    return new Date(clock).toISOString();
  };
  const SEEDED_AT = new Date(clock).toISOString();
  const library = new Map<string, ServerFile>();
  const requests: Request[] = [];
  const interceptors: Interceptor[] = [];
  const state = {
    /** false: the org is outside the rollout, or the API predates the library. */
    hasLibrary: true,
    /** true: an API that drops `ifMatch` and sends no hash or write time. */
    old: false,
    /**
     * true: an API with `ifMatch` but not `ifUpdatedAt`. Its batch replies
     * carry no `updatedAt`, and its batch conflicts no `lastEditedFrom`.
     */
    noIfUpdatedAt: false,
  };

  function pushOne(body: any) {
    const existing = templates.get(body.slug);
    const ifMatch = state.old ? undefined : body.ifMatch;
    let conflict = false;
    if (existing && !body.force) {
      const byPush = existing.lastEditedFrom === "cli";
      if (ifMatch === undefined) {
        conflict = !byPush;
      } else {
        conflict =
          ifMatch === "empty" ||
          sha(existing.source) !== ifMatch ||
          (!state.noIfUpdatedAt &&
            body.ifUpdatedAt !== undefined &&
            !byPush &&
            body.ifUpdatedAt !== (existing.updatedAt ?? SEEDED_AT));
      }
    }
    if (existing && conflict) {
      return {
        slug: body.slug,
        conflict: true,
        message: "Template was edited on the dashboard since last push",
        lastEditedFrom: existing.lastEditedFrom,
        updatedAt: existing.updatedAt ?? SEEDED_AT,
        ...(state.old ? {} : { currentSourceHash: sha(existing.source) }),
      };
    }
    const id = existing?.id ?? `tpl-${body.slug}`;
    templates.set(body.slug, {
      id,
      source: body.source,
      subject: body.subject,
      lastEditedFrom: "cli",
      updatedAt: tick(),
    });
    return {
      slug: body.slug,
      id,
      conflict: false,
      ...(state.old ? {} : { updatedAt: templates.get(body.slug)?.updatedAt }),
    };
  }

  function putLibrary(body: any): Response {
    const existing = library.get(body.path);
    const hash = sha(body.source);
    const current = existing
      ? { sourceHash: sha(existing.source), version: 1 }
      : null;
    const refused =
      body.ifMatch !== undefined &&
      (body.ifMatch === "empty"
        ? existing !== undefined
        : current?.sourceHash !== body.ifMatch);
    if (refused) {
      return json(409, { error: "conflict", message: "changed", current });
    }
    const unchanged = current?.sourceHash === hash;
    if (!unchanged) {
      library.set(body.path, {
        source: body.source,
        lastEditedFrom: body.client === "cli" ? "cli" : "api",
      });
    }
    return json(200, {
      path: body.path,
      sourceHash: hash,
      version: 1,
      created: !existing,
      unchanged,
    });
  }

  function route(request: Request): Response {
    const url = new URL(request.path, "https://api.test");
    const key = `${request.method} ${url.pathname}`;
    if (url.pathname.startsWith("/v1/templates/library")) {
      if (!state.hasLibrary) {
        return json(404, { error: "Template not found" });
      }
      if (key === "GET /v1/templates/library") {
        return json(200, {
          files: [...library].map(([path, f]) => ({
            path,
            sourceHash: sha(f.source),
            version: 1,
            updatedAt: "2026-12-01T00:00:00.000Z",
            lastEditedFrom: f.lastEditedFrom,
            usedBy: 0,
          })),
        });
      }
      if (key === "PUT /v1/templates/library/file") {
        return putLibrary(request.body);
      }
      const path = url.searchParams.get("path") ?? "";
      const file = library.get(path);
      return file
        ? json(200, {
            path,
            source: file.source,
            sourceHash: sha(file.source),
          })
        : json(404, { error: "not_found" });
    }
    if (key === "GET /v1/templates/pull") {
      return json(200, {
        templates: [...templates].map(([slug, t]) => ({
          id: t.id,
          slug,
          source: t.source,
          sourceHash: sha(t.source),
          lastEditedFrom: t.lastEditedFrom,
          ...(state.old ? {} : { updatedAt: t.updatedAt ?? SEEDED_AT }),
        })),
        nextCursor: null,
      });
    }
    if (key === "POST /v1/templates/push") {
      const r: any = pushOne(request.body);
      return r.conflict
        ? json(409, { error: "conflict", ...r })
        : json(200, { id: r.id, slug: r.slug, updatedAt: r.updatedAt });
    }
    if (key === "POST /v1/templates/push/batch") {
      const results = request.body.templates.map(pushOne);
      const without = (key: string) => (r: any) =>
        state.noIfUpdatedAt ? { ...r, [key]: undefined } : r;
      const conflicts = results
        .filter((r: any) => r.conflict)
        .map(without("lastEditedFrom"));
      const done = results
        .filter((r: any) => !r.conflict)
        .map(without("updatedAt"));
      return conflicts.length > 0
        ? json(409, { error: "conflict", conflicts, results: done })
        : json(200, { results: done });
    }
    return json(404, { error: "Not found" });
  }

  return {
    templates,
    library,
    requests,
    state,

    /** A subject edit on the dashboard, which leaves the source alone. */
    retitle(slug: string, subject: string) {
      const row = templates.get(slug);
      if (!row) {
        throw new Error(`no template ${slug}`);
      }
      templates.set(slug, {
        ...row,
        subject,
        lastEditedFrom: "dashboard",
        updatedAt: tick(),
      });
    },

    /** Answer the next `times` matching requests yourself; null falls through. */
    on(
      method: string,
      path: RegExp,
      respond: Interceptor["respond"],
      times = 1
    ) {
      interceptors.push({ method, path, respond, times });
    },

    /** `"GET /v1/templates/library"` style lines, in order. */
    calls: () =>
      requests.map((r) => `${r.method} ${r.path.split("?")[0] ?? r.path}`),

    fetch: async (
      url: string,
      init: {
        method?: string;
        body?: string;
        headers?: Record<string, string>;
      } = {}
    ): Promise<Response> => {
      const request: Request = {
        method: init.method ?? "GET",
        path: url.replace("https://api.test", ""),
        org: init.headers?.["X-Organization-Id"] ?? null,
        body: init.body === undefined ? undefined : JSON.parse(init.body),
      };
      requests.push(request);
      const hit = interceptors.find(
        (i) =>
          i.times > 0 &&
          i.method === request.method &&
          i.path.test(request.path)
      );
      if (hit) {
        hit.times -= 1;
        const answer = await hit.respond(request);
        if (answer) {
          return answer;
        }
      }
      return route(request);
    },
  };
}

export type FakeApi = ReturnType<typeof createFakeApi>;

/** A temp project with `wraps/wraps.config.ts`, for one test. */
export async function createProject(config: Record<string, unknown> = {}) {
  const root = await mkdtemp(join(tmpdir(), "templates-project-"));
  const wraps = join(root, "wraps");
  const lockfilePath = join(wraps, ".wraps", "lockfile.json");

  async function write(path: string, content: string) {
    const file = join(wraps, path);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, content, "utf-8");
  }

  await write(
    "wraps.config.ts",
    `export default ${JSON.stringify({ org: "acme", ...config })};\n`
  );
  await mkdir(join(wraps, "templates"), { recursive: true });

  return {
    root,
    wraps,
    write,
    read: (path: string) => readFile(join(wraps, path), "utf-8"),
    lockfile: async () => JSON.parse(await readFile(lockfilePath, "utf-8")),
    async setLockfile(lockfile: Record<string, unknown>) {
      await write(
        ".wraps/lockfile.json",
        JSON.stringify({
          version: "1.0.0",
          lastSync: "",
          templates: {},
          workflows: {},
          ...lockfile,
        })
      );
    },
    remove: () => rm(root, { recursive: true, force: true }),
  };
}

export type Project = Awaited<ReturnType<typeof createProject>>;
