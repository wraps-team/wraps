/**
 * The org's template library over the wire (design §1.2, §1.6): list the
 * library files, read one, and write one with `ifMatch`. The store
 * (`@wraps/template-store`'s `src/library.ts`) does the write; a library
 * write changes no template, draft or op row, so it doesn't recompile or
 * republish the templates that import the file, and their open drafts stay
 * keepable and undoable.
 *
 * Unreleased, like the ops routes: every handler calls `requireRollout`
 * first, then `requirePermission`, then validates with zod. No Elysia body or
 * query schema, because Elysia would answer invalid input with a 422 before
 * the rollout gate runs and reveal the route. Hidden from OpenAPI until GA.
 *
 * The file's path is a query parameter (`?path=`), not a `/*` wildcard, so a
 * path's slashes need no URL-segment decoding.
 */
import {
  getLibraryFile,
  listLibraryFiles,
  MAX_LIBRARY_PATH_LENGTH,
  type PutLibraryFileResult,
  putLibraryFile,
  type TemplateOrigin,
} from "@wraps/template-store";
import { z } from "zod";
import { requirePermission } from "../lib/require-permission";
import { requireRollout } from "../lib/require-rollout";
import { templateStoreContext } from "../lib/template-compiler";
import {
  type AuthContext,
  createAuthenticatedRoutes,
  getAuth,
} from "../middleware/auth";
import { rateLimitMiddleware } from "../middleware/rate-limit";

const HIDDEN = { detail: { hide: true } } as const;

const pathSchema = z.string().min(1).max(MAX_LIBRARY_PATH_LENGTH);

const fileQuery = z.object({ path: pathSchema });

const putBody = z
  .object({
    path: pathSchema,
    source: z.string(),
    /** A 64-hex `sourceHash` (replace only that content) or `"empty"` (create only). */
    ifMatch: z
      .union([z.literal("empty"), z.string().regex(/^[0-9a-f]{64}$/)])
      .optional(),
    /** A label: `"cli"` records the write as the CLI's. */
    client: z.literal("cli").optional(),
  })
  .strict();

type Ctx = { set: { status?: number | string } };

function fail(ctx: Ctx, status: number, body: Record<string, unknown>) {
  ctx.set.status = status;
  return body;
}

function invalidRequest(ctx: Ctx, error: z.ZodError) {
  return fail(ctx, 422, {
    error: "invalid_request",
    message: error.issues
      .map((i) => `${i.path.join(".") || "body"}: ${i.message}`)
      .join("; "),
  });
}

/**
 * `"cli"` when the CLI says so, else `"api"` for an API key and `"dashboard"`
 * for a session. The CLI authenticates with a session like the dashboard, so
 * without the label its uploads would read as dashboard edits; a caller can
 * only mislabel its own org's writes.
 */
export function libraryOrigin(
  auth: Pick<AuthContext, "apiKeyId">,
  client: "cli" | undefined
): TemplateOrigin {
  if (client === "cli") {
    return "cli";
  }
  return auth.apiKeyId ? "api" : "dashboard";
}

async function gate(
  ctx: Parameters<typeof requireRollout>[0],
  action: "read" | "write"
): Promise<{ ok: true } | { ok: false; body: unknown }> {
  const rollout = requireRollout(ctx, "template-editor");
  if (!rollout.ok) {
    return { ok: false, body: rollout.body };
  }
  const permission = await requirePermission(ctx, "templates", [action]);
  if (!permission.ok) {
    return { ok: false, body: permission.body };
  }
  return { ok: true };
}

function putAnswer(ctx: Ctx, r: PutLibraryFileResult) {
  switch (r.kind) {
    case "ok":
      return {
        path: r.path,
        sourceHash: r.sourceHash,
        version: r.version,
        created: r.created,
        unchanged: r.unchanged,
      };
    case "conflict":
      return fail(ctx, 409, {
        error: "conflict",
        message:
          r.current === null
            ? 'the library file doesn\'t exist; send ifMatch "empty" to create it'
            : "the library file changed since ifMatch: read it again and retry",
        current: r.current,
      });
    case "invalid_path":
      return fail(ctx, 422, { error: "invalid_path", message: r.reason });
    case "path_case_collision":
      return fail(ctx, 422, {
        error: "path_case_collision",
        message: `${r.existingPath} already exists; paths may not differ only in case`,
        existingPath: r.existingPath,
      });
    case "library_full":
      return fail(ctx, 422, {
        error: "library_full",
        reason: r.reason,
        message:
          r.reason === "files"
            ? "the library is at its file limit"
            : "the library is at its size limit",
      });
    case "source_too_large":
      return fail(ctx, 422, {
        error: "invalid_request",
        message: `source: at most ${r.limit} characters`,
      });
    default:
      return r satisfies never;
  }
}

export const templatesLibraryRoutes = createAuthenticatedRoutes("/v1/templates")
  .use(rateLimitMiddleware)
  .get(
    "/library",
    async (ctx) => {
      const g = await gate(ctx, "read");
      if (!g.ok) {
        return g.body;
      }
      const auth = getAuth(ctx);
      const files = await listLibraryFiles(
        templateStoreContext(auth, libraryOrigin(auth, undefined))
      );
      return { files };
    },
    HIDDEN
  )
  .get(
    "/library/file",
    async (ctx) => {
      const g = await gate(ctx, "read");
      if (!g.ok) {
        return g.body;
      }
      const query = fileQuery.safeParse(ctx.query);
      if (!query.success) {
        return invalidRequest(ctx, query.error);
      }
      const auth = getAuth(ctx);
      const file = await getLibraryFile(
        templateStoreContext(auth, libraryOrigin(auth, undefined)),
        query.data.path
      );
      if (!file) {
        return fail(ctx, 404, {
          error: "not_found",
          message: "Library file not found",
        });
      }
      return file;
    },
    HIDDEN
  )
  .put(
    "/library/file",
    async (ctx) => {
      const g = await gate(ctx, "write");
      if (!g.ok) {
        return g.body;
      }
      const body = putBody.safeParse(ctx.body);
      if (!body.success) {
        return invalidRequest(ctx, body.error);
      }
      const auth = getAuth(ctx);
      const r = await putLibraryFile(
        templateStoreContext(auth, libraryOrigin(auth, body.data.client)),
        {
          path: body.data.path,
          source: body.data.source,
          ifMatch: body.data.ifMatch,
        }
      );
      return putAnswer(ctx, r);
    },
    HIDDEN
  );
