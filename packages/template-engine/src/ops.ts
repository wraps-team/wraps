import { z } from "zod";
import { inlineRunsSchema } from "./inline/schema";

const id = z
  .string()
  .min(1)
  .describe("Node id from parse(), e.g. 0.2.1#a1b2c3");
const index = z.number().int().min(0);
const scalar = z.union([z.string(), z.number(), z.boolean(), z.null()]);
const propName = z
  .string()
  .regex(/^[A-Za-z_][\w-]*(?::[\w-]+)?$/, "not a JSX attribute name");

export const PALETTE_KINDS = [
  "Text",
  "Heading",
  "Button",
  "Image",
  "Divider",
  "Section",
] as const;

const insertNode = z.union([
  z.object({ palette: z.enum(PALETTE_KINDS) }).strict(),
  z
    .object({
      palette: z.literal("Columns"),
      count: z.union([z.literal(2), z.literal(3), z.literal(4)]),
    })
    .strict(),
  z
    .object({
      cloneOf: id,
      text: z
        .string()
        .optional()
        .describe("New text for a clone whose only child is text"),
    })
    .strict(),
]);

/** Public ops (design §2.2). Every id and index addresses the module set passed to `apply`. */
export const opSchema = z.discriminatedUnion("op", [
  z.object({ op: z.literal("setText"), id, text: z.string() }).strict(),
  z
    .object({ op: z.literal("setProp"), id, name: propName, value: scalar })
    .strict(),
  z
    .object({
      op: z.literal("setStyle"),
      id,
      key: z.string().regex(/^[a-zA-Z]+$/, "a camelCase CSS property"),
      value: z.union([z.string(), z.number()]),
    })
    .strict(),
  z
    .object({ op: z.literal("insert"), parentId: id, index, node: insertNode })
    .strict(),
  z.object({ op: z.literal("remove"), id }).strict(),
  z
    .object({
      op: z.literal("setColumns"),
      id,
      widths: z
        .array(z.number().int().min(1).max(100))
        .min(1)
        .max(4)
        .describe("Whole-number percents that sum to 100, one per Column"),
    })
    .strict(),
  z.object({ op: z.literal("move"), id, parentId: id, index }).strict(),
  z
    .object({
      op: z.literal("setComponentProp"),
      id,
      name: propName,
      value: scalar,
    })
    .strict(),
  z
    .object({
      op: z.literal("setInline"),
      id,
      runs: inlineRunsSchema.describe(
        "The block's rich text as runs (the same shape parseInline returns)"
      ),
    })
    .strict(),
  z
    .object({
      op: z.literal("replaceSource"),
      path: z.string().min(1),
      text: z.string(),
    })
    .strict(),
]);

/**
 * Internal ops: they only appear in `apply`'s `inverse`, and `apply` accepts
 * them only with `{ allowInternal: true }`, so API and MCP callers can never
 * send raw source through them. Each restores exact bytes.
 */
export const internalOpSchema = z.discriminatedUnion("op", [
  z
    .object({ op: z.literal("setText"), id, text: z.string(), raw: z.string() })
    .strict(),
  z
    .object({
      op: z.literal("remove"),
      id,
      // Offsets from the node's outer range to the removed range. Negative
      // when JSX text's outer whitespace reaches past what was inserted.
      before: z.number().int(),
      after: z.number().int(),
    })
    .strict(),
  z
    .object({ op: z.literal("restoreOpeningTag"), id, source: z.string() })
    .strict(),
  z
    .object({
      op: z.literal("restoreNode"),
      parentId: id,
      index,
      source: z.string(),
      offset: z.number().int().min(0),
    })
    .strict(),
  z.object({ op: z.literal("restoreImports"), source: z.string() }).strict(),
  z
    .object({ op: z.literal("restoreChildren"), id, source: z.string() })
    .strict(),
  z
    .object({
      op: z.literal("replaceSource"),
      path: z.string().min(1),
      text: z.string(),
    })
    .strict(),
]);

export type Op = z.infer<typeof opSchema>;
export type InternalOp = z.infer<typeof internalOpSchema>;
export type AnyOp = Op | InternalOp;
