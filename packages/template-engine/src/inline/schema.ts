// The runs `setInline` takes, as a strict zod schema (the editor island's model).
import { z } from "zod";
import { LIMITS } from "../values";
import { ATOM_TYPES, MARK_TYPES } from "./analyze";

export const inlineMarkSchema = z
  .object({
    type: z.enum(MARK_TYPES),
    key: z
      .string()
      .max(32)
      .optional()
      .describe("`e<start>` of the element the mark came from; keeps its tag"),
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
export const inlineRunsSchema = z.array(inlineRunSchema).max(LIMITS.inlineRuns);
