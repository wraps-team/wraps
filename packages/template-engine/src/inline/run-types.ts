// The shape of a run, with no imports: the `./inline-schema` subpath is loaded by the dashboard's browser code and
// its canvas island, so nothing here may reach the parser.
//
// A run is { type: "text", text, marks } or an atom { type: "br" | "var" | "hb" | "ref" | "code", src?, marks }.
// A mark is { type: "bold"|"italic"|"underline"|"strike"|"code"|"link"|"span", key?, href?, hrefExpr? }.

export const MARK_TYPES = [
  "link",
  "span",
  "bold",
  "italic",
  "underline",
  "strike",
  "code",
] as const;
export type MarkType = (typeof MARK_TYPES)[number];
export const ATOM_TYPES = ["br", "var", "hb", "ref", "code"] as const;
export type AtomType = (typeof ATOM_TYPES)[number];

export type InlineMark = {
  type: MarkType;
  key?: string;
  href?: string;
  hrefExpr?: string;
};
export type InlineRun =
  | { type: "text"; text: string; marks: InlineMark[] }
  | { type: AtomType; src?: string; marks: InlineMark[] };
