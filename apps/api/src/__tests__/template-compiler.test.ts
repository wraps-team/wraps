/**
 * Plan 097: the API's renderer adapter. The Lambda is mocked (the
 * agent-execute pattern); the renderer's real output comes from the engine
 * compiled in process, so the schema and `verifyHtml` see genuine HTML.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import {
  type CompileResult,
  compile,
  LIMITS,
  parse,
  render,
  verifyHtml,
} from "@wraps/template-engine";
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import {
  compileResultSchema,
  RENDERER_MAX_TEST_DATA_BYTES,
} from "../lib/renderer-protocol";

type SendInput = {
  FunctionName?: string;
  TenantId?: string;
  InvocationType?: string;
  Payload?: Uint8Array;
};
type SendResponse = { FunctionError?: string; Payload?: Uint8Array };

const sends: SendInput[] = [];
let respond: (
  input: SendInput,
  signal: AbortSignal | undefined
) => Promise<SendResponse> = async () => ({});

vi.mock("@aws-sdk/client-lambda", () => ({
  LambdaClient: class {
    send = vi.fn(
      (cmd: { input: SendInput }, opts?: { abortSignal?: AbortSignal }) => {
        sends.push(cmd.input);
        return respond(cmd.input, opts?.abortSignal);
      }
    );
  },
  InvokeCommand: class {
    input: unknown;
    constructor(input: unknown) {
      this.input = input;
    }
  },
}));

const logged = vi.hoisted(() => ({
  warn: [] as string[],
  error: [] as string[],
}));
const warnData = vi.hoisted(() => [] as unknown[]);
vi.mock("../lib/logger", () => ({
  log: {
    warn: (m: string, d?: unknown) => {
      logged.warn.push(m);
      warnData.push(d);
    },
    error: (m: string) => logged.error.push(m),
    info: () => undefined,
  },
}));

const {
  compileWithRenderer,
  renderWithRenderer,
  RendererError,
  templateStoreContext,
  trimModuleSet,
} = await import("../lib/template-compiler");

const ORG = "org_adapter_test";
const CORPUS = path.resolve(
  import.meta.dirname,
  "../../../../packages/template-engine/test/fixtures/corpus"
);
const read = (p: string) => readFileSync(path.join(CORPUS, p), "utf8");

const encode = (v: unknown) => new TextEncoder().encode(JSON.stringify(v));
const payloadOf = (i: SendInput) =>
  JSON.parse(new TextDecoder().decode(i.Payload)) as {
    organizationId: string;
    moduleSet: { entry: string; files: Record<string, string> };
    timeoutMs: number;
  };

/** An entry importing 2 of an org's 60 library files. */
function libraryOrg() {
  const files: Record<string, string> = {};
  for (let i = 0; i < 60; i++) {
    files[`templates/_lib/c${i}.tsx`] =
      `import { Text } from "@react-email/components";\nexport function C${i}() { return <Text>c${i}</Text>; }\n`;
  }
  files["templates/t.tsx"] = `import { Html } from "@react-email/components";
import { C3 } from "./_lib/c3";
import { C7 } from "./_lib/c7";
export default function T() { return (<Html><C3 /><C7 /></Html>); }
`;
  return { entry: "templates/t.tsx", files };
}

let good: CompileResult;
const SET = {
  entry: "templates/password-reset.tsx",
  files: {
    "templates/password-reset.tsx": read("templates/password-reset.tsx"),
  },
};

beforeAll(async () => {
  good = await compile(SET);
  expect(good.issues).toEqual([]);
});

beforeEach(() => {
  sends.length = 0;
  logged.warn.length = 0;
  logged.error.length = 0;
  warnData.length = 0;
  vi.stubEnv("TEMPLATE_RENDERER_FUNCTION", "wraps-renderer");
  vi.stubEnv("TEMPLATE_RENDERER_ISOLATION", "");
  respond = async () => ({ Payload: encode(good) });
});

afterEach(() => {
  vi.unstubAllEnvs();
});

async function failure(promise: Promise<unknown>) {
  const err = await promise.then(
    () => null,
    (e: unknown) => e
  );
  expect(err).toBeInstanceOf(RendererError);
  return err as InstanceType<typeof RendererError>;
}

describe("compileWithRenderer", () => {
  it("invokes the renderer with the org as tenant and returns its verified output", async () => {
    const result = await compileWithRenderer(ORG, SET, { timeoutMs: 5000 });
    // The engine's own schema passes the adapter's checks, so it is kept.
    expect(good.variableSchema.length).toBe(good.variables.length);
    expect(result).toEqual(good);
    expect(sends).toHaveLength(1);
    expect(sends[0]).toMatchObject({
      FunctionName: "wraps-renderer",
      InvocationType: "RequestResponse",
      TenantId: ORG,
    });
    expect(payloadOf(sends[0] as SendInput)).toEqual({
      organizationId: ORG,
      moduleSet: SET,
      timeoutMs: 5000,
    });
  });

  describe("variableSchema (plan 099a)", () => {
    const schemaFor = (variables: CompileResult["variables"]) =>
      variables.map((v, i) => ({
        name: v.name,
        sesName: v.name,
        type: "string" as const,
        required: i === 0,
        example: "x",
        ...(v.fallback === undefined ? {} : { fallback: v.fallback }),
      }));

    it("keeps a schema whose names equal the variables', in order", async () => {
      expect(good.variables.length).toBeGreaterThan(1);
      const variableSchema = schemaFor(good.variables);
      respond = async () => ({ Payload: encode({ ...good, variableSchema }) });
      const result = await compileWithRenderer(ORG, SET, { timeoutMs: 5000 });
      expect(result.variableSchema).toEqual(variableSchema);
    });

    it("stores null when the renderer sends none", async () => {
      // An older renderer (the engine before 099a step 7) omits the key.
      const { variableSchema: _omitted, ...older } = good;
      respond = async () => ({ Payload: encode(older) });
      const result = await compileWithRenderer(ORG, SET, { timeoutMs: 5000 });
      expect("variableSchema" in older).toBe(false);
      expect(result.variableSchema).toBeNull();
      // Absent is an older engine, not a rejection: no warning.
      expect(logged.warn).toEqual([]);
    });

    type Schema = ReturnType<typeof schemaFor>;
    const first = (s: Schema, patch: Record<string, unknown>) =>
      s.map((e, i) => (i === 0 ? { ...e, ...patch } : e));

    it.each([
      ["names reordered", (s: Schema) => [...s].reverse(), "name at 0"],
      ["one entry short", (s: Schema) => s.slice(1), "length"],
      [
        "a name changed",
        (s: Schema) => first(s, { name: "other" }),
        "name at 0",
      ],
      [
        "an sesName that isn't the name's SES name",
        (s: Schema) => first(s, { sesName: "forged" }),
        "sesName at 0",
      ],
      [
        "a fallback the variable doesn't have",
        (s: Schema) => first(s, { fallback: "forged" }),
        "fallback at 0",
      ],
    ])(
      "stores null, and warns with the reason, for %s",
      async (_label, change, reason) => {
        const variableSchema = change(schemaFor(good.variables));
        respond = async () => ({
          Payload: encode({ ...good, variableSchema }),
        });
        const result = await compileWithRenderer(ORG, SET, { timeoutMs: 5000 });
        expect(result.issues).toEqual([]);
        expect(result.compiledHtml).toBe(good.compiledHtml);
        expect(result.variableSchema).toBeNull();
        expect(logged.warn).toEqual([
          "template renderer variableSchema rejected; storing null",
        ]);
        expect(warnData.at(-1)).toEqual({
          functionName: "wraps-renderer",
          entry: SET.entry,
          organizationId: ORG,
          reason,
        });
      }
    );

    it("accepts a dotted name whose sesName is camel-cased, with the variable's fallback", async () => {
      const variables = [{ name: "contact.firstName", fallback: "there" }];
      const variableSchema = [
        {
          name: "contact.firstName",
          sesName: "contactFirstName",
          type: "unknown" as const,
          required: false,
          fallback: "there",
        },
      ];
      respond = async () => ({
        Payload: encode({ ...good, variables, variableSchema }),
      });
      const result = await compileWithRenderer(ORG, SET, { timeoutMs: 5000 });
      expect(result.variableSchema).toEqual(variableSchema);
      expect(logged.warn).toEqual([]);
    });

    it.each([
      ["a label", { label: "First name" }],
      ["an example over 1024 characters", { example: "a".repeat(1025) }],
      ["a null example (what JSON makes of Infinity)", { example: null }],
      ["an unknown type", { type: "date" }],
    ])(
      "rejects an entry with %s as malformed output",
      async (_label, extra) => {
        const [first, ...others] = schemaFor(good.variables);
        respond = async () => ({
          Payload: encode({
            ...good,
            variableSchema: [{ ...first, ...extra }, ...others],
          }),
        });
        const err = await failure(
          compileWithRenderer(ORG, SET, { timeoutMs: 5000 })
        );
        expect(err.kind).toBe("malformed");
      }
    );

    it("rejects over 1,000 entries as malformed output", async () => {
      respond = async () => ({
        Payload: encode({
          ...good,
          variableSchema: Array.from({ length: 1001 }, (_, i) => ({
            name: `v${i}`,
            sesName: `v${i}`,
            type: "unknown",
            required: false,
          })),
        }),
      });
      const err = await failure(
        compileWithRenderer(ORG, SET, { timeoutMs: 5000 })
      );
      expect(err.kind).toBe("malformed");
    });
  });

  it("sends compile with no mode key, so an old renderer still accepts it (plan 089b)", async () => {
    await compileWithRenderer(ORG, SET, { timeoutMs: 5000 });
    expect(Object.keys(payloadOf(sends[0] as SendInput)).sort()).toEqual([
      "moduleSet",
      "organizationId",
      "timeoutMs",
    ]);
  });

  it("sends no tenant id to a single-tenant (self-host) renderer", async () => {
    vi.stubEnv("TEMPLATE_RENDERER_ISOLATION", "none");
    await compileWithRenderer(ORG, SET, { timeoutMs: 5000 });
    expect(sends[0]?.TenantId).toBeUndefined();
  });

  it("caps the renderer's budget at 9 s", async () => {
    await compileWithRenderer(ORG, SET, { timeoutMs: 30_000 });
    expect(payloadOf(sends[0] as SendInput).timeoutMs).toBe(9000);
  });

  it("sends only the entry and the 2 library files it imports, of 60", async () => {
    await compileWithRenderer(ORG, libraryOrg(), { timeoutMs: 5000 });
    expect(
      Object.keys(payloadOf(sends[0] as SendInput).moduleSet.files).sort()
    ).toEqual([
      "templates/_lib/c3.tsx",
      "templates/_lib/c7.tsx",
      "templates/t.tsx",
    ]);
  });

  it("sends the entry alone when the trusted parse fails", () => {
    const broken = libraryOrg();
    broken.files["templates/t.tsx"] = "export default function T( {";
    expect(trimModuleSet(broken)).toEqual({
      moduleSet: {
        entry: "templates/t.tsx",
        files: { "templates/t.tsx": "export default function T( {" },
      },
      parsed: false,
      nodeIds: new Set(),
    });
  });

  it("rejects 'compiled' from the renderer for a set the trusted parse rejects (088 open item 4)", async () => {
    const broken = libraryOrg();
    broken.files["templates/t.tsx"] = "export default function T( {";
    const err = await failure(
      compileWithRenderer(ORG, broken, { timeoutMs: 5000 })
    );
    expect(err.kind).toBe("parse_disagrees");
  });

  it("passes the renderer's issues through when the trusted parse fails", async () => {
    const issues = {
      ...good,
      compiledHtml: "",
      issues: [{ at: "module", message: "syntax" }],
    };
    respond = async () => ({ Payload: encode(issues) });
    const broken = libraryOrg();
    broken.files["templates/t.tsx"] = "export default function T( {";
    await expect(
      compileWithRenderer(ORG, broken, { timeoutMs: 5000 })
    ).resolves.toEqual(issues);
  });

  it("rejects a set over the renderer's cap without invoking it", async () => {
    const files: Record<string, string> = {};
    const imports: string[] = [];
    for (let i = 0; i < 50; i++) {
      files[`templates/_lib/v${i}.ts`] = `export const v${i} = "x";\n`;
      imports.push(`import { v${i} } from "./_lib/v${i}";`);
    }
    files["templates/t.tsx"] =
      `${imports.join("\n")}\nimport { Html } from "@react-email/components";\nexport default function T() { return <Html />; }\n`;
    const err = await failure(
      compileWithRenderer(
        ORG,
        { entry: "templates/t.tsx", files },
        { timeoutMs: 5000 }
      )
    );
    expect(err.kind).toBe("over_cap");
    expect(err.message).toMatch(
      /^module set over renderer cap \(51 files, \d+ bytes\)$/
    );
    expect(sends).toHaveLength(0);
  });

  it.each([
    [
      "TooManyRequestsException",
      "Rate exceeded",
      "throttled",
      "template renderer throttled",
      "warn",
    ],
    [
      "ResourceNotFoundException",
      "Function not found",
      "function_missing",
      "template renderer function not found",
      "error",
    ],
    [
      "AccessDeniedException",
      "User is not authorized to perform: lambda:InvokeFunction",
      "grant_missing",
      "template renderer invoke denied (missing lambda:InvokeFunction grant)",
      "error",
    ],
    [
      "ServiceException",
      "internal",
      "invoke_failed",
      "template renderer invoke failed (ServiceException)",
      "error",
    ],
  ] as const)(
    "maps %s to its own message",
    async (name, message, kind, logLine, level) => {
      respond = async () => {
        const e = new Error(message);
        e.name = name;
        throw e;
      };
      const err = await failure(
        compileWithRenderer(ORG, SET, { timeoutMs: 5000 })
      );
      expect(err.kind).toBe(kind);
      expect(err.message).toBe(logLine);
      expect(logged[level]).toContain(logLine);
    }
  );

  it("rejects as a timeout when the invoke outlives the budget", async () => {
    respond = (_input, signal) =>
      new Promise((_resolve, reject) => {
        signal?.addEventListener("abort", () => {
          const e = new Error("Request aborted");
          e.name = "AbortError";
          reject(e);
        });
      });
    const err = await failure(compileWithRenderer(ORG, SET, { timeoutMs: 50 }));
    expect(err.kind).toBe("timeout");
    expect(err.message).toBe("template renderer timed out after 50 ms");
  });

  it("rejects a renderer crash with the runtime's error type", async () => {
    respond = async () => ({
      FunctionError: "Unhandled",
      Payload: encode({ errorType: "Runtime.OutOfMemory", errorMessage: "x" }),
    });
    const err = await failure(
      compileWithRenderer(ORG, SET, { timeoutMs: 5000 })
    );
    expect(err.kind).toBe("crashed");
    expect(err.message).toBe("template renderer crashed (Runtime.OutOfMemory)");
    expect(sends).toHaveLength(1);
  });

  it("retries once after the renderer exits (recycle or drift), then succeeds", async () => {
    respond = async () =>
      sends.length === 1
        ? {
            FunctionError: "Unhandled",
            Payload: encode({ errorType: "Runtime.ExitError" }),
          }
        : { Payload: encode(good) };
    await expect(
      compileWithRenderer(ORG, SET, { timeoutMs: 5000 })
    ).resolves.toEqual(good);
    expect(sends).toHaveLength(2);
  });

  it("gives up after a second exit: two attempts in total", async () => {
    respond = async () => ({
      FunctionError: "Unhandled",
      Payload: encode({ errorType: "Runtime.ExitError" }),
    });
    const err = await failure(
      compileWithRenderer(ORG, SET, { timeoutMs: 5000 })
    );
    expect(err.message).toBe("template renderer crashed (Runtime.ExitError)");
    expect(sends).toHaveLength(2);
  });

  it.each([
    ["a payload that isn't JSON", new TextEncoder().encode("not json")],
    ["an unknown field", encode({ ...good, extra: 1 })],
    ["a wrong type", encode({ ...good, codeOnly: "no" })],
    [
      "HTML over 2 MB",
      encode({ ...good, compiledHtml: "a".repeat(2_000_001) }),
    ],
    [
      "over 500 issues",
      encode({
        ...good,
        issues: Array.from({ length: 501 }, () => ({ at: "m", message: "x" })),
      }),
    ],
    [
      "over 1,000 variables",
      encode({
        ...good,
        variables: Array.from({ length: 1001 }, (_, i) => ({ name: `v${i}` })),
      }),
    ],
    [
      "testData over the engine's worst case",
      encode({
        ...good,
        testData: { blob: "a".repeat(RENDERER_MAX_TEST_DATA_BYTES) },
      }),
    ],
  ])("rejects %s as malformed output", async (_label, payload) => {
    respond = async () => ({ Payload: payload });
    const err = await failure(
      compileWithRenderer(ORG, SET, { timeoutMs: 5000 })
    );
    expect(err.kind).toBe("malformed");
    expect(err.message).toBe("template renderer returned malformed output");
  });

  it("caps testData at the engine's worst case, so a change to the engine's limit fails here", () => {
    expect(RENDERER_MAX_TEST_DATA_BYTES).toBeGreaterThanOrEqual(
      6 * LIMITS.testDataBytes
    );
  });

  it("accepts testData the engine can emit", () => {
    for (const blob of ["a".repeat(250_000), "\u0001".repeat(40_000)]) {
      expect(
        compileResultSchema.safeParse({ ...good, testData: { blob } }).success
      ).toBe(true);
    }
  });

  it("accepts a 100 KB testData that the engine itself compiled", async () => {
    const source = read("templates/password-reset.tsx").replace(
      /export const testData = \{/,
      `export const testData = {\n  blob: "${"a".repeat(100_000)}",`
    );
    const result = await compile({
      entry: SET.entry,
      files: { [SET.entry]: source },
    });
    expect(result.issues).toEqual([]);
    expect(
      new TextEncoder().encode(JSON.stringify(result.testData)).length
    ).toBeGreaterThan(100_000);
    expect(compileResultSchema.safeParse(result).success).toBe(true);
  });

  it("accepts what the engine compiled for a 5,000-character testData string, and omits it as an example", async () => {
    const source = read("templates/password-reset.tsx").replace(
      /resetPasswordUrl: "[^"]*"/,
      `resetPasswordUrl: "${"a".repeat(5000)}"`
    );
    const result = await compile({
      entry: SET.entry,
      files: { [SET.entry]: source },
    });
    expect(result.issues).toEqual([]);
    expect(
      (result.testData as { resetPasswordUrl: string }).resetPasswordUrl
    ).toHaveLength(5000);
    const entry = result.variableSchema.find(
      (e) => e.name === "resetPasswordUrl"
    );
    expect(entry).toBeDefined();
    expect("example" in (entry ?? {})).toBe(false);
    expect(compileResultSchema.safeParse(result).success).toBe(true);
  });

  it("rejects the renderer's refusal with its reason", async () => {
    respond = async () => ({
      Payload: encode({ error: "invalid input: moduleSet custom" }),
    });
    const err = await failure(
      compileWithRenderer(ORG, SET, { timeoutMs: 5000 })
    );
    expect(err.kind).toBe("refused");
    expect(err.message).toBe(
      "template renderer refused the input: invalid input: moduleSet custom"
    );
  });

  it("re-runs verifyHtml on the trusted side and rejects output that fails it", async () => {
    respond = async () => ({
      Payload: encode({
        ...good,
        compiledHtml: good.compiledHtml.replace(
          "</body>",
          "<script>alert(1)</script></body>"
        ),
      }),
    });
    const err = await failure(
      compileWithRenderer(ORG, SET, { timeoutMs: 5000 })
    );
    expect(err.kind).toBe("verification");
    expect(err.message).toBe("renderer output failed verification");
  });
});

describe("renderWithRenderer (plan 089b)", () => {
  // password-reset reads only privacyUrl as a prop.
  const PROPS = { privacyUrl: "https://example.com/privacy-ada" };
  let rendered: { html: string; text: string; issues: unknown[] };

  beforeAll(async () => {
    const r = await render(SET, { props: PROPS });
    expect(r.issues).toEqual([]);
    rendered = { html: r.html, text: r.text, issues: r.issues };
  });

  beforeEach(() => {
    respond = async () => ({ Payload: encode(rendered) });
  });

  it("invokes the renderer in render mode with the props and returns its verified output", async () => {
    const result = await renderWithRenderer(ORG, SET, PROPS, {
      timeoutMs: 20_000,
    });
    expect(result).toEqual(rendered);
    expect(result.html).toContain("https://example.com/privacy-ada");
    expect(sends).toHaveLength(1);
    expect(sends[0]).toMatchObject({
      FunctionName: "wraps-renderer",
      TenantId: ORG,
    });
    expect(payloadOf(sends[0] as SendInput)).toEqual({
      mode: "render",
      organizationId: ORG,
      moduleSet: SET,
      timeoutMs: 9000,
      props: PROPS,
    });
  });

  it("rejects an old renderer's refusal of the render input as refused", async () => {
    respond = async () => ({
      Payload: encode({ error: "invalid input: (root) unrecognized_keys" }),
    });
    const err = await failure(
      renderWithRenderer(ORG, SET, PROPS, { timeoutMs: 5000 })
    );
    expect(err.kind).toBe("refused");
  });

  it("rejects compile-shaped or oversize output as malformed", async () => {
    for (const payload of [
      good,
      { ...rendered, variables: ["name"] },
      { ...rendered, html: "x".repeat(2_000_001) },
    ]) {
      respond = async () => ({ Payload: encode(payload) });
      const err = await failure(
        renderWithRenderer(ORG, SET, PROPS, { timeoutMs: 5000 })
      );
      expect(err.kind).toBe("malformed");
    }
  });

  it("re-runs verifyHtml on the trusted side and rejects html that fails it", async () => {
    respond = async () => ({
      Payload: encode({
        ...rendered,
        html: rendered.html.replace(
          "</body>",
          "<script>alert(1)</script></body>"
        ),
      }),
    });
    const err = await failure(
      renderWithRenderer(ORG, SET, PROPS, { timeoutMs: 5000 })
    );
    expect(err.kind).toBe("verification");
    expect(err.message).toBe("renderer output failed verification");
  });

  it("checks the html at the source stage, not the compiled one", async () => {
    // A fallback tag: render's html may hold one, the compiled stage refuses it.
    const html = rendered.html.replace("Hi {{name}}", "Hi {{name|there}}");
    expect(html).not.toBe(rendered.html);
    expect(verifyHtml(html).length).toBeGreaterThan(0);
    respond = async () => ({ Payload: encode({ ...rendered, html }) });
    await expect(
      renderWithRenderer(ORG, SET, PROPS, { timeoutMs: 5000 })
    ).resolves.toMatchObject({ issues: [] });
  });

  it("passes a syntax error through as issues with empty html, not a verification failure", async () => {
    const broken = {
      entry: "templates/t.tsx",
      files: { "templates/t.tsx": "export default function (" },
    };
    const engine = await render(broken, { props: {} });
    expect(engine.html).toBe("");
    respond = async () => ({
      Payload: encode({ html: "", text: "", issues: engine.issues }),
    });
    const result = await renderWithRenderer(
      ORG,
      broken,
      {},
      {
        timeoutMs: 5000,
      }
    );
    expect(result).toEqual({ html: "", text: "", issues: engine.issues });
    expect(result.issues.length).toBeGreaterThan(0);
  });

  it("rejects clean output for a set the trusted parse rejects", async () => {
    const broken = {
      entry: "templates/t.tsx",
      files: { "templates/t.tsx": "export default function (" },
    };
    const err = await failure(
      renderWithRenderer(ORG, broken, {}, { timeoutMs: 5000 })
    );
    expect(err.kind).toBe("parse_disagrees");
  });

  describe("with node ids (plan 091a)", () => {
    let withIds: { html: string; text: string; issues: unknown[] };
    const someId = () => {
      const m = /data-node-id="([^"]*)"/.exec(withIds.html);
      return m?.[1] as string;
    };

    beforeAll(async () => {
      const r = await render(SET, { props: PROPS, nodeIds: true });
      expect(r.issues).toEqual([]);
      withIds = { html: r.html, text: r.text, issues: r.issues };
    });

    it("sends no nodeIds key for a plain render, so a renderer from before node ids still takes it", async () => {
      await renderWithRenderer(ORG, SET, PROPS, { timeoutMs: 5000 });
      await renderWithRenderer(ORG, SET, PROPS, {
        timeoutMs: 5000,
        nodeIds: false,
      });
      expect(sends).toHaveLength(2);
      for (const send of sends) {
        expect(Object.keys(payloadOf(send as SendInput))).not.toContain(
          "nodeIds"
        );
      }
    });

    it("asks the renderer for ids and returns html whose ids are the entry's own", async () => {
      respond = async () => ({ Payload: encode(withIds) });
      const result = await renderWithRenderer(ORG, SET, PROPS, {
        timeoutMs: 5000,
        nodeIds: true,
      });
      expect(payloadOf(sends[0] as SendInput)).toMatchObject({
        mode: "render",
        nodeIds: true,
      });
      expect(result).toEqual(withIds);
      expect(parse(SET).nodes.has(someId())).toBe(true);
    });

    it("rejects an id that isn't one of the entry's as verification, in any spelling", async () => {
      const id = someId();
      for (const forged of [
        `data-node-id="0.9.9#ffffff"`,
        `data-node-id='0.9.9#ffffff'`,
        "data-node-id=0.9.9#ffffff",
        `DATA-NODE-ID="0.9.9#ffffff"`,
        `data-node-id="0&#46;9.9#ffffff"`,
      ]) {
        const html = withIds.html.replace(`data-node-id="${id}"`, forged);
        expect(html).not.toBe(withIds.html);
        respond = async () => ({ Payload: encode({ ...withIds, html }) });
        const err = await failure(
          renderWithRenderer(ORG, SET, PROPS, {
            timeoutMs: 5000,
            nodeIds: true,
          })
        );
        expect(err.kind).toBe("verification");
      }
    });

    it("rejects ids in a render that didn't ask for them", async () => {
      respond = async () => ({ Payload: encode(withIds) });
      const err = await failure(
        renderWithRenderer(ORG, SET, PROPS, { timeoutMs: 5000 })
      );
      expect(err.kind).toBe("verification");
    });

    it("rejects any id for an entry the trusted parse rejects", async () => {
      const broken = {
        entry: "templates/t.tsx",
        files: { "templates/t.tsx": "export default function (" },
      };
      respond = async () => ({ Payload: encode(withIds) });
      const err = await failure(
        renderWithRenderer(ORG, broken, {}, { timeoutMs: 5000, nodeIds: true })
      );
      expect(err.kind).toBe("verification");
    });

    it("renders ids in process for local development, with the same check", async () => {
      vi.stubEnv("TEMPLATE_RENDERER_FUNCTION", "");
      vi.stubEnv("NODE_ENV", "test");
      vi.stubEnv("AWS_LAMBDA_FUNCTION_NAME", "");
      await expect(
        renderWithRenderer(ORG, SET, PROPS, { timeoutMs: 5000, nodeIds: true })
      ).resolves.toEqual(withIds);
      expect(sends).toHaveLength(0);
    });
  });

  it("renders in process for local development, with no variables key", async () => {
    vi.stubEnv("TEMPLATE_RENDERER_FUNCTION", "");
    vi.stubEnv("NODE_ENV", "test");
    vi.stubEnv("AWS_LAMBDA_FUNCTION_NAME", "");
    await expect(
      renderWithRenderer(ORG, SET, PROPS, { timeoutMs: 5000 })
    ).resolves.toEqual(rendered);
    expect(sends).toHaveLength(0);
  });
});

describe("when TEMPLATE_RENDERER_FUNCTION is unset", () => {
  beforeEach(() => {
    vi.stubEnv("TEMPLATE_RENDERER_FUNCTION", "");
  });

  it("rejects in production, logging once per container", async () => {
    vi.stubEnv("NODE_ENV", "production");
    const first = await failure(
      compileWithRenderer(ORG, SET, { timeoutMs: 5000 })
    );
    await failure(compileWithRenderer(ORG, SET, { timeoutMs: 5000 }));
    expect(first.kind).toBe("not_configured");
    expect(first.message).toBe("template renderer not configured");
    expect(logged.error).toEqual(["template renderer not configured"]);
    expect(sends).toHaveLength(0);
  });

  it("rejects on Lambda even outside production", async () => {
    vi.stubEnv("NODE_ENV", "development");
    vi.stubEnv("AWS_LAMBDA_FUNCTION_NAME", "wraps-api");
    const err = await failure(
      compileWithRenderer(ORG, SET, { timeoutMs: 5000 })
    );
    expect(err.kind).toBe("not_configured");
  });

  it("rejects a render in production too (plan 089b)", async () => {
    vi.stubEnv("NODE_ENV", "production");
    const err = await failure(
      renderWithRenderer(ORG, SET, {}, { timeoutMs: 5000 })
    );
    expect(err.kind).toBe("not_configured");
    expect(sends).toHaveLength(0);
  });

  it("compiles in process for local development and tests", async () => {
    vi.stubEnv("NODE_ENV", "test");
    vi.stubEnv("AWS_LAMBDA_FUNCTION_NAME", "");
    await expect(
      compileWithRenderer(ORG, SET, { timeoutMs: 5000 })
    ).resolves.toEqual(good);
    expect(sends).toHaveLength(0);
  });
});

describe("templateStoreContext", () => {
  it("gives the store a compiler bound to the caller's org", async () => {
    const ctx = templateStoreContext(
      { organizationId: ORG, userId: "u", apiKeyId: null },
      "api"
    );
    await ctx.compile(SET, { timeoutMs: 5000 });
    expect(sends[0]?.TenantId).toBe(ORG);
  });

  it("takes the CLI batch width from TEMPLATE_RENDER_CONCURRENCY", () => {
    const width = () =>
      templateStoreContext(
        { organizationId: ORG, userId: "u", apiKeyId: null },
        "cli"
      ).compileConcurrency;
    vi.stubEnv("TEMPLATE_RENDER_CONCURRENCY", "2");
    expect(width()).toBe(2);
    for (const bad of ["", "0", "-1", "1.5", "four"]) {
      vi.stubEnv("TEMPLATE_RENDER_CONCURRENCY", bad);
      expect(width()).toBeUndefined();
    }
  });
});
