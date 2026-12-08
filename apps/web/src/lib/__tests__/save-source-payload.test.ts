/**
 * Save-Source Payload Builder Tests
 *
 * Both `handleSave` (in code-template-code-view.tsx) and `handleAIApply`
 * (in code-template-editor.tsx) POST to /save-source. Before this helper,
 * they constructed the body inline and the AI path forgot to forward
 * `variables` and `testData`, silently wiping them on every AI apply.
 *
 * This helper centralizes the body shape so the bug can't recur.
 */

import { IF_MATCH_EMPTY } from "@wraps/template-store/if-match";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildSaveSourcePayload,
  ifMatchFor,
  postSaveSource,
} from "../save-source-payload";

const fixture = {
  compiledHtml: "<html><body>Hi {{firstName}}</body></html>",
  compiledText: "Hi {{firstName}}",
  variables: [{ name: "firstName" }],
  subject: "Hi {{firstName}}",
  emailType: "marketing",
  previewText: "Welcome",
  testData: { firstName: "Jane" } as Record<string, unknown>,
};

describe("ifMatchFor", () => {
  it("is the hash for a base with a source, and expect-empty for one without", () => {
    expect(ifMatchFor({ source: "x", hash: "h1" })).toBe("h1");
    expect(ifMatchFor({ source: "", hash: "h-empty-string" })).toBe(
      "h-empty-string"
    );
    expect(ifMatchFor({ source: null, hash: null })).toBe(IF_MATCH_EMPTY);
  });

  it("keeps last-write-wins only for a source with no stored hash", () => {
    expect(ifMatchFor({ source: "legacy", hash: null })).toBeNull();
  });
});

describe("buildSaveSourcePayload", () => {
  it("forwards source, compiledHtml, compiledText, variables, and testData", () => {
    const payload = buildSaveSourcePayload(
      "source.tsx contents",
      fixture,
      "h1"
    );
    expect(payload).toEqual({
      source: "source.tsx contents",
      compiledHtml: fixture.compiledHtml,
      compiledText: fixture.compiledText,
      variables: fixture.variables,
      testData: fixture.testData,
      ifMatch: "h1",
    });
  });

  it("sends a null ifMatch when the row has no sourceHash", () => {
    expect(buildSaveSourcePayload("src", fixture, null).ifMatch).toBeNull();
  });

  it("preserves a non-empty variables array", () => {
    const compiled = {
      ...fixture,
      variables: [{ name: "firstName" }, { name: "lastName" }],
    };
    const payload = buildSaveSourcePayload("src", compiled, null);
    expect(payload.variables).toHaveLength(2);
    expect(payload.variables).toEqual([
      { name: "firstName" },
      { name: "lastName" },
    ]);
  });

  it("preserves a non-empty testData object", () => {
    const compiled = {
      ...fixture,
      testData: { firstName: "Jane", company: "Acme" },
    };
    const payload = buildSaveSourcePayload("src", compiled, null);
    expect(payload.testData).toEqual({ firstName: "Jane", company: "Acme" });
  });

  it("handles empty variables and testData without dropping the keys", () => {
    const compiled = { ...fixture, variables: [], testData: {} };
    const payload = buildSaveSourcePayload("src", compiled, null);
    expect(payload.variables).toEqual([]);
    expect(payload.testData).toEqual({});
  });
});

describe("postSaveSource", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("resolves a 409 to a conflict and does not retry", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          error: "conflict",
          sourceHash: "newer",
          updatedAt: "2026-01-01T00:00:00.000Z",
          lastEditedFrom: "mcp",
        }),
        { status: 409 }
      )
    );
    vi.stubGlobal("fetch", fetchMock);
    const result = await postSaveSource(
      "acme",
      "t1",
      buildSaveSourcePayload("src", fixture, "older")
    );
    expect(result).toEqual({
      kind: "conflict",
      sourceHash: "newer",
      updatedAt: "2026-01-01T00:00:00.000Z",
      lastEditedFrom: "mcp",
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(JSON.parse(fetchMock.mock.calls[0][1].body).ifMatch).toBe("older");
  });

  it("throws the server message on other failures", async () => {
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValue(
          new Response(JSON.stringify({ error: "boom" }), { status: 500 })
        )
    );
    await expect(
      postSaveSource("acme", "t1", buildSaveSourcePayload("s", fixture, null))
    ).rejects.toThrow("boom");
  });
});
