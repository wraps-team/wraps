/**
 * The wire contract between the API and the `TemplateRenderer` Lambda
 * (plan 097): what goes in, what may come back, and the caps on both.
 *
 * Imports nothing but zod: the renderer bundles this file, and the renderer
 * must not pull in a secret-bearing module.
 */
import { z } from "zod";

/** Files in one module set the renderer accepts (the entry plus its closure). */
export const RENDERER_MAX_FILES = 50;
/** UTF-8 bytes of paths plus sources in one module set. */
export const RENDERER_MAX_BYTES = 1_000_000;
/** Below the function's 10 s timeout, so the engine's deadline fires first. */
export const RENDERER_MAX_TIMEOUT_MS = 9000;

/** Lambda's TenantId pattern (Invoke API reference), 1-256 characters. */
export const TENANT_ID_PATTERN = /^[a-zA-Z0-9._:/=+\-@ ]{1,256}$/;

export function moduleSetSize(files: Record<string, string>): {
  files: number;
  bytes: number;
} {
  let bytes = 0;
  let count = 0;
  for (const [path, source] of Object.entries(files)) {
    count += 1;
    bytes +=
      Buffer.byteLength(path, "utf8") + Buffer.byteLength(source, "utf8");
  }
  return { files: count, bytes };
}

export const moduleSetSchema = z
  .object({
    entry: z.string().min(1).max(512),
    files: z.record(z.string().min(1).max(512), z.string()),
  })
  .strict()
  .superRefine((set, ctx) => {
    if (!Object.hasOwn(set.files, set.entry)) {
      ctx.addIssue({ code: "custom", message: "the entry is not in files" });
    }
    const size = moduleSetSize(set.files);
    if (size.files > RENDERER_MAX_FILES) {
      ctx.addIssue({
        code: "custom",
        message: `more than ${RENDERER_MAX_FILES} files`,
      });
    }
    if (size.bytes > RENDERER_MAX_BYTES) {
      ctx.addIssue({
        code: "custom",
        message: `more than ${RENDERER_MAX_BYTES} bytes`,
      });
    }
  });

/**
 * Compile mode: the original input, with no `mode` key. The API never sends
 * `mode: "compile"`, so a new API still works against an old renderer, whose
 * schema is this one, strict (a deploy window or a rollback).
 */
export const rendererInputSchema = z
  .object({
    /** Must equal the invocation's tenant id on a tenant-isolated function. */
    organizationId: z.string().regex(TENANT_ID_PATTERN),
    moduleSet: moduleSetSchema,
    timeoutMs: z.number().int().positive().max(RENDERER_MAX_TIMEOUT_MS),
  })
  .strict();

export type RendererInput = z.infer<typeof rendererInputSchema>;

export const MAX_OUTPUT_CHARS = 2_000_000;

/**
 * `testData` reaches the dashboard through POST /v1/templates/compile. The
 * engine charges at most LIMITS.testDataBytes (256,000) characters, and JSON
 * escapes can serialise one as 6 bytes, so this is the engine's worst case:
 * it rejects only what the engine can't emit. The entry count needs no cap of
 * its own: each entry is charged at least 9, so the same budget bounds it.
 */
export const RENDERER_MAX_TEST_DATA_BYTES = 6 * 256_000;
export const testDataSchema = z
  .record(z.string(), z.unknown())
  .refine(
    (data) =>
      new TextEncoder().encode(JSON.stringify(data)).length <=
      RENDERER_MAX_TEST_DATA_BYTES,
    "too large"
  );

const issueSchema = z
  .object({ at: z.string().max(1024), message: z.string().max(4096) })
  .strict();

/** One `VariableSchemaEntry` from `@wraps/template-engine`, without `label`. */
const variableSchemaEntrySchema = z
  .object({
    name: z.string().max(256),
    sesName: z.string().max(256),
    type: z.enum(["string", "number", "boolean", "unknown"]),
    required: z.boolean(),
    example: z
      .union([z.string().max(1024), z.number().finite(), z.boolean()])
      .optional(),
    fallback: z.string().max(1024).optional(),
  })
  .strict();

/**
 * The engine's `CompileResult`, strictly. The renderer is untrusted output
 * (an escaped template could write anything), so every field is typed and
 * capped; anything else is "renderer returned malformed output".
 */
export const compileResultSchema = z
  .object({
    compiledHtml: z.string().max(MAX_OUTPUT_CHARS),
    compiledText: z.string().max(MAX_OUTPUT_CHARS),
    variables: z
      .array(
        z
          .object({
            name: z.string().max(256),
            fallback: z.string().max(1024).optional(),
          })
          .strict()
      )
      .max(1000),
    subject: z.string().max(10_000),
    previewText: z.string().max(10_000).optional(),
    emailType: z.enum(["marketing", "transactional"]),
    testData: testDataSchema,
    issues: z.array(issueSchema).max(500),
    codeOnly: z.boolean(),
    // Optional: an older renderer, from before the engine emitted it, omits
    // it (plan 099a's two deploys). `label` is the API's, added at read time, never the
    // renderer's.
    variableSchema: z.array(variableSchemaEntrySchema).max(1000).optional(),
  })
  .strict();

/** The renderer refused the input, or failed in a way it could report. */
export const rendererRefusalSchema = z
  .object({ error: z.string().max(1024) })
  .strict();

export const rendererOutputSchema = z.union([
  compileResultSchema,
  rendererRefusalSchema,
]);

/**
 * Render mode (plan 089b): the engine's `render(moduleSet, { props })` with
 * test data. An old renderer refuses it (`(root) unrecognized_keys`).
 * `nodeIds` asks for the canvas's `data-node-id`s; the API sends it only when
 * true, so a plain render still works against a renderer that predates it.
 */
export const rendererRenderInputSchema = z
  .object({
    mode: z.literal("render"),
    organizationId: z.string().regex(TENANT_ID_PATTERN),
    moduleSet: moduleSetSchema,
    timeoutMs: z.number().int().positive().max(RENDERER_MAX_TIMEOUT_MS),
    props: testDataSchema,
    nodeIds: z.boolean().optional(),
  })
  .strict();

export type RendererRenderInput = z.infer<typeof rendererRenderInputSchema>;

/**
 * The engine's `RenderResult` without `variables`, strictly: untrusted output,
 * like `compileResultSchema`.
 */
export const renderResultSchema = z
  .object({
    html: z.string().max(MAX_OUTPUT_CHARS),
    text: z.string().max(MAX_OUTPUT_CHARS),
    issues: z.array(issueSchema).max(500),
  })
  .strict();

export type RendererRenderResult = z.infer<typeof renderResultSchema>;

export const rendererRenderOutputSchema = z.union([
  renderResultSchema,
  rendererRefusalSchema,
]);
