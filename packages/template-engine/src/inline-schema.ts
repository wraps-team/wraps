// The `./inline-schema` subpath: the runs a `setInline` takes, as zod schemas and types, for the dashboard's
// browser code and its canvas island. Its import graph must stay out of the parser (Babel, React, parse5);
// `test/inline-schema-subpath.test.ts` walks it.
export {
  ATOM_TYPES,
  type AtomType,
  type InlineMark,
  type InlineRun,
  MARK_TYPES,
  type MarkType,
} from "./inline/run-types";
export {
  inlineMarkSchema,
  inlineRunSchema,
  inlineRunsSchema,
} from "./inline/schema";
