// A compiled template's variable schema (plan 099a; design §6.2.3 and the
// "Refinement after the 099a scout"): one entry per variable, in the order
// of `variables`, with its type, whether a send needs it, an example and a
// fallback.
import type * as t from "@babel/types";
import { isSenderSupplied, toSesVariableName } from "@wraps/template-render";
import type { TemplateVariable } from "./compile";
import { bareUnguardedNames } from "./handlebars-rule";
import type { ParsedEntry } from "./parse";

export type VariableSchemaEntry = {
  /** The variable as the template names it (`contact.firstName`). */
  name: string;
  /** Its SES data key, `toSesVariableName(name)` (`contactFirstName`). */
  sesName: string;
  /** From the `Props` type; `"unknown"` when the type doesn't say. */
  type: "string" | "number" | "boolean" | "unknown";
  /**
   * A non-optional `Props` member, rendered bare in the HTML at least once
   * outside the then-branch of an `{{#if}}` on its own name, with no
   * `|fallback`, and not filled by the batch sender. The subject is not
   * read: the subject SES sends is the row's, which changes independently
   * (099b checks it at send time).
   */
  required: boolean;
  /** From `testData`, when it's a short string, a finite number or a boolean. */
  example?: string | number | boolean;
  /** The first occurrence's `|fallback`, HTML-escaped as in the HTML. */
  fallback?: string;
  /** Added by the API at read time from the org's `template_variable` rows; never stored. */
  label?: string;
};

type Member = {
  optional: boolean;
  type: VariableSchemaEntry["type"];
  /** The type, or a member of its union, is a number or a boolean. */
  mayBeNumber: boolean;
  mayBeBoolean: boolean;
};

const EXAMPLE_MAX = 1024;

/**
 * Derive the schema for `variables` (already truncated to
 * `LIMITS.variables`). `compiledHtml` is the verified, transformed HTML;
 * `fallbackSesNames` holds the SES name of every variable that has a
 * `|fallback` at any occurrence.
 */
export function deriveVariableSchema(
  parsed: Pick<ParsedEntry, "file" | "params">,
  variables: readonly TemplateVariable[],
  compiledHtml: string,
  testData: Record<string, unknown>,
  fallbackSesNames: ReadonlySet<string>
): VariableSchemaEntry[] {
  const members = propsMembers(parsed);
  const bare = bareUnguardedNames(compiledHtml);
  return variables.map((v) => {
    const sesName = toSesVariableName(v.name);
    const member = v.name.includes(".") ? undefined : members?.get(v.name);
    const entry: VariableSchemaEntry = {
      name: v.name,
      sesName,
      type: member?.type ?? "unknown",
      required:
        member !== undefined &&
        !member.optional &&
        bare.has(sesName) &&
        !fallbackSesNames.has(sesName) &&
        !isSenderSupplied(sesName),
    };
    const example = exampleOf(testData, v.name) ?? exampleOf(testData, sesName);
    if (example !== undefined) {
      entry.example = example;
    }
    if (v.fallback !== undefined) {
      entry.fallback = v.fallback;
    }
    return entry;
  });
}

function exampleOf(
  testData: Record<string, unknown>,
  key: string
): string | number | boolean | undefined {
  if (!Object.hasOwn(testData, key)) {
    return;
  }
  const value = testData[key];
  if (typeof value === "string" && value.length <= EXAMPLE_MAX) {
    return value;
  }
  if (typeof value === "number" && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === "boolean") {
    return value;
  }
  return;
}

/**
 * The members of the component's props type, or null when there is no
 * `Props` the derivation can read: no annotation, an imported type,
 * `Readonly<…>`, an intersection, a generic, or a `const X: FC<Props>`.
 */
export function propsMembers(
  parsed: Pick<ParsedEntry, "file" | "params">
): Map<string, Member> | null {
  const param = parsed.params[0];
  if (param === undefined) {
    return null;
  }
  const holder = param.type === "AssignmentPattern" ? param.left : param;
  const annotation =
    "typeAnnotation" in holder ? holder.typeAnnotation : undefined;
  if (annotation?.type !== "TSTypeAnnotation") {
    return null;
  }
  const type = annotation.typeAnnotation;
  if (type.type === "TSTypeLiteral") {
    return membersOf(type.members);
  }
  if (
    type.type !== "TSTypeReference" ||
    type.typeName.type !== "Identifier" ||
    type.typeArguments
  ) {
    return null;
  }
  const decl = findTypeDeclaration(parsed.file.ast, type.typeName.name);
  if (decl === null || decl.typeParameters) {
    return null;
  }
  if (decl.type === "TSInterfaceDeclaration") {
    return membersOf(decl.body.body);
  }
  return decl.typeAnnotation.type === "TSTypeLiteral"
    ? membersOf(decl.typeAnnotation.members)
    : null;
}

/** The first top-level type alias or interface named `name` (one pass, no alias chains). */
export function findTypeDeclaration(
  ast: t.File,
  name: string
): t.TSTypeAliasDeclaration | t.TSInterfaceDeclaration | null {
  for (const statement of ast.program.body) {
    const d =
      statement.type === "ExportNamedDeclaration"
        ? statement.declaration
        : statement;
    if (
      (d?.type === "TSTypeAliasDeclaration" ||
        d?.type === "TSInterfaceDeclaration") &&
      d.id.name === name
    ) {
      return d;
    }
  }
  return null;
}

function membersOf(elements: readonly t.TSTypeElement[]): Map<string, Member> {
  const members = new Map<string, Member>();
  for (const el of elements) {
    if (el.type !== "TSPropertySignature" || el.computed) {
      continue;
    }
    let key: string;
    if (el.key.type === "Identifier") {
      key = el.key.name;
    } else if (el.key.type === "StringLiteral") {
      key = el.key.value;
    } else {
      continue;
    }
    if (members.has(key)) {
      continue;
    }
    const type = el.typeAnnotation?.typeAnnotation;
    members.set(key, {
      optional: el.optional === true || allowsMissing(type),
      type: primitiveOf(type),
      mayBeNumber: mayBe(type, "number"),
      mayBeBoolean: mayBe(type, "boolean"),
    });
  }
  return members;
}

function allowsMissing(type: t.TSType | undefined): boolean {
  return (
    type?.type === "TSUnionType" &&
    type.types.some(
      (u) => u.type === "TSUndefinedKeyword" || u.type === "TSNullKeyword"
    )
  );
}

/** Whether a type allows a number or a boolean, `number | null` and `0 | 1` included. */
function mayBe(
  type: t.TSType | undefined,
  primitive: "number" | "boolean"
): boolean {
  switch (type?.type) {
    case "TSNumberKeyword":
      return primitive === "number";
    case "TSBooleanKeyword":
      return primitive === "boolean";
    case "TSLiteralType":
      return type.literal.type === "BooleanLiteral"
        ? primitive === "boolean"
        : primitive === "number" &&
            (type.literal.type === "NumericLiteral" ||
              type.literal.type === "UnaryExpression");
    case "TSParenthesizedType":
      return mayBe(type.typeAnnotation, primitive);
    case "TSUnionType":
      return type.types.some((u) => mayBe(u, primitive));
    default:
      return false;
  }
}

function primitiveOf(type: t.TSType | undefined): Member["type"] {
  switch (type?.type) {
    case "TSStringKeyword":
      return "string";
    case "TSNumberKeyword":
      return "number";
    case "TSBooleanKeyword":
      return "boolean";
    default:
      return "unknown";
  }
}
