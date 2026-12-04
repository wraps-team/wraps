/**
 * Template Variable Extraction Tests
 *
 * Reproduces a bug where the variable extraction pipeline (Proxy props →
 * react-email render → regex scan) fails to detect props that are only used
 * in conditional logic or type checks rather than rendered directly as text
 * or attribute values.
 *
 * Bug: A template with 5 declared props (name, courseTitle, downloadUrl,
 * language, bundleUrl) only extracts 3 variables. The `language` prop is
 * used only in comparisons (e.g. `language === "es"`) and `bundleUrl` is
 * guarded by a URL validation check — neither produces a `{{propName}}`
 * placeholder in the rendered HTML.
 */

import { render } from "@react-email/render";
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ApiTarget } from "../../utils/shared/api-target.js";
import {
  BATCH_CHUNK_SIZE,
  type CompiledTemplate,
  pushToAPI,
} from "../email/templates/push.js";

// ── Extraction pipeline (mirrors push.ts internals) ──

const INTERNAL_PROPS = new Set([
  "$$typeof",
  "_owner",
  "_store",
  "_self",
  "_source",
  "key",
  "ref",
  "children",
  "type",
  "props",
  "__esModule",
  "default",
  "toString",
  "valueOf",
  "toJSON",
  "then",
  "constructor",
  "prototype",
  "__proto__",
  "hasOwnProperty",
  "isPrototypeOf",
  "propertyIsEnumerable",
  "toLocaleString",
  "nodeType",
  "tagName",
]);

function createProxyProps(): {
  props: Record<string, string>;
  accessedProps: Set<string>;
} {
  const accessedProps = new Set<string>();
  const props = new Proxy({} as Record<string, string>, {
    get: (_target, prop) => {
      if (typeof prop === "symbol") return;
      const name = String(prop);
      accessedProps.add(name);
      return `{{${name}}}`;
    },
  });
  return { props, accessedProps };
}

function extractVariables(
  html: string
): Array<{ name: string; fallback?: string }> {
  const vars: Array<{ name: string; fallback?: string }> = [];
  const seen = new Set<string>();
  const regex = /\{\{([a-zA-Z0-9_.]+)(?:\|([^}]*))?\}\}/g;
  let match = regex.exec(html);

  while (match !== null) {
    const name = match[1];
    if (!seen.has(name)) {
      seen.add(name);
      vars.push({ name, fallback: match[2]?.trim() });
    }
    match = regex.exec(html);
  }

  return vars;
}

function mergeVariables(
  htmlVars: Array<{ name: string; fallback?: string }>,
  accessedProps: Set<string>
): Array<{ name: string; fallback?: string }> {
  const seen = new Set(htmlVars.map((v) => v.name));
  const merged = [...htmlVars];

  for (const prop of accessedProps) {
    if (
      !(seen.has(prop) || INTERNAL_PROPS.has(prop)) &&
      /^[a-zA-Z]/.test(prop)
    ) {
      seen.add(prop);
      merged.push({ name: prop });
    }
  }

  return merged;
}

async function extractTemplateVariables(
  Component: (props: Record<string, string>) => React.ReactElement
): Promise<string[]> {
  const { props, accessedProps } = createProxyProps();
  const element = Component(props);
  const html = await render(element);
  const variables = mergeVariables(extractVariables(html), accessedProps);
  return variables.map((v) => v.name);
}

// ── Templates ──

/**
 * Simulates a course-download-confirmation template with 5 props.
 *
 * Props used directly in rendered output (text/attributes):
 *   - name:        rendered as text in greeting
 *   - courseTitle:  rendered as text in body
 *   - downloadUrl: rendered as href attribute
 *
 * Props used only in conditional logic (NOT rendered as {{placeholder}}):
 *   - language:    compared with === to pick locale strings
 *   - bundleUrl:   guarded by .startsWith("http") before rendering
 */
function CourseDownloadConfirmation(props: Record<string, string>) {
  const { name, courseTitle, downloadUrl, language, bundleUrl } = props;

  const isSpanish = language === "es";
  const greeting = isSpanish ? "Hola" : "Hello";
  const downloadText = isSpanish ? "Descargar" : "Download";
  const bundleText = isSpanish ? "Paquete completo" : "Full Bundle";

  const showBundle =
    typeof bundleUrl === "string" && bundleUrl.startsWith("http");

  return React.createElement(
    "html",
    null,
    React.createElement(
      "body",
      null,
      React.createElement("p", null, greeting, " ", name, "!"),
      React.createElement("p", null, "Your course: ", courseTitle),
      React.createElement("a", { href: downloadUrl }, downloadText),
      showBundle
        ? React.createElement("a", { href: bundleUrl }, bundleText)
        : null
    )
  );
}

// ── Tests ──

describe("template variable extraction", () => {
  it("extracts all declared props from a template with conditional logic", async () => {
    const variables = await extractTemplateVariables(
      CourseDownloadConfirmation
    );

    // All 5 props declared in the template interface should be extracted.
    // Currently only 3 are found: name, courseTitle, downloadUrl.
    // Missing: language (used only in === comparison), bundleUrl (guarded by .startsWith("http"))
    expect(variables.sort()).toEqual(
      ["bundleUrl", "courseTitle", "downloadUrl", "language", "name"].sort()
    );
  });

  it("extracts props used only in equality comparisons", async () => {
    // language is compared with === but never rendered as text
    function LocaleTemplate(props: Record<string, string>) {
      const greeting = props.language === "es" ? "Hola" : "Hello";
      return React.createElement(
        "html",
        null,
        React.createElement(
          "body",
          null,
          React.createElement("p", null, greeting, " ", props.name)
        )
      );
    }

    const variables = await extractTemplateVariables(LocaleTemplate);

    expect(variables).toContain("name");
    expect(variables).toContain("language");
  });

  it("extracts props guarded by URL validation", async () => {
    // bundleUrl is checked with .startsWith("http") before use
    function ConditionalLinkTemplate(props: Record<string, string>) {
      const showLink =
        typeof props.url === "string" && props.url.startsWith("http");
      return React.createElement(
        "html",
        null,
        React.createElement(
          "body",
          null,
          React.createElement("p", null, props.label),
          showLink
            ? React.createElement("a", { href: props.url }, "Click")
            : null
        )
      );
    }

    const variables = await extractTemplateVariables(ConditionalLinkTemplate);

    expect(variables).toContain("label");
    expect(variables).toContain("url");
  });
});

// ── pushToAPI chunking ──

const apiTarget: ApiTarget = {
  token: "tok",
  apiBase: "https://api.test",
  appUrl: "https://app.test",
  loginCommand: "wraps auth login",
  selfhosted: false,
};

function makeTemplates(n: number): CompiledTemplate[] {
  return Array.from({ length: n }, (_, i) => ({
    slug: `t-${i}`,
    source: "src",
    sourceHash: `h${i}`,
    subject: "s",
    emailType: "transactional" as const,
    compiledHtml: "<p/>",
    compiledText: "",
    variables: [],
    sesTemplateName: `wraps-t-${i}`,
    cliProjectPath: `t-${i}.tsx`,
  }));
}

function makeProgress() {
  return {
    start: vi.fn(),
    succeed: vi.fn(),
    fail: vi.fn(),
    info: vi.fn(),
    step: vi.fn(),
    stop: vi.fn(),
  };
}

type BatchBody = { templates: Array<{ slug: string }> };

function okBatch(body: BatchBody) {
  return new Response(
    JSON.stringify({
      results: body.templates.map((t) => ({
        slug: t.slug,
        id: `id-${t.slug}`,
        status: "created",
      })),
    }),
    { status: 200 }
  );
}

describe("pushToAPI chunking", () => {
  let requests: Array<{ url: string; slugs: string[] }>;
  let handler: (index: number, body: BatchBody) => Response;

  beforeEach(() => {
    requests = [];
    handler = (_i, body) => okBatch(body);
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string, init: { body: string }) => {
        const body = JSON.parse(init.body);
        requests.push({
          url,
          slugs: body.templates
            ? body.templates.map((t: { slug: string }) => t.slug)
            : [body.slug],
        });
        if (url.endsWith("/push")) {
          return Promise.resolve(
            new Response(JSON.stringify({ id: "id-1", slug: body.slug }), {
              status: 200,
            })
          );
        }
        return Promise.resolve(handler(requests.length - 1, body));
      })
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("sends 120 templates as 3 sequential batches of 50, 50, 20", async () => {
    const templates = makeTemplates(120);
    const results = await pushToAPI(
      templates,
      apiTarget,
      makeProgress() as never
    );

    expect(requests.map((r) => r.slugs.length)).toEqual([50, 50, 20]);
    expect(BATCH_CHUNK_SIZE).toBe(50);
    expect(
      requests.every((r) => r.url.endsWith("/v1/templates/push/batch"))
    ).toBe(true);
    expect(requests.flatMap((r) => r.slugs)).toEqual(
      templates.map((t) => t.slug)
    );
    expect(results.map((r) => r.slug)).toEqual(templates.map((t) => t.slug));
    expect(results.every((r) => r.success)).toBe(true);
  });

  it("fails only the chunk that returned 500 and prints the partial-sync line once", async () => {
    handler = (i, body) =>
      i === 1 ? new Response("boom", { status: 500 }) : okBatch(body);
    const templates = makeTemplates(120);
    const progress = makeProgress();
    const results = await pushToAPI(templates, apiTarget, progress as never);

    expect(requests).toHaveLength(3);
    expect(results.map((r) => r.slug)).toEqual(templates.map((t) => t.slug));
    expect(results.slice(0, 50).every((r) => r.success)).toBe(true);
    expect(results.slice(50, 100).every((r) => !r.success)).toBe(true);
    expect(results.slice(100).every((r) => r.success)).toBe(true);

    const partial = [
      ...progress.info.mock.calls,
      ...progress.fail.mock.calls,
    ].filter(([m]) =>
      String(m).includes(
        "Some templates synced before the failure; re-run the push to sync the rest."
      )
    );
    expect(partial).toHaveLength(1);
  });

  it("does not print the partial-sync line when only the first chunk fails", async () => {
    handler = (i, body) =>
      i === 0 ? new Response("boom", { status: 500 }) : okBatch(body);
    const templates = makeTemplates(120);
    const progress = makeProgress();
    const results = await pushToAPI(templates, apiTarget, progress as never);

    expect(requests).toHaveLength(3);
    expect(results.slice(0, 50).every((r) => !r.success)).toBe(true);
    expect(results.slice(50).every((r) => r.success)).toBe(true);
    const partial = [
      ...progress.info.mock.calls,
      ...progress.fail.mock.calls,
    ].filter(([m]) => String(m).includes("Some templates synced"));
    expect(partial).toHaveLength(0);
  });

  it("marks a template the server did not report on as failed", async () => {
    handler = (_i, body) =>
      okBatch({ templates: body.templates.filter((t) => t.slug !== "t-2") });
    const templates = makeTemplates(5);
    const results = await pushToAPI(
      templates,
      apiTarget,
      makeProgress() as never
    );

    expect(results.map((r) => r.slug)).toEqual(templates.map((t) => t.slug));
    expect(results.filter((r) => !r.success).map((r) => r.slug)).toEqual([
      "t-2",
    ]);
  });

  it("reports conflicts for one chunk only and counts its other results as synced", async () => {
    handler = (i, body) =>
      i === 0
        ? new Response(
            JSON.stringify({
              conflicts: [{ slug: "t-3", message: "edited" }],
              results: body.templates
                .filter((t) => t.slug !== "t-3")
                .map((t) => ({
                  slug: t.slug,
                  id: `id-${t.slug}`,
                  status: "updated",
                })),
            }),
            { status: 409 }
          )
        : okBatch(body);
    const templates = makeTemplates(60);
    const progress = makeProgress();
    const results = await pushToAPI(templates, apiTarget, progress as never);

    expect(results.map((r) => r.slug)).toEqual(templates.map((t) => t.slug));
    expect(results.filter((r) => r.conflict).map((r) => r.slug)).toEqual([
      "t-3",
    ]);
    expect(results.filter((r) => r.success)).toHaveLength(59);
    const failMsgs = progress.fail.mock.calls.map(([m]) => String(m));
    expect(failMsgs.filter((m) => m.includes("t-3"))).toHaveLength(1);
    expect(failMsgs.some((m) => m.includes("t-5"))).toBe(false);
  });

  it("uses POST /push for 1 template", async () => {
    await pushToAPI(makeTemplates(1), apiTarget, makeProgress() as never);
    expect(requests).toHaveLength(1);
    expect(requests[0].url.endsWith("/v1/templates/push")).toBe(true);
  });

  it("sends exactly one batch request for 50 templates", async () => {
    await pushToAPI(makeTemplates(50), apiTarget, makeProgress() as never);
    expect(requests).toHaveLength(1);
    expect(requests[0].url.endsWith("/v1/templates/push/batch")).toBe(true);
    expect(requests[0].slugs).toHaveLength(50);
  });
});
