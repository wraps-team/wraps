export { type CompileResult, compile, type TemplateVariable } from "./compile";
export { bundleHash, sourceHash } from "./hash";
export { LIMITS } from "./interpreter";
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
