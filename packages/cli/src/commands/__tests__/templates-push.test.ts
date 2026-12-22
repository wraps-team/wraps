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

import * as clack from "@clack/prompts";
import { render } from "@react-email/render";
import React from "react";
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import {
  createFakeApi,
  createProject,
  type FakeApi,
  type Project,
  sha,
} from "../../__tests__/helpers/fake-templates-api.js";
import { trackCommand } from "../../telemetry/events.js";
import {
  type ApiTarget,
  resolveApiTarget,
} from "../../utils/shared/api-target.js";
import { validateAWSCredentialsWithDetails } from "../../utils/shared/aws.js";
import { setJsonMode } from "../../utils/shared/json-output.js";
import {
  BATCH_CHUNK_SIZE,
  type CompiledTemplate,
  pushToAPI,
  templatesPush,
} from "../email/templates/push.js";

const { sesSend } = vi.hoisted(() => ({ sesSend: vi.fn() }));

vi.mock("@clack/prompts", () => ({
  intro: vi.fn(),
  cancel: vi.fn(),
  select: vi.fn(),
  isCancel: () => false,
  log: {
    info: vi.fn(),
    success: vi.fn(),
    error: vi.fn(),
    warn: vi.fn(),
    step: vi.fn(),
  },
  spinner: () => ({ start: () => {}, stop: () => {}, message: () => {} }),
}));
vi.mock("../../telemetry/events.js", () => ({ trackCommand: vi.fn() }));
vi.mock("../../utils/shared/api-target.js", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  resolveApiTarget: vi.fn(),
}));
vi.mock("../../utils/shared/aws.js", () => ({
  validateAWSCredentialsWithDetails: vi.fn(),
}));
vi.mock("../../utils/shared/region-resolver.js", () => ({
  resolveRegionForCommand: vi.fn(async () => "us-east-1"),
}));
vi.mock("@aws-sdk/client-sesv2", () => {
  class Command {
    constructor(readonly input: { TemplateName: string }) {}
  }
  return {
    SESv2Client: class {
      send = sesSend;
      destroy() {}
    },
    CreateEmailTemplateCommand: class extends Command {},
    UpdateEmailTemplateCommand: class extends Command {},
  };
});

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

// ── Shared library files ──

const FOOTER = "components/footer.tsx";

const footer = (text: string) =>
  `export function Footer() {\n  return <p>${text}</p>;\n}\n`;

const importer = (text: string) =>
  [
    'import { Footer } from "../components/footer";',
    'export const subject = "Hello";',
    `export default function Template() {\n  return <div>${text}<Footer /></div>;\n}`,
    "",
  ].join("\n");

const standalone = (text: string) =>
  `export const subject = "Plain";\nexport default function Plain() {\n  return <p>${text}</p>;\n}\n`;

type Library = {
  uploaded: string[];
  unchanged: string[];
  conflicts: Array<{
    path: string;
    code: string;
    message: string;
    templates: string[];
  }>;
  skipped: Array<{ path: string; reason: string }>;
  behind: Array<{ path: string; templates: string[] }>;
};

describe("templatesPush with shared library files", () => {
  let api: FakeApi;
  let project: Project;
  let previousCwd: string;
  let stdout: string[];
  // Removed together at the end: esbuild's service process keeps the cwd it
  // started in, and every build fails once that directory is gone.
  const projects: Project[] = [];

  afterAll(() => Promise.all(projects.map((p) => p.remove())));

  beforeEach(async () => {
    vi.clearAllMocks();
    setJsonMode(false);
    process.exitCode = undefined;
    stdout = [];
    vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
      stdout.push(args.map(String).join(" "));
    });
    api = createFakeApi();
    vi.stubGlobal("fetch", vi.fn(api.fetch));
    vi.mocked(resolveApiTarget).mockResolvedValue(apiTarget);
    vi.mocked(validateAWSCredentialsWithDetails).mockResolvedValue({
      identity: { accountId: "123456789012" },
    } as never);
    sesSend.mockResolvedValue({});

    project = await createProject();
    projects.push(project);
    previousCwd = process.cwd();
    process.chdir(project.root);
    await project.write(FOOTER, footer("v1"));
    await project.write("templates/welcome.tsx", importer("Welcome"));
    await project.write("templates/receipt.tsx", importer("Receipt"));
  });

  afterEach(async () => {
    process.chdir(previousCwd);
    setJsonMode(false);
    process.exitCode = undefined;
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  /** Everything a person would have read. */
  function printed(): string {
    const logged = Object.values(clack.log).flatMap((fn) =>
      vi.mocked(fn as (m: string) => void).mock.calls.map(([m]) => String(m))
    );
    return [...logged, ...stdout].join("\n");
  }

  async function pushJson(options: Parameters<typeof templatesPush>[0] = {}) {
    setJsonMode(true);
    stdout.length = 0;
    await templatesPush(options);
    setJsonMode(false);
    expect(stdout).toHaveLength(1);
    return JSON.parse(stdout[0] as string) as {
      success: boolean;
      data: Record<string, any> & { library: Library };
      error?: { code: string; message: string };
    };
  }

  /** A first push, then forget what it did, so a test sees only the next one. */
  async function pushed() {
    await templatesPush({});
    expect(process.exitCode).toBeUndefined();
    api.requests.length = 0;
    sesSend.mockClear();
    vi.clearAllMocks();
    stdout.length = 0;
  }

  const puts = () =>
    api.requests.filter((r) => r.method === "PUT").map((r) => r.body);
  const posted = (): string[] =>
    api.requests
      .filter((r) => r.method === "POST")
      .flatMap((r) => r.body.templates ?? [r.body])
      .map((t: { slug: string }) => t.slug)
      .sort();
  const sentToSes = (): string[] =>
    sesSend.mock.calls.map(([c]) => c.input.TemplateName).sort();

  it("uploads the components templates import and records them", async () => {
    await templatesPush({});

    expect(puts()).toEqual([
      {
        path: FOOTER,
        source: footer("v1"),
        ifMatch: "empty",
        client: "cli",
      },
    ]);
    expect(posted()).toEqual(["receipt", "welcome"]);
    expect((await project.lockfile()).library).toEqual({
      [FOOTER]: { remoteHash: sha(footer("v1")), localHash: sha(footer("v1")) },
    });
    expect(process.exitCode).toBeUndefined();
  });

  it("uploads a changed component alone and says which templates are behind", async () => {
    await pushed();
    await project.write(FOOTER, footer("v2"));

    await templatesPush({});

    expect(puts()).toMatchObject([
      { path: FOOTER, ifMatch: sha(footer("v1")) },
    ]);
    expect(posted()).toEqual([]);
    expect(sentToSes()).toEqual([]);
    expect(api.library.get(FOOTER)?.source).toBe(footer("v2"));
    expect(printed()).toContain("SES still holds what their last push built");
    expect(printed()).toContain(`${FOOTER}: receipt, welcome`);
    expect(process.exitCode).toBeUndefined();
  });

  it("lists the templates that are behind in --json", async () => {
    await pushed();
    await project.write(FOOTER, footer("v2"));

    const result = await pushJson();

    expect(result.success).toBe(true);
    expect(result.data.library).toEqual({
      uploaded: [FOOTER],
      unchanged: [],
      conflicts: [],
      skipped: [],
      behind: [{ path: FOOTER, templates: ["receipt", "welcome"] }],
    });
  });

  it("with --template, lists the other importers as behind and leaves components it doesn't reach", async () => {
    await project.write(
      "components/header.tsx",
      "export const Header = () => <h1>h</h1>;\n"
    );
    await project.write(
      "templates/news.tsx",
      'import { Header } from "../components/header";\nexport default function News() {\n  return <Header />;\n}\n'
    );
    await pushed();
    await project.write(FOOTER, footer("v2"));
    await project.write(
      "components/header.tsx",
      "export const Header = () => <h2>h</h2>;\n"
    );
    await project.write("templates/welcome.tsx", importer("Welcome again"));

    const result = await pushJson({ template: "welcome" });

    expect(puts().map((p) => p.path)).toEqual([FOOTER]);
    expect(posted()).toEqual(["welcome"]);
    expect(result.data.library.behind).toEqual([
      { path: FOOTER, templates: ["receipt"] },
    ]);
  });

  it("uploads the library on the first push of a project whose templates were all pushed before", async () => {
    await pushed();
    api.library.clear();
    await project.setLockfile({
      ...(await project.lockfile()),
      library: {},
    });

    await templatesPush({});

    expect(puts()).toMatchObject([{ path: FOOTER, ifMatch: "empty" }]);
    expect(posted()).toEqual([]);
    expect((await project.lockfile()).library[FOOTER]).toBeDefined();
  });

  it("sends no PUT for a file the server already holds, and records it", async () => {
    api.library.set(FOOTER, {
      source: footer("v1"),
      lastEditedFrom: "dashboard",
    });

    const result = await pushJson();

    expect(puts()).toEqual([]);
    expect(result.data.library.unchanged).toEqual([FOOTER]);
    expect((await project.lockfile()).library[FOOTER].remoteHash).toBe(
      sha(footer("v1"))
    );
  });

  it("replaces a file another CLI push wrote when this project has no record of it", async () => {
    api.library.set(FOOTER, {
      source: footer("theirs"),
      lastEditedFrom: "cli",
    });

    await templatesPush({});

    expect(puts()).toMatchObject([{ ifMatch: sha(footer("theirs")) }]);
    expect(api.library.get(FOOTER)?.source).toBe(footer("v1"));
    expect(process.exitCode).toBeUndefined();
  });

  for (const origin of ["dashboard", "api"] as const) {
    it(`leaves a file edited from the ${origin} that this project has no record of, and its importers`, async () => {
      await project.write("templates/plain.tsx", standalone("Plain"));
      api.library.set(FOOTER, {
        source: footer("theirs"),
        lastEditedFrom: origin,
      });

      await templatesPush({});

      expect(puts()).toEqual([]);
      expect(api.library.get(FOOTER)?.source).toBe(footer("theirs"));
      expect(posted()).toEqual(["plain"]);
      expect(sentToSes()).toEqual(["plain"]);
      expect(printed()).toContain("held back");
      expect(printed()).toContain(`${FOOTER}: receipt, welcome`);
      const lockfile = await project.lockfile();
      expect(lockfile.library).toEqual({});
      expect(Object.keys(lockfile.templates)).toEqual(["plain"]);
      expect(process.exitCode).toBe(1);
    });
  }

  it("does not overwrite a component changed on the server since the last push", async () => {
    await pushed();
    api.library.set(FOOTER, {
      source: footer("theirs"),
      lastEditedFrom: "cli",
    });
    await project.write(FOOTER, footer("mine"));
    await project.write("templates/welcome.tsx", importer("Welcome again"));

    const result = await pushJson();

    expect(puts()).toMatchObject([{ ifMatch: sha(footer("v1")) }]);
    expect(api.library.get(FOOTER)?.source).toBe(footer("theirs"));
    expect(posted()).toEqual([]);
    expect(sentToSes()).toEqual([]);
    expect(result.success).toBe(false);
    expect(result.error?.code).toBe("CONFLICT");
    expect(result.data.library.conflicts).toMatchObject([
      { path: FOOTER, code: "LIBRARY_CONFLICT", templates: ["welcome"] },
    ]);
    expect(result.data.library.conflicts[0]?.message).toContain(
      "changed since your last push or pull"
    );
    expect((await project.lockfile()).library[FOOTER].remoteHash).toBe(
      sha(footer("v1"))
    );
    expect(process.exitCode).toBe(1);
  });

  it("creates a file again when the server no longer has the one the lockfile records", async () => {
    await pushed();
    api.library.clear();
    await project.write(FOOTER, footer("v2"));

    await templatesPush({});

    expect(puts()).toMatchObject([{ ifMatch: "empty" }]);
    expect(api.library.get(FOOTER)?.source).toBe(footer("v2"));
  });

  it("overwrites with --force, sending no ifMatch for files or templates", async () => {
    await pushed();
    api.library.set(FOOTER, {
      source: footer("theirs"),
      lastEditedFrom: "dashboard",
    });
    await project.setLockfile({ ...(await project.lockfile()), library: {} });

    await templatesPush({ force: true });

    expect(puts()).toEqual([
      { path: FOOTER, source: footer("v1"), client: "cli" },
    ]);
    expect(api.library.get(FOOTER)?.source).toBe(footer("v1"));
    const bodies = api.requests
      .filter((r) => r.method === "POST")
      .flatMap((r) => r.body.templates);
    expect(bodies.map((b) => "ifMatch" in b)).toEqual([false, false]);
  });

  it("skips the library on an API without it and pushes the templates as before", async () => {
    api.state.hasLibrary = false;

    await templatesPush({ verbose: true });

    expect(puts()).toEqual([]);
    expect(posted()).toEqual(["receipt", "welcome"]);
    expect(sentToSes()).toEqual(["receipt", "welcome"]);
    expect(printed()).toContain("no template library");
    expect(process.exitCode).toBeUndefined();
  });

  it("says nothing about a skipped library without --verbose", async () => {
    api.state.hasLibrary = false;

    await templatesPush({});

    expect(printed()).not.toContain("no template library");
  });

  it("needs no AWS credentials to report an unchanged project on an API without the library", async () => {
    api.state.hasLibrary = false;
    await pushed();
    vi.mocked(validateAWSCredentialsWithDetails).mockRejectedValue(
      new Error("no credentials")
    );

    await templatesPush({});

    expect(printed()).toContain("2 templates unchanged");
    expect(validateAWSCredentialsWithDetails).not.toHaveBeenCalled();
    expect(process.exitCode).toBeUndefined();
  });

  it("needs no AWS credentials when nothing, the library included, changed", async () => {
    await pushed();
    vi.mocked(validateAWSCredentialsWithDetails).mockRejectedValue(
      new Error("no credentials")
    );

    await templatesPush({});

    expect(printed()).toContain("2 templates unchanged");
    expect(puts()).toEqual([]);
    expect(validateAWSCredentialsWithDetails).not.toHaveBeenCalled();
    expect(process.exitCode).toBeUndefined();
  });

  it("uploads nothing without AWS credentials", async () => {
    vi.mocked(validateAWSCredentialsWithDetails).mockRejectedValue(
      new Error("no credentials")
    );

    await templatesPush({});

    expect(puts()).toEqual([]);
    expect(posted()).toEqual([]);
    expect(process.exitCode).toBe(1);
  });

  it("waits out a 429 and uploads", async () => {
    api.on(
      "PUT",
      /library\/file/,
      () => new Response("{}", { status: 429, headers: { "Retry-After": "0" } })
    );

    await templatesPush({});

    expect(puts()).toHaveLength(2);
    expect(api.library.get(FOOTER)?.source).toBe(footer("v1"));
    expect(process.exitCode).toBeUndefined();
  });

  it("gives up after three 429s and holds the importers back", async () => {
    api.on(
      "PUT",
      /library\/file/,
      () =>
        new Response("{}", { status: 429, headers: { "Retry-After": "0" } }),
      5
    );

    const result = await pushJson();

    expect(puts()).toHaveLength(3);
    expect(posted()).toEqual([]);
    expect(result.error?.code).toBe("PUSH_FAILED");
    expect(result.data.library.conflicts).toMatchObject([
      { code: "LIBRARY_RATE_LIMITED", templates: ["receipt", "welcome"] },
    ]);
  });

  for (const [status, code, says] of [
    [401, "LIBRARY_NOT_AUTHENTICATED", "rejected your sign-in (401)"],
    [403, "LIBRARY_FORBIDDEN", "not allowed to write templates (403)"],
    [404, "LIBRARY_NOT_FOUND", "no template library (404)"],
    [500, "LIBRARY_SERVER_ERROR", "the server failed (500)"],
  ] as const) {
    it(`reports a ${status} on upload and holds the importers back`, async () => {
      api.on(
        "PUT",
        /library\/file/,
        () => new Response('{"error":"x"}', { status })
      );

      const result = await pushJson();

      expect(result.data.library.conflicts).toMatchObject([
        { path: FOOTER, code, templates: ["receipt", "welcome"] },
      ]);
      expect(result.data.library.conflicts[0]?.message).toContain(says);
      expect(result.error?.code).toBe("PUSH_FAILED");
      expect(posted()).toEqual([]);
      expect(sentToSes()).toEqual([]);
      expect((await project.lockfile()).library).toEqual({});
      expect(process.exitCode).toBe(1);
    });
  }

  it("prints a failed upload with what to do next", async () => {
    api.on("PUT", /library\/file/, () => new Response("boom", { status: 500 }));

    await templatesPush({});

    expect(printed()).toContain(
      `Could not upload ${FOOTER}: the server failed (500). Push again`
    );
    expect(printed()).toContain("held back");
    expect(printed()).toContain(`${FOOTER}: receipt, welcome`);
  });

  it("tells how to force past a library conflict one template at a time", async () => {
    await pushed();
    api.library.set(FOOTER, {
      source: footer("theirs"),
      lastEditedFrom: "cli",
    });
    await project.write(FOOTER, footer("mine"));

    await templatesPush({});

    expect(printed()).toContain("wraps email templates push <slug> --force");
    expect(printed()).toContain(
      "also overwrites that template and the other files it imports"
    );
  });

  it("treats no answer to an upload as failed and records nothing", async () => {
    api.on("PUT", /library\/file/, () => {
      throw new DOMException("The operation timed out.", "TimeoutError");
    });

    const result = await pushJson();

    expect(result.data.library.conflicts).toMatchObject([
      { code: "LIBRARY_NO_RESPONSE" },
    ]);
    expect((await project.lockfile()).library).toEqual({});
  });

  it("after a lost reply to a committed upload, records it without a second PUT", async () => {
    api.on("PUT", /library\/file/, (request) => {
      api.library.set(request.body.path, {
        source: request.body.source,
        lastEditedFrom: "cli",
      });
      return new Response("gateway timeout", { status: 504 });
    });
    await templatesPush({});
    expect((await project.lockfile()).library).toEqual({});
    api.requests.length = 0;
    process.exitCode = undefined;

    await templatesPush({});

    expect(puts()).toEqual([]);
    expect((await project.lockfile()).library[FOOTER].remoteHash).toBe(
      sha(footer("v1"))
    );
    expect(posted()).toEqual(["receipt", "welcome"]);
    expect(process.exitCode).toBeUndefined();
  });

  it("after an upload that never committed, the next push succeeds with the old ifMatch", async () => {
    await pushed();
    await project.write(FOOTER, footer("v2"));
    api.on(
      "PUT",
      /library\/file/,
      () => new Response("unavailable", { status: 503 })
    );
    await templatesPush({});
    expect((await project.lockfile()).library[FOOTER].remoteHash).toBe(
      sha(footer("v1"))
    );
    api.requests.length = 0;
    process.exitCode = undefined;

    await templatesPush({});

    expect(puts()).toMatchObject([{ ifMatch: sha(footer("v1")) }]);
    expect(api.library.get(FOOTER)?.source).toBe(footer("v2"));
    expect(process.exitCode).toBeUndefined();
  });

  it("counts a 409 that already holds this content as uploaded", async () => {
    api.on("PUT", /library\/file/, (request) =>
      Response.json(
        {
          error: "conflict",
          current: { sourceHash: sha(request.body.source), version: 2 },
        },
        { status: 409 }
      )
    );

    const result = await pushJson();

    expect(result.success).toBe(true);
    expect(result.data.library.unchanged).toEqual([FOOTER]);
    expect(posted()).toEqual(["receipt", "welcome"]);
  });

  it("holds the importers back when the server's library can't be read", async () => {
    api.on(
      "GET",
      /templates\/library$/,
      () => new Response("boom", { status: 500 })
    );
    await project.write("templates/plain.tsx", standalone("Plain"));

    await templatesPush({});

    expect(puts()).toEqual([]);
    expect(posted()).toEqual(["plain"]);
    expect(printed()).toContain("the server failed (500)");
    expect(process.exitCode).toBe(1);
  });

  it("skips the library when templatesDir isn't ./templates, saying why", async () => {
    await project.write(
      "wraps.config.ts",
      'export default { org: "acme", templatesDir: "./emails" };\n'
    );
    await project.write("emails/welcome.tsx", importer("Welcome"));

    await templatesPush({});

    expect(api.calls().filter((c) => c.includes("library"))).toEqual([]);
    expect(posted()).toEqual(["welcome"]);
    expect(printed()).toContain(
      'only uploaded when templatesDir is "./templates"'
    );
  });

  it("in a dry run lists the files that would upload and writes nothing", async () => {
    await pushed();
    await project.write(FOOTER, footer("v2"));
    const before = await project.read(".wraps/lockfile.json");

    const result = await pushJson({ dryRun: true });

    expect(result.data.library.uploaded).toEqual([FOOTER]);
    expect(result.data.library.behind).toEqual([
      { path: FOOTER, templates: ["receipt", "welcome"] },
    ]);
    expect(api.calls()).toEqual([
      "GET /v1/templates/pull",
      "GET /v1/templates/library",
    ]);
    expect(await project.read(".wraps/lockfile.json")).toBe(before);
  });

  it("in a dry run shows the conflicts a push would hit", async () => {
    await pushed();
    api.library.set(FOOTER, {
      source: footer("theirs"),
      lastEditedFrom: "dashboard",
    });
    await project.write(FOOTER, footer("mine"));
    await project.write("templates/welcome.tsx", importer("Welcome again"));

    const result = await pushJson({ dryRun: true });

    expect(result.data.library.uploaded).toEqual([]);
    expect(result.data.library.conflicts).toMatchObject([
      { path: FOOTER, templates: ["welcome"] },
    ]);
    expect(result.data.wouldPush).toEqual([]);
    expect(puts()).toEqual([]);
  });

  it("forgets another org's library hashes after an org switch", async () => {
    vi.mocked(resolveApiTarget).mockResolvedValue({
      ...apiTarget,
      tokenType: "session",
      organizations: [{ id: "org_2", slug: "acme", name: "Acme" }],
    } as ApiTarget);
    await project.setLockfile({
      org: "other",
      library: {
        [FOOTER]: {
          remoteHash: sha(footer("v0")),
          localHash: sha(footer("v0")),
        },
      },
    });
    api.library.set(FOOTER, {
      source: footer("v0"),
      lastEditedFrom: "dashboard",
    });

    await templatesPush({});

    // With the other org's hash this would have replaced a dashboard edit.
    expect(puts()).toEqual([]);
    expect(api.library.get(FOOTER)?.source).toBe(footer("v0"));
    expect(api.requests.every((r) => r.org === "org_2")).toBe(true);
    expect((await project.lockfile()).library).toEqual({});
  });

  it("saves the uploads to the lockfile before the templates are sent", async () => {
    let atPush: Record<string, unknown> | undefined;
    api.on("POST", /push/, async () => {
      atPush = (await project.lockfile()).library;
      return null;
    });

    await templatesPush({});

    expect(atPush).toEqual({
      [FOOTER]: { remoteHash: sha(footer("v1")), localHash: sha(footer("v1")) },
    });
  });

  it("uploads what a template imports by value syntax, not by `import type`", async () => {
    await project.write("lib/brand.ts", "export type Brand = { a: string };\n");
    await project.write("lib/only.ts", "export type Only = string;\n");
    await project.write("lib/theme.json", '{ "a": 1 }\n');
    await project.write(
      "templates/welcome.tsx",
      [
        'import { Brand } from "../lib/brand";',
        'import type { Only } from "../lib/only";',
        'import theme from "../lib/theme.json";',
        'import { Footer } from "../components/footer";',
        "export default function Welcome(props: Brand & { o?: Only }) {",
        "  return <div>{theme.a}<Footer /></div>;",
        "}",
        "",
      ].join("\n")
    );

    await templatesPush({ verbose: true });

    expect(
      puts()
        .map((p) => p.path)
        .sort()
    ).toEqual([FOOTER, "lib/brand.ts"]);
    expect(printed()).toContain("lib/theme.json");
  });

  it("still uploads the other templates' components when one template is broken", async () => {
    await project.write(
      "templates/broken.tsx",
      'import { Nope } from "../components/missing";\nexport default Nope;\n'
    );

    await templatesPush({});

    expect(puts().map((p) => p.path)).toEqual([FOOTER]);
    expect(posted()).toEqual(["receipt", "welcome"]);
    expect(process.exitCode).toBe(1);
  });

  it("puts paths and counts in telemetry and --verbose, never source", async () => {
    await project.write(FOOTER, footer("SECRET-BODY"));

    await templatesPush({ verbose: true });

    expect(printed()).not.toContain("SECRET-BODY");
    expect(JSON.stringify(vi.mocked(trackCommand).mock.calls)).not.toContain(
      "SECRET-BODY"
    );
  });

  describe("template ifMatch", () => {
    const bodies = () =>
      api.requests
        .filter((r) => r.method === "POST")
        .flatMap((r) => r.body.templates ?? [r.body]);

    it("is sent only for a template with a recorded server hash", async () => {
      await templatesPush({});
      expect(bodies().map((b) => "ifMatch" in b)).toEqual([false, false]);
      api.requests.length = 0;
      await project.write("templates/welcome.tsx", importer("Welcome again"));

      await templatesPush({});

      expect(bodies()).toMatchObject([
        { slug: "welcome", ifMatch: sha(importer("Welcome")) },
      ]);
    });

    it("leaves out a lockfile value that isn't a hash", async () => {
      await pushed();
      const lockfile = await project.lockfile();
      lockfile.templates.welcome.remoteHash = "edited by hand";
      await project.setLockfile(lockfile);

      await templatesPush({});

      expect(bodies()).toHaveLength(1);
      expect("ifMatch" in bodies()[0]).toBe(false);
    });

    for (const count of [1, 2]) {
      it(`reports a template changed elsewhere as changed, not as a dashboard edit (${count === 1 ? "one" : "batch"})`, async () => {
        await pushed();
        api.templates.set("welcome", {
          id: "tpl-welcome",
          source: standalone("theirs"),
          lastEditedFrom: "cli",
        });
        await project.write("templates/welcome.tsx", importer("mine"));
        if (count === 2) {
          await project.write("templates/receipt.tsx", importer("mine too"));
        }

        await templatesPush({});

        expect(printed()).toContain("was changed since your last push or pull");
        expect(printed()).toContain(
          "wraps email templates pull --out-dir <dir>"
        );
        expect(printed()).toContain(
          "wraps email templates push welcome --force"
        );
        expect(printed()).not.toContain("Use --force to overwrite");
        expect(printed()).not.toContain("edited on the dashboard");
        expect(sentToSes()).toEqual(count === 2 ? ["receipt"] : []);
        expect(api.templates.get("welcome")?.source).toBe(standalone("theirs"));
        expect(process.exitCode).toBe(1);
      });

      it(`treats a conflict on content the server already has as pushed (${count === 1 ? "one" : "batch"})`, async () => {
        await pushed();
        await project.write("templates/welcome.tsx", importer("v2"));
        if (count === 2) {
          await project.write("templates/receipt.tsx", importer("r2"));
        }
        // The server committed these, and the reply never arrived.
        for (const slug of count === 2 ? ["welcome", "receipt"] : ["welcome"]) {
          api.templates.set(slug, {
            id: `tpl-${slug}`,
            source: await project.read(`templates/${slug}.tsx`),
            lastEditedFrom: "cli",
          });
        }

        await templatesPush({});

        expect(printed()).not.toContain("since your last push");
        expect(sentToSes()).toEqual(
          count === 2 ? ["receipt", "welcome"] : ["welcome"]
        );
        const entry = (await project.lockfile()).templates.welcome;
        expect(entry.remoteHash).toBe(sha(importer("v2")));
        expect(entry.localHash).toBe(sha(importer("v2")));
        expect(entry.id).toBe("tpl-welcome");
        expect(process.exitCode).toBeUndefined();
      });
    }

    it("keeps the conflict when an identical source was edited on the dashboard and no hash was sent", async () => {
      await project.write("templates/welcome.tsx", importer("Welcome"));
      api.templates.set("welcome", {
        id: "tpl-welcome",
        source: importer("Welcome"),
        lastEditedFrom: "dashboard",
      });

      await templatesPush({});

      expect(sentToSes()).toEqual(["receipt"]);
      expect(printed()).toContain("edited on the dashboard");
      expect(process.exitCode).toBe(1);
    });

    for (const count of [1, 2]) {
      const label = count === 1 ? "one" : "batch";
      const edit = async () => {
        await project.write("templates/welcome.tsx", importer("mine"));
        if (count === 2) {
          await project.write("templates/receipt.tsx", importer("mine too"));
        }
      };

      it(`doesn't overwrite a subject edited on the dashboard since the last push (${label})`, async () => {
        await pushed();
        api.retitle("welcome", "Retitled");
        await edit();
        const before = (await project.lockfile()).templates.welcome;

        await templatesPush({});

        expect(api.templates.get("welcome")).toMatchObject({
          subject: "Retitled",
          source: importer("Welcome"),
        });
        expect(printed()).toContain("welcome was edited on the dashboard");
        expect(printed()).toContain(
          "Pull first, or overwrite it with wraps email templates push welcome --force"
        );
        expect(printed()).toContain(
          "subject, preview text, email type or variable"
        );
        expect(printed()).toContain("or the next push replaces it");
        expect(printed()).not.toContain("Use --force to overwrite");
        expect(printed()).not.toContain("was changed since");
        expect(sentToSes()).toEqual(count === 2 ? ["receipt"] : []);
        expect((await project.lockfile()).templates.welcome).toEqual(before);
        expect(process.exitCode).toBe(1);
      });

      it(`keeps the conflict when the server has this source but the dashboard wrote it last (${label})`, async () => {
        await pushed();
        await edit();
        api.templates.set("welcome", {
          id: "tpl-welcome",
          source: importer("mine"),
          lastEditedFrom: "dashboard",
          updatedAt: "2026-12-02T00:00:00.000Z",
        });

        await templatesPush({});

        expect(printed()).toContain("welcome was edited on the dashboard");
        expect(sentToSes()).toEqual(count === 2 ? ["receipt"] : []);
        expect(process.exitCode).toBe(1);
      });
    }

    it("push after push succeeds, each sending the time the last reply gave", async () => {
      await pushed();
      for (const version of ["v2", "v3"]) {
        const seen = api.templates.get("welcome")?.updatedAt;
        api.requests.length = 0;
        await project.write("templates/welcome.tsx", importer(version));

        await templatesPush({});

        expect(bodies()).toMatchObject([{ ifUpdatedAt: seen }]);
        expect(api.templates.get("welcome")?.source).toBe(importer(version));
      }
      expect(process.exitCode).toBeUndefined();
    });

    it("sends neither for a lockfile entry without a server time, so a dashboard edit still refuses", async () => {
      await pushed();
      const lockfile = await project.lockfile();
      delete lockfile.templates.welcome.updatedAt;
      await project.setLockfile(lockfile);
      api.retitle("welcome", "Retitled");
      await project.write("templates/welcome.tsx", importer("mine"));

      await templatesPush({});

      expect(bodies()).toHaveLength(1);
      expect("ifMatch" in bodies()[0]).toBe(false);
      expect("ifUpdatedAt" in bodies()[0]).toBe(false);
      expect(api.templates.get("welcome")?.subject).toBe("Retitled");
      expect(printed()).toContain("welcome was edited on the dashboard");
    });

    it("--force overwrites a dashboard edit, sending neither", async () => {
      await pushed();
      api.retitle("welcome", "Retitled");
      await project.write("templates/welcome.tsx", importer("mine"));

      await templatesPush({ force: true });

      expect(bodies().some((b) => "ifMatch" in b || "ifUpdatedAt" in b)).toBe(
        false
      );
      expect(api.templates.get("welcome")?.subject).not.toBe("Retitled");
      expect(process.exitCode).toBeUndefined();
    });

    it("still refuses a dashboard edit after a push it recorded from a 409", async () => {
      await pushed();
      await project.write("templates/welcome.tsx", importer("v2"));
      api.templates.set("welcome", {
        id: "tpl-welcome",
        source: importer("v2"),
        lastEditedFrom: "cli",
        updatedAt: "2026-12-02T00:00:00.000Z",
      });
      await templatesPush({});
      api.retitle("welcome", "Retitled");
      await project.write("templates/welcome.tsx", importer("v3"));

      await templatesPush({});

      expect(api.templates.get("welcome")?.subject).toBe("Retitled");
      expect(process.exitCode).toBe(1);
    });

    it("says in --json why each template was refused", async () => {
      await pushed();
      api.retitle("welcome", "Retitled");
      api.templates.set("receipt", {
        id: "tpl-receipt",
        source: standalone("theirs"),
        lastEditedFrom: "cli",
      });
      await project.write("templates/welcome.tsx", importer("mine"));
      await project.write("templates/receipt.tsx", importer("mine too"));

      const result = await pushJson();

      expect(result.data.conflicts).toEqual([
        {
          slug: "receipt",
          lastEditedFrom: "cli",
          reason: "changed by another push",
        },
        {
          slug: "welcome",
          lastEditedFrom: "dashboard",
          reason: "edited on the dashboard",
        },
      ]);
      expect(result.error?.message).toContain(
        "receipt (changed by another push), welcome (edited on the dashboard)"
      );
      expect(result.error?.suggestion).toContain("email type");
      expect(result.error?.suggestion).toContain(
        "wraps email templates push <slug> --force"
      );
    });

    describe("against an API that ignores ifUpdatedAt", () => {
      beforeEach(() => {
        api.state.noIfUpdatedAt = true;
      });

      for (const count of [1, 2]) {
        it(`doesn't overwrite a dashboard subject edit after a push recorded its time (${count === 1 ? "one" : "batch"})`, async () => {
          await pushed();
          // A single push is the reply that carries updatedAt there.
          await project.write("templates/welcome.tsx", importer("v2"));
          await templatesPush({});
          api.retitle("welcome", "Retitled");
          await project.write("templates/welcome.tsx", importer("v3"));
          if (count === 2) {
            await project.write("templates/receipt.tsx", importer("r3"));
          }
          process.exitCode = undefined;

          await templatesPush({});

          expect(api.templates.get("welcome")).toMatchObject({
            subject: "Retitled",
            source: importer("v2"),
          });
          expect(process.exitCode).toBe(1);
        });
      }

      it("names the reason for a refused batch that doesn't say where the edit was made", async () => {
        await pushed();
        api.retitle("welcome", "Retitled");
        await project.write("templates/welcome.tsx", importer("mine"));
        await project.write("templates/receipt.tsx", importer("mine too"));

        const result = await pushJson();

        expect(result.error?.code).toBe("CONFLICT");
        expect(result.data.conflicts).toEqual([
          {
            slug: "welcome",
            lastEditedFrom: "dashboard",
            reason: "edited on the dashboard",
          },
        ]);
        expect(api.templates.get("welcome")?.subject).toBe("Retitled");
      });
    });

    for (const noIfUpdatedAt of [false, true]) {
      for (const count of [1, 2]) {
        it(`is refused when another machine force-pushes between the read and the write of an unseen dashboard edit (${count === 1 ? "one" : "batch"}${noIfUpdatedAt ? ", no ifUpdatedAt" : ""})`, async () => {
          api.state.noIfUpdatedAt = noIfUpdatedAt;
          await pushed();
          await project.write("templates/welcome.tsx", importer("v2"));
          await templatesPush({});
          api.retitle("welcome", "Retitled");
          await project.write("templates/welcome.tsx", importer("mine"));
          if (count === 2) {
            await project.write("templates/receipt.tsx", importer("r2"));
          }
          api.on("POST", /templates\/push/, () => {
            api.templates.set("welcome", {
              id: "tpl-welcome",
              source: standalone("theirs"),
              lastEditedFrom: "cli",
            });
            return null;
          });
          vi.clearAllMocks();
          sesSend.mockClear();
          process.exitCode = undefined;

          await templatesPush({});

          expect(api.templates.get("welcome")?.source).toBe(
            standalone("theirs")
          );
          expect(sentToSes()).not.toContain("welcome");
          expect(printed()).toContain(
            "was changed since your last push or pull"
          );
          expect(printed()).toContain(
            "wraps email templates pull --out-dir <dir>"
          );
          expect(process.exitCode).toBe(1);
        });
      }
    }

    it("doesn't suggest a bare --force in a run that has a conflict", async () => {
      await pushed();
      await project.write("templates/welcome.tsx", importer("v2"));
      await templatesPush({});
      expect(printed()).toContain("unchanged (use --force to re-push)");
      api.retitle("receipt", "Retitled");
      api.retitle("welcome", "Retitled");
      await project.write("templates/welcome.tsx", importer("mine"));
      await project.write("templates/plain.tsx", standalone("Plain"));
      vi.clearAllMocks();
      stdout.length = 0;

      await templatesPush({});

      expect(printed()).toContain("wraps email templates push welcome --force");
      expect(printed()).toContain("unchanged");
      expect(printed()).not.toContain("use --force to re-push");
    });

    it("keeps today's wording against an API that doesn't compare hashes", async () => {
      api.state.old = true;
      api.state.hasLibrary = false;
      await pushed();
      api.templates.set("welcome", {
        id: "tpl-welcome",
        source: standalone("theirs"),
        lastEditedFrom: "dashboard",
      });
      await project.write("templates/welcome.tsx", importer("mine"));

      await templatesPush({});

      expect(printed()).toContain("edited on the dashboard");
      expect(sentToSes()).toEqual([]);
      expect(process.exitCode).toBe(1);
    });
  });
});
