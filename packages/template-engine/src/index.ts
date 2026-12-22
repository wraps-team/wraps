export {
  isSenderSupplied,
  SENDER_SUPPLIED_VARIABLES,
} from "@wraps/template-render";
export {
  type ApplyOptions,
  type ApplyResult,
  apply,
  type FileDiff,
  OpError,
  StaleOpError,
} from "./apply";
export {
  type CompileOptions,
  type CompileResult,
  compile,
  type TemplateVariable,
} from "./compile";
export { bundleHash, bundleHashOf, sourceHash } from "./hash";
export {
  type InlineBlock,
  type InlineMark,
  type InlineRun,
  inlineBlockFor,
  inlineMarkSchema,
  inlineRunSchema,
  inlineRunsSchema,
  type ParsedInline,
  parseInline,
} from "./inline";
export {
  type MigrateOptions,
  type MigrationResult,
  type MigrationSite,
  migrateVariables,
} from "./migrate-variables";
export {
  type InternalOp,
  internalOpSchema,
  type Op,
  opSchema,
  PALETTE_KINDS,
} from "./ops";
export { parse, TemplateParseError } from "./parse";
export { type RenderOptions, type RenderResult, render } from "./render";
export {
  readStyle,
  readStyles,
  type StyleProps,
  type StyleRead,
} from "./style-read";
export type {
  CodeNode,
  Doc,
  DocNode,
  DocProp,
  ElementNode,
  HandlebarsNode,
  Issue,
  ModuleSet,
  NodeKind,
  PropValue,
  RefNode,
  SourceRange,
  TextNode,
} from "./types";
export { LIMITS } from "./values";
export {
  deriveVariableSchema,
  type VariableSchemaEntry,
} from "./variable-schema";
export { verifyHtml } from "./verify";
