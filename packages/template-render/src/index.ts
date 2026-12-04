export {
  buildSesRenderData,
  extractCanonicalVars,
  flattenVariablesForSes,
  normalizePlainTextForSes,
  normalizePlainTextMustaches,
  toSesVariableName,
  transformVariablesForSes,
} from "./mustache-case";
export {
  type CompiledTemplate,
  compileTemplate,
  nestKeys,
  renderTemplate,
  renderTemplateStrict,
} from "./render";
export {
  isSenderSupplied,
  SENDER_SUPPLIED_VARIABLES,
} from "./sender-variables";
