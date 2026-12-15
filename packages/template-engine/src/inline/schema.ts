// The runs `setInline` takes, as a strict zod schema (the editor island's model).
import { z } from "zod";
import { LIMITS } from "../values";
import { ATOM_TYPES, MARK_TYPES } from "./run-types";

export const inlineMarkSchema = z
  .object({
    type: z.enum(MARK_TYPES),
    key: z
      .string()
      .max(32)
      .optional()
      .describe(
        "`e<offset>` of the element the mark came from, counted from the end of the block's opening tag; keeps its tag"
      ),
    href: z.string().max(LIMITS.inlineHrefChars).optional(),
    hrefExpr: z
      .string()
      .max(LIMITS.inlineSrcChars)
      .optional()
      .describe(
        "A link target written as an expression; only one already in the block"
      ),
  })
  .strict();

const marks = z.array(inlineMarkSchema).max(LIMITS.inlineMarks);

const textRun = z
  .object({
    type: z.literal("text"),
    text: z.string().max(LIMITS.inlineTextChars),
    marks,
  })
  .strict();

const atomRun = z
  .object({
    type: z.enum(ATOM_TYPES),
    src: z
      .string()
      .max(LIMITS.inlineSrcChars)
      .optional()
      .describe(
        "var: {{NAME}}. hb, ref, code: source text already in the block. br: none"
      ),
    marks,
  })
  .strict();

export const inlineRunSchema = z.union([textRun, atomRun]);
/** The characters one run holds that the engine reads or writes: its text or src, and each mark's href and hrefExpr. */
function sizeOf(r: z.infer<typeof inlineRunSchema>): number {
  let n = r.type === "text" ? r.text.length : (r.src?.length ?? 0);
  for (const m of r.marks) {
    n += (m.href?.length ?? 0) + (m.hrefExpr?.length ?? 0);
  }
  return n;
}

export const inlineRunsSchema = z
  .array(inlineRunSchema)
  .max(LIMITS.inlineRuns)
  .refine(
    (runs) =>
      runs.reduce((n, r) => n + sizeOf(r), 0) <= LIMITS.inlineTotalChars,
    {
      message: `a setInline holds at most ${LIMITS.inlineTotalChars} characters in all its runs`,
    }
  );
