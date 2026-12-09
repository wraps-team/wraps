/**
 * Plan 089b: the renderer protocol's second mode. Compile keeps its original
 * shape (no `mode` key), so an old renderer and a new API agree; render is a
 * shape an old renderer refuses, and its output is capped like compile's.
 */
import { describe, expect, it } from "vitest";
import {
  MAX_OUTPUT_CHARS,
  RENDERER_MAX_TEST_DATA_BYTES,
  rendererInputSchema,
  rendererRenderInputSchema,
  rendererRenderOutputSchema,
  renderResultSchema,
} from "../lib/renderer-protocol";

const ORG = "org_protocol_test";
const SET = {
  entry: "templates/t.tsx",
  files: { "templates/t.tsx": "export default function T() { return null; }" },
};
const compileInput = { organizationId: ORG, moduleSet: SET, timeoutMs: 5000 };
const renderInput = {
  mode: "render",
  ...compileInput,
  props: { name: "Jane" },
};

/** The renderer's refusal detail: paths and codes (renderer.ts). */
function detail(result: {
  success: boolean;
  error?: { issues: Array<{ path: PropertyKey[]; code: string }> };
}): string[] {
  return (result.error?.issues ?? []).map(
    (i) => `${i.path.join(".") || "(root)"} ${i.code}`
  );
}

describe("renderer input", () => {
  it("parses today's compile input, with no mode key, as compile", () => {
    expect(rendererInputSchema.parse(compileInput)).toEqual(compileInput);
  });

  it("an old renderer's strict schema refuses a render input at the root", () => {
    // rendererInputSchema is the schema a renderer from before 089b runs.
    expect(detail(rendererInputSchema.safeParse(renderInput))).toEqual([
      "(root) unrecognized_keys",
    ]);
  });

  it("parses a render input with props", () => {
    expect(rendererRenderInputSchema.parse(renderInput)).toEqual(renderInput);
  });

  it("parses a render input with nodeIds, and refuses one that isn't a boolean (plan 091a)", () => {
    const withIds = { ...renderInput, nodeIds: true };
    expect(rendererRenderInputSchema.parse(withIds)).toEqual(withIds);
    expect(
      detail(
        rendererRenderInputSchema.safeParse({ ...renderInput, nodeIds: 1 })
      )
    ).toEqual(["nodeIds invalid_type"]);
  });

  it("a renderer from before node ids refuses nodeIds at the root, and still takes a plain render", () => {
    // The 089b render schema: today's without nodeIds, still strict.
    const before = rendererRenderInputSchema.omit({ nodeIds: true });
    expect(detail(before.safeParse({ ...renderInput, nodeIds: true }))).toEqual(
      ["(root) unrecognized_keys"]
    );
    expect(before.safeParse(renderInput).success).toBe(true);
  });

  it("refuses a render input without props, or with props over the test-data cap", () => {
    const { props: _props, ...noProps } = renderInput;
    expect(rendererRenderInputSchema.safeParse(noProps).success).toBe(false);
    const big = { s: "x".repeat(RENDERER_MAX_TEST_DATA_BYTES) };
    expect(
      rendererRenderInputSchema.safeParse({ ...renderInput, props: big })
        .success
    ).toBe(false);
  });

  it("refuses mode: compile: compile has no mode key", () => {
    expect(
      rendererRenderInputSchema.safeParse({ ...renderInput, mode: "compile" })
        .success
    ).toBe(false);
    expect(
      rendererInputSchema.safeParse({ ...compileInput, mode: "compile" })
        .success
    ).toBe(false);
  });
});

describe("renderer render output", () => {
  const ok = { html: "<html></html>", text: "", issues: [] };

  it("accepts html, text and issues", () => {
    expect(renderResultSchema.parse(ok)).toEqual(ok);
  });

  it("rejects html or text over the output cap", () => {
    const long = "x".repeat(MAX_OUTPUT_CHARS + 1);
    expect(renderResultSchema.safeParse({ ...ok, html: long }).success).toBe(
      false
    );
    expect(renderResultSchema.safeParse({ ...ok, text: long }).success).toBe(
      false
    );
  });

  it("rejects more than 500 issues", () => {
    const issues = Array.from({ length: 501 }, () => ({
      at: "root",
      message: "m",
    }));
    expect(renderResultSchema.safeParse({ ...ok, issues }).success).toBe(false);
  });

  it("rejects any other key, the engine's variables included", () => {
    expect(
      renderResultSchema.safeParse({ ...ok, variables: ["name"] }).success
    ).toBe(false);
  });

  it("accepts a refusal, and nothing that is neither", () => {
    expect(rendererRenderOutputSchema.parse({ error: "no" })).toEqual({
      error: "no",
    });
    expect(
      rendererRenderOutputSchema.safeParse({ compiledHtml: "" }).success
    ).toBe(false);
  });
});
