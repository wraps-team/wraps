/**
 * Plan 097: apps/web's store compiler forwards each compile to the API with
 * the current request's session; it never compiles in process.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const session = vi.hoisted(() => ({
  current: { session: { token: "token-1" } } as {
    session: { token: string };
  } | null,
  calls: 0,
}));

vi.mock("next/headers", () => ({ headers: async () => new Headers() }));
vi.mock("@wraps/auth", () => ({
  auth: {
    api: {
      getSession: vi.fn(async () => {
        session.calls += 1;
        return session.current;
      }),
    },
  },
}));

const { apiBudgetFor, compilerFor, trimModuleSet } = await import(
  "../template-compiler"
);

const ORG = "org_web_adapter";
const SET = {
  entry: "templates/t.tsx",
  files: {
    "templates/t.tsx": `import { Html } from "@react-email/components";
import { C1 } from "./_lib/c1";
export default function T() { return (<Html><C1 /></Html>); }
`,
    "templates/_lib/c1.tsx": `import { Text } from "@react-email/components";
export function C1() { return <Text>one</Text>; }
`,
    "templates/_lib/c2.tsx": `import { Text } from "@react-email/components";
export function C2() { return <Text>two</Text>; }
`,
  },
};
const RESULT = { compiledHtml: "<html></html>", issues: [], codeOnly: false };

let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  session.current = { session: { token: "token-1" } };
  session.calls = 0;
  vi.stubEnv("NEXT_PUBLIC_API_URL", "https://api.example.test");
  fetchMock = vi.fn(async () => Response.json(RESULT));
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("compilerFor (apps/web)", () => {
  it("posts the trimmed set with the session as Bearer and the org header", async () => {
    await expect(compilerFor(ORG)(SET, { timeoutMs: 5000 })).resolves.toEqual(
      RESULT
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("https://api.example.test/v1/templates/compile");
    expect(init.method).toBe("POST");
    expect(init.headers).toEqual({
      "Content-Type": "application/json",
      Authorization: "Bearer token-1",
      "X-Organization-Id": ORG,
    });
    expect(init.signal).toBeInstanceOf(AbortSignal);
    const body = JSON.parse(String(init.body));
    // 750 ms of the store's 5 s stays with the web side's own hops.
    expect(body.timeoutMs).toBe(4250);
    expect(Object.keys(body.moduleSet.files).sort()).toEqual([
      "templates/_lib/c1.tsx",
      "templates/t.tsx",
    ]);
  });

  it("resolves the session on every call, not once", async () => {
    const compile = compilerFor(ORG);
    await compile(SET, { timeoutMs: 5000 });
    session.current = { session: { token: "token-2" } };
    await compile(SET, { timeoutMs: 5000 });
    expect(session.calls).toBe(2);
    const [, second] = fetchMock.mock.calls[1] as [string, RequestInit];
    expect((second.headers as Record<string, string>).Authorization).toBe(
      "Bearer token-2"
    );
  });

  it("rejects with no session, and never compiles in process", async () => {
    session.current = null;
    await expect(compilerFor(ORG)(SET, { timeoutMs: 5000 })).rejects.toThrow(
      "template compile: no session to forward to the API"
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("maps a non-2xx answer to a rejection carrying the API's error", async () => {
    fetchMock.mockResolvedValueOnce(
      Response.json({ error: "template renderer throttled" }, { status: 503 })
    );
    await expect(compilerFor(ORG)(SET, { timeoutMs: 5000 })).rejects.toThrow(
      "template compile: API answered 503: template renderer throttled"
    );
  });

  it("rejects when the API URL isn't configured", async () => {
    vi.stubEnv("NEXT_PUBLIC_API_URL", "");
    await expect(compilerFor(ORG)(SET, { timeoutMs: 5000 })).rejects.toThrow(
      "template compile: NEXT_PUBLIC_API_URL is not set"
    );
  });

  it("sends the entry alone when it doesn't parse", () => {
    const broken = {
      ...SET,
      files: { ...SET.files, "templates/t.tsx": "export default (" },
    };
    expect(trimModuleSet(broken)).toEqual({
      entry: "templates/t.tsx",
      files: { "templates/t.tsx": "export default (" },
    });
  });

  it("leaves the web side 750 ms, never giving the API under 1 s", () => {
    expect(apiBudgetFor(5000)).toBe(4250);
    expect(apiBudgetFor(1500)).toBe(1000);
    expect(apiBudgetFor(800)).toBe(1000);
    expect(apiBudgetFor(20000)).toBe(9000);
  });
});
