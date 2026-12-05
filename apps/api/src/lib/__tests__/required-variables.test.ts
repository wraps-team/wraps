import type { TemplateVariableSchemaEntry } from "@wraps/db";
import { describe, expect, it } from "vitest";
import {
  MISSING_LIST_CAP,
  missingFrom,
  missingVariablesError,
  parseMissingVariablesError,
  requiredSesNames,
  type SendTemplate,
} from "../required-variables";

function entry(
  sesName: string,
  overrides: Partial<TemplateVariableSchemaEntry> = {}
): TemplateVariableSchemaEntry {
  return {
    name: sesName,
    sesName,
    type: "string",
    required: true,
    ...overrides,
  };
}

function tmpl(overrides: Partial<SendTemplate> = {}): SendTemplate {
  return {
    variableSchema: [entry("firstName")],
    bundleHash: "hash-1",
    publishedBundleHash: "hash-1",
    compiledHtml: "<p>Hi {{firstName}}</p>",
    ...overrides,
  };
}

describe("requiredSesNames: the gate", () => {
  it("is off without a schema", () => {
    expect(requiredSesNames(tmpl({ variableSchema: null }))).toBeNull();
  });

  it("is off without a bundleHash", () => {
    expect(
      requiredSesNames(tmpl({ bundleHash: null, publishedBundleHash: null }))
    ).toBeNull();
  });

  it("is off when SES holds a publish of a different source", () => {
    expect(
      requiredSesNames(tmpl({ publishedBundleHash: "hash-0" }))
    ).toBeNull();
    expect(requiredSesNames(tmpl({ publishedBundleHash: null }))).toBeNull();
  });

  it("is on, and requires nothing, when the HTML is null or empty", () => {
    expect(requiredSesNames(tmpl({ compiledHtml: null }))).toEqual(new Set());
    expect(requiredSesNames(tmpl({ compiledHtml: "" }))).toEqual(new Set());
  });

  it("is on for a current publish", () => {
    expect(requiredSesNames(tmpl())).toEqual(new Set(["firstName"]));
  });
});

describe("requiredSesNames: schema and HTML must agree", () => {
  it("drops a name the schema requires but the HTML guards", () => {
    const required = requiredSesNames(
      tmpl({
        variableSchema: [entry("plan")],
        compiledHtml: "{{#if plan}}<p>{{plan}}</p>{{/if}}",
      })
    );
    expect(required).toEqual(new Set());
  });

  it("drops a name that is bare in the HTML but not required in the schema", () => {
    const required = requiredSesNames(
      tmpl({
        variableSchema: [entry("firstName", { required: false })],
        compiledHtml: "<p>Hi {{firstName}}</p>",
      })
    );
    expect(required).toEqual(new Set());
  });

  it("drops a name with a fallback", () => {
    const required = requiredSesNames(
      tmpl({ variableSchema: [entry("firstName", { fallback: "there" })] })
    );
    expect(required).toEqual(new Set());
  });

  it("drops a sender-supplied name the schema marks required", () => {
    const required = requiredSesNames(
      tmpl({
        variableSchema: [
          entry("unsubscribeUrl"),
          entry("contactPropertiesPlan"),
          entry("firstName"),
        ],
        compiledHtml:
          '<a href="{{unsubscribeUrl}}">x</a>{{contactPropertiesPlan}} {{firstName}}',
      })
    );
    expect(required).toEqual(new Set(["firstName"]));
  });

  it("ignores schema entries that aren't entries", () => {
    const required = requiredSesNames(
      tmpl({
        variableSchema: [
          null,
          { required: true },
          entry("firstName"),
        ] as unknown as TemplateVariableSchemaEntry[],
      })
    );
    expect(required).toEqual(new Set(["firstName"]));
  });
});

describe("missingFrom", () => {
  const required = new Set(["a", "b", "c", "d", "e", "f"]);

  it("counts absent, undefined, null and empty string as missing, and 0 and false as values", () => {
    expect(
      missingFrom(required, {
        b: undefined,
        c: null,
        d: "",
        e: 0,
        f: false,
      })
    ).toEqual(["a", "b", "c", "d"]);
  });

  it("reads own keys only", () => {
    expect(missingFrom(new Set(["constructor", "toString"]), {})).toEqual([
      "constructor",
      "toString",
    ]);
  });

  it("returns nothing when every name has a value", () => {
    expect(missingFrom(new Set(["firstName"]), { firstName: "Ada" })).toEqual(
      []
    );
  });

  it("matches a dotted variable by its SES name", () => {
    const dotted = requiredSesNames(
      tmpl({
        variableSchema: [entry("orderId", { name: "order.id" })],
        compiledHtml: "<p>Order {{orderId}}</p>",
      })
    );
    expect(dotted).toEqual(new Set(["orderId"]));
    expect(missingFrom(dotted ?? new Set(), { orderId: "42" })).toEqual([]);
    expect(missingFrom(dotted ?? new Set(), { "order.id": "42" })).toEqual([
      "orderId",
    ]);
  });

  it("returns at most 20 names, sorted", () => {
    const many = new Set(
      Array.from({ length: 25 }, (_, i) => `v${String(i).padStart(2, "0")}`)
    );
    const missing = missingFrom(many, {});
    expect(MISSING_LIST_CAP).toBe(20);
    expect(missing).toHaveLength(20);
    expect(missing[0]).toBe("v00");
    expect(missing.at(-1)).toBe("v19");
  });
});

describe("the skipped row's error", () => {
  it("round-trips the names", () => {
    const error = missingVariablesError(["firstName", "orderId"]);
    expect(error).toBe(
      "Missing required template variables: firstName, orderId"
    );
    expect(parseMissingVariablesError(error)).toEqual(["firstName", "orderId"]);
  });

  it("gives no names for another error", () => {
    expect(parseMissingVariablesError("Bulk send failed")).toEqual([]);
    expect(parseMissingVariablesError(null)).toEqual([]);
  });
});
