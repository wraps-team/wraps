import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * The realtime WebSocket's deploy config, read as text (nothing short of a
 * deploy runs it). It pins who holds what:
 * - only the $default handler links the gateway (the link is what grants
 *   posting to connections), and no infra file names that grant itself;
 * - ApiHandler gains two environment variables and nothing else: its link
 *   and permissions are unchanged;
 * - no function links the connections table (a table link grants every
 *   DynamoDB action, DeleteTable included), and each handler's explicit
 *   grants are exactly the actions it uses;
 * - the ticket secret reaches only ApiHandler (mint) and $connect (verify);
 * - the gateway stage is throttled (it has no authorizer);
 * - the realtime handlers' code never pulls in a database client.
 */

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const read = (path: string) => readFileSync(join(ROOT, path), "utf-8");

/** Top-level infra/*.ts only: infra/.sst/ is the generated platform copy. */
const INFRA = readdirSync(join(ROOT, "infra"))
  .filter((f) => f.endsWith(".ts") && !f.endsWith(".d.ts"))
  .filter((f) => statSync(join(ROOT, "infra", f)).isFile())
  .map((f) => ({ path: `infra/${f}`, text: read(`infra/${f}`) }));

/** The `{ ... }` object literal that starts at the first `{` after `from`. */
function objectAt(source: string, from: number) {
  const start = source.indexOf("{", from);
  let depth = 0;
  for (let i = start; i < source.length; i += 1) {
    if (source[i] === "{") {
      depth += 1;
    } else if (source[i] === "}") {
      depth -= 1;
      if (depth === 0) {
        return { start, end: i + 1, text: source.slice(start, i + 1) };
      }
    }
  }
  throw new Error("unbalanced braces");
}

/** The `[ ... ]` array literal that starts at the first `[` after `from`. */
function arrayAt(source: string, from: number) {
  const start = source.indexOf("[", from);
  let depth = 0;
  for (let i = start; i < source.length; i += 1) {
    if (source[i] === "[") {
      depth += 1;
    } else if (source[i] === "]") {
      depth -= 1;
      if (depth === 0) {
        return source.slice(start, i + 1);
      }
    }
  }
  throw new Error("unbalanced brackets");
}

const realtimeTs = read("infra/realtime.ts");
const apiTs = read("infra/api.ts");
const tablesTs = read("infra/tables.ts");

function routeBlock(route: string) {
  const at = realtimeTs.indexOf(`realtime.route("${route}"`);
  expect(at, `realtime.route("${route}")`).toBeGreaterThan(-1);
  return objectAt(realtimeTs, at);
}

const apiHandler = objectAt(
  apiTs,
  apiTs.indexOf('new sst.aws.Function("ApiHandler"')
);

/** Every `link: [...]` array across the top-level infra files, with where it is. */
const LINKS = INFRA.flatMap(({ path, text }) =>
  [...text.matchAll(/\blink:\s*\[/g)].map((m) => ({
    path,
    index: m.index,
    entries: arrayAt(text, m.index)
      .slice(1, -1)
      .split(",")
      .map((e) => e.trim())
      .filter(Boolean),
  }))
);

/** The quoted strings, or else the bare expressions, of a `[ ... ]` literal. */
function listItems(list: string): string[] {
  return list
    .slice(1, -1)
    .split(",")
    .map((r) => r.trim())
    .filter(Boolean)
    .map((r) => (/^"[^"]*"$/.test(r) ? r.slice(1, -1) : r));
}

/**
 * The grants in a `permissions: [...]` array, one `{ actions, resources }` per
 * object literal, whatever order its keys are in. Every object must hold
 * exactly those two keys, so a grant can't hide from the parse.
 */
function grants(block: string) {
  const at = block.search(/\bpermissions:\s*\[/);
  expect(at, "permissions").toBeGreaterThan(-1);
  const list = arrayAt(block, at);
  const found: { actions: string[]; resources: string[] }[] = [];
  let from = 1;
  while (list.indexOf("{", from) > -1) {
    const grant = objectAt(list, from);
    const keys = [...grant.text.matchAll(/(?:^\{|,)\s*(\w+):/g)].map(
      (m) => m[1]
    );
    expect(keys.sort(), grant.text).toEqual(["actions", "resources"]);
    found.push({
      actions: listItems(arrayAt(grant.text, grant.text.indexOf("actions:"))),
      resources: listItems(
        arrayAt(grant.text, grant.text.indexOf("resources:"))
      ),
    });
    from = grant.end;
  }
  // As many grants parsed as `actions:` keys in the array.
  expect(found).toHaveLength((list.match(/\bactions:/g) ?? []).length);
  return found;
}

describe("realtime gateway grants", () => {
  it("links the gateway exactly once, on the $default route", () => {
    const gatewayLinks = LINKS.filter((l) => l.entries.includes("realtime"));
    expect(gatewayLinks.map((l) => l.path)).toEqual(["infra/realtime.ts"]);
    const def = routeBlock("$default");
    expect(gatewayLinks[0]?.index).toBeGreaterThan(def.start);
    expect(gatewayLinks[0]?.index).toBeLessThan(def.end);
    expect(def.text).toMatch(/\blink: \[realtime\]/);
    // And nowhere else in the file, including the shared route options.
    expect(realtimeTs.match(/\blink:/g)).toHaveLength(1);
  });

  it("names the connection-management grant in no infra file", () => {
    for (const { path, text } of INFRA) {
      expect({ path, has: text.includes("ManageConnections") }).toEqual({
        path,
        has: false,
      });
    }
  });

  it("leaves ApiHandler's link and permissions unchanged", () => {
    expect(apiHandler.text).toMatch(
      /\n {2}link: \[rateLimitTable, batchQueue, workflowQueue\],/
    );
    expect(grants(apiHandler.text).map((g) => g.actions)).toEqual([
      [
        "scheduler:CreateSchedule",
        "scheduler:UpdateSchedule",
        "scheduler:DeleteSchedule",
        "scheduler:GetSchedule",
      ],
      ["iam:PassRole"],
      ["lambda:InvokeFunction"],
      ["sts:AssumeRole"],
    ]);
    expect(apiHandler.text).toContain("REALTIME_URL: realtime.url,");
    expect(apiHandler.text).toContain(
      "REALTIME_TICKET_SECRET: realtimeTicketSecret.value,"
    );
  });
});

describe("realtime ticket secret", () => {
  it("reaches only ApiHandler's environment and the $connect route", () => {
    const uses = INFRA.flatMap(({ path, text }) =>
      [...text.matchAll(/\brealtimeTicketSecret\b/g)]
        .filter((m) => {
          const line = text.slice(
            text.lastIndexOf("\n", m.index) + 1,
            text.indexOf("\n", m.index)
          );
          // The declaration and the import lines are not uses.
          return !(
            line.startsWith("export const realtimeTicketSecret =") ||
            line.startsWith("import ")
          );
        })
        .map((m) => ({ path, index: m.index }))
    );
    const connect = routeBlock("$connect");
    expect(uses).toHaveLength(2);
    const [inApi, inRealtime] = [
      uses.find((u) => u.path === "infra/api.ts"),
      uses.find((u) => u.path === "infra/realtime.ts"),
    ];
    expect(inApi?.index).toBeGreaterThan(apiHandler.start);
    expect(inApi?.index).toBeLessThan(apiHandler.end);
    expect(inRealtime?.index).toBeGreaterThan(connect.start);
    expect(inRealtime?.index).toBeLessThan(connect.end);
    expect(read("infra/secrets.ts")).toContain(
      'export const realtimeTicketSecret = new sst.Secret("RealtimeTicketSecret");'
    );
  });
});

describe("realtime connections table", () => {
  it("is in no link array", () => {
    expect(
      LINKS.filter((l) => l.entries.includes("realtimeConnections"))
    ).toEqual([]);
  });

  it("grants each handler exactly the DynamoDB actions it uses, and no wildcard", () => {
    expect(grants(routeBlock("$connect").text)).toEqual([
      { actions: ["dynamodb:PutItem"], resources: ["realtimeConnections.arn"] },
      {
        actions: ["dynamodb:Query"],
        resources: ["$interpolate`${realtimeConnections.arn}/index/byOrg`"],
      },
    ]);
    expect(grants(routeBlock("$disconnect").text)).toEqual([
      {
        actions: ["dynamodb:DeleteItem"],
        resources: ["realtimeConnections.arn"],
      },
    ]);
    expect(grants(routeBlock("$default").text)).toEqual([
      {
        actions: [
          "dynamodb:GetItem",
          "dynamodb:UpdateItem",
          "dynamodb:DeleteItem",
        ],
        resources: ["realtimeConnections.arn"],
      },
    ]);
    // The three route blocks hold the only grants in the file.
    expect(realtimeTs.match(/\bpermissions:/g)).toHaveLength(3);
    for (const { path, text } of INFRA) {
      expect({ path, wildcard: text.includes("dynamodb:*") }).toEqual({
        path,
        wildcard: false,
      });
    }
  });

  it("has TTL expiresAt and the byTemplate and byOrg indexes", () => {
    const table = objectAt(
      tablesTs,
      tablesTs.indexOf('new sst.aws.Dynamo("RealtimeConnections"')
    ).text;
    expect(table).toContain('ttl: "expiresAt"');
    expect(table).toMatch(
      /byTemplate: \{ hashKey: "tplKey", projection: \["user", "expiresAt"\] \}/
    );
    expect(table).toMatch(
      /byOrg: \{ hashKey: "orgKey", projection: \["user", "expiresAt"\] \}/
    );
    expect(table).toMatch(/tplKey: "string"/);
    expect(table).toMatch(/orgKey: "string"/);
    expect(table).toContain('billingMode: "PAY_PER_REQUEST"');
  });
});

describe("realtime gateway stage", () => {
  it("sets default route throttling", () => {
    const stage = objectAt(realtimeTs, realtimeTs.indexOf("stage: {")).text;
    expect(stage).toMatch(/defaultRouteSettings: \{/);
    expect(stage).toMatch(/throttlingBurstLimit: \d+/);
    expect(stage).toMatch(/throttlingRateLimit: \d+/);
  });

  it("imports neither infra/api.ts nor infra/alarms.ts", () => {
    expect(realtimeTs).not.toMatch(/from "\.\/(api|alarms)"/);
  });
});

describe("realtime handler code", () => {
  const SRC = join(ROOT, "apps/api/src");
  const realtimeDir = join(SRC, "realtime");
  const entries = readdirSync(realtimeDir)
    .filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts"))
    .map((f) => join(realtimeDir, f));

  /** Every module the realtime files reach through relative imports. */
  function reachable() {
    const seen = new Map<string, string[]>();
    const queue = [...entries];
    while (queue.length > 0) {
      const file = queue.pop() as string;
      if (seen.has(file)) {
        continue;
      }
      const text = readFileSync(file, "utf-8");
      const specs = [...text.matchAll(/(?:from|import)\s+"([^"]+)"/g)].map(
        (m) => m[1] as string
      );
      seen.set(file, specs);
      for (const spec of specs.filter((s) => s.startsWith("."))) {
        const base = resolve(dirname(file), spec);
        const target = [`${base}.ts`, join(base, "index.ts")].find((p) =>
          existsSync(p)
        );
        expect(target, `${spec} from ${file}`).toBeDefined();
        queue.push(target as string);
      }
    }
    return seen;
  }

  it("never imports the database, the auth middleware or a lib/require-* module", () => {
    expect(entries.length).toBeGreaterThanOrEqual(5);
    const modules = reachable();
    const offenders = [...modules.entries()].flatMap(([file, specs]) => {
      const rel = file.slice(SRC.length + 1);
      const bad = specs.filter(
        (s) => s === "@wraps/db" || s.startsWith("@wraps/db/")
      );
      if (rel.startsWith("middleware/") || rel.startsWith("lib/require-")) {
        bad.push("(is itself a middleware or lib/require-* module)");
      }
      return bad.map((b) => `${rel}: ${b}`);
    });
    expect(offenders).toEqual([]);
  });
});
