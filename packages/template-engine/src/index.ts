export {
  type ApplyOptions,
  type ApplyResult,
  apply,
  type FileDiff,
  OpError,
  StaleOpError,
} from "./apply";
export { type CompileResult, compile, type TemplateVariable } from "./compile";
export { bundleHash, bundleHashOf, sourceHash } from "./hash";
export {
  type InternalOp,
  internalOpSchema,
  type Op,
  opSchema,
  PALETTE_KINDS,
} from "./ops";
export { parse, TemplateParseError } from "./parse";
export { type RenderOptions, type RenderResult, render } from "./render";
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
export { verifyHtml } from "./verify";
