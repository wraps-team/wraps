import { execSync } from "node:child_process";
import { existsSync, globSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import ts from "typescript";
import { describe, expect, test } from "vitest";
import {
  child,
  global,
  orgScoped,
  tenantOwned,
  throughTenantRow,
} from "./org-tables";

const ROOT = resolve(import.meta.dirname, "..");

function readFile(path: string): string {
  return readFileSync(resolve(ROOT, path), "utf-8");
}

function countBackticks(line: string): number {
  let count = 0;
  for (let at = line.indexOf("`"); at !== -1; at = line.indexOf("`", at + 1)) {
    count++;
  }
  return count;
}

function findFiles(pattern: string): string[] {
  return globSync(pattern, { cwd: ROOT }).map((f) => f.toString());
}

// ─────────────────────────────────────────────────────────
// Test 1: Organization-scoped queries
// ─────────────────────────────────────────────────────────

// Tables that have an organizationId column and MUST be scoped in queries.
const ORG_SCOPED_TABLES = new Set<string>(orgScoped);

// Files excluded from org-scope checks.
// These validate org ownership through alternative mechanisms.
const ORG_SCOPE_EXCLUDED_FILES = new Set([
  // Webhook handlers authenticate via SES webhook secret → awsAccount lookup
  "apps/api/src/routes/webhooks.ts",
  // Internal services called by org-validated routes
  "apps/api/src/services/workflow-events.ts",
  "apps/api/src/services/segment-evaluator.ts",
  "apps/api/src/services/credentials.ts",
  "apps/api/src/services/workflow-queue.ts",
  "apps/api/src/services/workflow-scheduler.ts",
]);

// Queries that scan routes + actions for org-scoped table operations
const QUERY_FILE_PATTERNS = [
  "apps/api/src/routes/**/*.ts",
  "apps/api/src/services/**/*.ts",
  "apps/web/src/actions/**/*.ts",
];

function getQueryFiles(): string[] {
  return QUERY_FILE_PATTERNS.flatMap(findFiles).filter(
    (f) =>
      !(
        f.includes("__tests__") ||
        f.includes(".test.") ||
        ORG_SCOPE_EXCLUDED_FILES.has(f)
      )
  );
}

/**
 * Scans for .operation(tableName) and checks if organizationId
 * appears within a window around the query. Uses a generous window
 * since Drizzle queries span many lines.
 */
function findMissingScopeViolations(
  operation: string,
  windowBefore: number,
  windowAfter: number
): string[] {
  const violations: string[] = [];
  const files = getQueryFiles();
  const regex = new RegExp(`\\.${operation}\\((\\w+)\\)`, "g");

  for (const file of files) {
    const content = readFile(file);
    const lines = content.split("\n");
    for (const match of content.matchAll(regex)) {
      const tableName = match[1];
      if (!ORG_SCOPED_TABLES.has(tableName)) {
        continue;
      }

      // Check if this line has a baseline:allow-unscoped comment
      const lineStart = content.lastIndexOf("\n", match.index) + 1;
      const lineEnd = content.indexOf("\n", match.index);
      const line = content.slice(
        lineStart,
        lineEnd === -1 ? undefined : lineEnd
      );
      if (line.includes("baseline:allow-unscoped")) {
        continue;
      }

      const beforeMatch = content.slice(0, match.index);
      const lineNum = beforeMatch.split("\n").length;

      const windowStart = Math.max(lineNum - 1 - windowBefore, 0);
      const windowEnd = Math.min(lineNum + windowAfter, lines.length);
      const window = lines.slice(windowStart, windowEnd).join("\n");

      if (!window.includes("organizationId")) {
        violations.push(
          `${file}:${lineNum} — .${operation}(${tableName}) missing organizationId`
        );
      }
    }
  }

  return violations;
}

describe("org-scoped queries", () => {
  // Large window: org validation often happens 30+ lines before the query
  // in server actions (session check → org lookup → business logic → query)

  // Window sizes are generous because server actions validate org ownership
  // at the top of the function, then have many lines of business logic
  // before the actual query.

  test("UPDATE queries on org-scoped tables include organizationId", () => {
    const violations = findMissingScopeViolations("update", 80, 15);
    expect(violations, violations.join("\n")).toEqual([]);
  });

  test("DELETE queries on org-scoped tables include organizationId", () => {
    const violations = findMissingScopeViolations("delete", 80, 15);
    expect(violations, violations.join("\n")).toEqual([]);
  });

  test("SELECT queries on org-scoped tables include organizationId", () => {
    const violations = findMissingScopeViolations("from", 80, 25);
    expect(violations, violations.join("\n")).toEqual([]);
  });
});

// ─────────────────────────────────────────────────────────
// Every table is in baseline/org-tables.ts, and the Grit rules match it
// ─────────────────────────────────────────────────────────

const SCHEMA_FILES = findFiles("packages/db/src/schema/*.ts");

/** Schema export name → its column names, for every exported pgTable. */
async function loadSchemaTables(): Promise<Map<string, string[]>> {
  const tables = new Map<string, string[]>();
  for (const file of SCHEMA_FILES) {
    const exports: Record<string, unknown> = await import(resolve(ROOT, file));
    for (const [name, value] of Object.entries(exports)) {
      // The columns that drizzle-orm's getTableColumns() returns, or undefined
      // for an export that isn't a table.
      const columns = (value as Record<symbol, object> | null)?.[
        Symbol.for("drizzle:Columns")
      ];
      if (columns) {
        tables.set(name, Object.keys(columns));
      }
    }
  }
  return tables;
}

/** The names in each `$<variable> <: or { `a`, `b` }` list of a Grit rule. */
function gritTableLists(file: string, variable: string): string[][] {
  const list = new RegExp(`\\$${variable} <: or \\{([^}]*)\\}`, "g");
  return [...readFile(file).matchAll(list)].map((match) =>
    [...match[1].matchAll(/`(\w+)`/g)].map(([, name]) => name).sort()
  );
}

describe("organization table list", () => {
  test("every pgTable is in exactly one list of org-tables.ts", async () => {
    const declared = SCHEMA_FILES.flatMap((file) => [
      ...readFile(file).matchAll(/\bpgTable\(/g),
    ]).length;
    const tables = await loadSchemaTables();
    expect(tables.size, "a pgTable isn't exported from its schema file").toBe(
      declared
    );

    const listed = [
      ...orgScoped,
      ...Object.keys(child),
      ...Object.keys(global),
    ].sort();
    expect(
      listed,
      "Add each schema table to orgScoped, child or global in baseline/org-tables.ts, and remove names that aren't tables."
    ).toEqual([...tables.keys()].sort());
  });

  test("orgScoped is the tables with an organizationId column", async () => {
    const tables = await loadSchemaTables();
    const withColumn = [...tables]
      .filter(([, columns]) => columns.includes("organizationId"))
      .map(([name]) => name);
    expect([...orgScoped].sort()).toEqual(withColumn.sort());
  });

  test("each child's parent is an org-scoped table", () => {
    const wrong = Object.entries(child).filter(
      ([, parent]) => !ORG_SCOPED_TABLES.has(parent)
    );
    expect(wrong).toEqual([]);
  });

  test("tenantOwned is the tables with a tenantId column", async () => {
    const tables = await loadSchemaTables();
    const withColumn = [...tables]
      .filter(([, columns]) => columns.includes("tenantId"))
      .map(([name]) => name);
    expect(
      [...tenantOwned].sort(),
      "Add the table to tenantOwned in baseline/org-tables.ts, or remove it."
    ).toEqual(withColumn.sort());
  });

  test("throughTenantRow lists tables without a tenantId column, each under a tenant table", async () => {
    const tables = await loadSchemaTables();
    const tenantTables = new Set<string>([
      ...tenantOwned,
      ...Object.keys(throughTenantRow),
    ]);
    const wrong = Object.entries(throughTenantRow).filter(
      ([name, parent]) =>
        !tables.has(name) ||
        tables.get(name)?.includes("tenantId") ||
        !tenantTables.has(parent)
    );
    expect(wrong).toEqual([]);
  });

  test("the Grit rules carry the same table names", () => {
    const rules = findFiles("baseline/org-scoped-*.grit");
    expect(rules.length).toBeGreaterThan(0);
    for (const rule of rules) {
      const lists = gritTableLists(rule, "table");
      expect(lists.length, `${rule} has no $table list`).toBeGreaterThan(0);
      for (const list of lists) {
        expect(list, `${rule} differs from orgScoped`).toEqual(
          [...orgScoped].sort()
        );
      }
    }
    expect(
      gritTableLists("baseline/org-scoped-query.grit", "child"),
      "org-scoped-query.grit differs from the keys of child"
    ).toEqual([Object.keys(child).sort()]);
  });
});

// ─────────────────────────────────────────────────────────
// Queries without a WHERE
// ─────────────────────────────────────────────────────────

// Grit matches what a chain contains, not what it lacks, so a query that never
// calls .where() is found with the TypeScript parser.

/**
 * Queries that may have no `.where()` in their chain, each with the reason.
 * One entry allows one query.
 */
const NO_WHERE_EXCEPTIONS: { query: string; reason: string }[] = [
  {
    query: "apps/api/src/workers/audit-log-cleanup.ts from(auditLog)",
    reason:
      "lists the organizations that have audit logs; each delete is scoped to one of them",
  },
  {
    query: "packages/db/src/repositories/address-review.ts from(messageSend)",
    reason:
      "an optional join splits the chain; the statement after it adds the organizationId WHERE",
  },
];

type NoWhereQuery = { query: string; line: number };

/** The identifier a call chain starts from: `q` in `q.leftJoin(…).where(…)`. */
function chainRoot(node: ts.Expression): string | null {
  let current = node;
  while (
    ts.isCallExpression(current) ||
    ts.isPropertyAccessExpression(current)
  ) {
    current = current.expression;
  }
  return ts.isIdentifier(current) ? current.text : null;
}

/**
 * Local name → table name, for every table the file imports, with
 * `import { t }` or with `const { t } = await import(…)`.
 */
function importedTables(source: ts.SourceFile): Map<string, string> {
  const tables = new Map<string, string>();
  const add = (local: ts.Node, imported: ts.Node) => {
    const table = imported.getText(source);
    if (ORG_SCOPED_TABLES.has(table) || Object.hasOwn(child, table)) {
      tables.set(local.getText(source), table);
    }
  };
  const visit = (node: ts.Node) => {
    if (ts.isImportSpecifier(node)) {
      add(node.name, node.propertyName ?? node.name);
    }
    if (
      ts.isVariableDeclaration(node) &&
      ts.isObjectBindingPattern(node.name) &&
      node.initializer &&
      /^await import\(/.test(node.initializer.getText(source))
    ) {
      for (const element of node.name.elements) {
        add(element.name, element.propertyName ?? element.name);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return tables;
}

/**
 * True when the function around a `$dynamic()` chain calls `.where()` on the
 * chain's variable, or on a variable made from it.
 */
function whereAddedLater(chain: ts.Expression): boolean {
  let scope: ts.Node = chain;
  while (!(ts.isFunctionLike(scope) || ts.isSourceFile(scope))) {
    scope = scope.parent;
  }
  const names = new Set<string>();
  let found = false;
  const mentions = (node: ts.Node): boolean =>
    node === chain ||
    (ts.isIdentifier(node) && names.has(node.text)) ||
    (ts.forEachChild(node, mentions) ?? false);
  const visit = (node: ts.Node) => {
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.initializer &&
      mentions(node.initializer)
    ) {
      names.add(node.name.text);
    }
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === "where"
    ) {
      const root = chainRoot(node.expression);
      found ||= root !== null && names.has(root);
    }
    ts.forEachChild(node, visit);
  };
  visit(scope);
  return found;
}

/**
 * `.from(t)`, `.update(t)` and `.delete(t)` chains that never call `.where()`,
 * on an org-scoped table, or for updates and deletes also on a child table.
 */
function findQueriesWithoutWhere(file: string, content: string) {
  const source = ts.createSourceFile(
    file,
    content,
    ts.ScriptTarget.Latest,
    true
  );
  const tables = importedTables(source);
  const queries: NoWhereQuery[] = [];

  const check = (call: ts.CallExpression) => {
    const [argument] = call.arguments;
    if (
      !(
        ts.isPropertyAccessExpression(call.expression) &&
        argument &&
        ts.isIdentifier(argument)
      )
    ) {
      return;
    }
    const operation = call.expression.name.text;
    const table = tables.get(argument.text);
    if (!(table && ["from", "update", "delete"].includes(operation))) {
      return;
    }
    if (operation === "from" && !ORG_SCOPED_TABLES.has(table)) {
      return;
    }

    const methods: string[] = [];
    let chain: ts.Expression = call;
    while (
      ts.isPropertyAccessExpression(chain.parent) &&
      ts.isCallExpression(chain.parent.parent)
    ) {
      methods.push(chain.parent.name.text);
      chain = chain.parent.parent;
    }
    if (
      methods.includes("where") ||
      (methods.includes("$dynamic") && whereAddedLater(chain))
    ) {
      return;
    }
    const at = call.expression.name.getStart(source);
    queries.push({
      query: `${file} ${operation}(${table})`,
      line: source.getLineAndCharacterOfPosition(at).line + 1,
    });
  };

  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node)) {
      check(node);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return queries;
}

describe("queries without a WHERE", () => {
  const find = (body: string) =>
    findQueriesWithoutWhere(
      "sample.ts",
      `import { contact, contact as people, contactTopic, user } from "@wraps/db";\n${body}`
    ).map(({ query }) => query);

  test.each([
    ["select", "await db.select().from(contact);"],
    ["select with a limit", "await db.select().from(contact).limit(10);"],
    [
      "select with a join",
      "await db.select().from(contact).innerJoin(user, on);",
    ],
    ["renamed import", "await db.select().from(people);"],
    [
      "dynamic import",
      'const { topic: topics } = await import("@wraps/db"); await db.delete(topics);',
    ],
    ["update", "await tx.update(contact).set({ status });"],
    ["delete", "await db.delete(contact);"],
    ["update of a child", "await db.update(contactTopic).set({ status });"],
    ["delete of a child", "await db.delete(contactTopic).returning();"],
    [
      "$dynamic() without a where",
      "function f() { const q = db.select().from(contact).$dynamic(); return q.limit(1); }",
    ],
    [
      "$dynamic() with a where in another function",
      "function f() { const q = db.select().from(contact).$dynamic(); return q; } function g(q) { return q.where(x); }",
    ],
  ])("finds: %s", (_name, body) => {
    expect(find(body)).toHaveLength(1);
  });

  test.each([
    ["select with a where", "await db.select().from(contact).where(x);"],
    [
      "select with a join and a where",
      "await db.select().from(contact).innerJoin(user, on).where(x).limit(1);",
    ],
    [
      "$dynamic() with a where in the same function",
      "function f() { const q = db.select().from(contact).$dynamic(); const j = y ? q.leftJoin(user, on) : q; return j.where(x); }",
    ],
    ["read of a child", "await db.select().from(contactTopic);"],
    ["table without an organization", "await db.delete(user);"],
    ["a name that isn't a table", "seen.delete(topic); Array.from(segment);"],
  ])("allows: %s", (_name, body) => {
    expect(find(body)).toEqual([]);
  });

  test("every query on an organization's table has a where", () => {
    const files = findFiles("{apps,packages}/*/src/**/*.{ts,tsx}").filter(
      (f) => !(f.includes("__tests__") || f.includes(".test."))
    );
    expect(files.length).toBeGreaterThan(0);

    const allowed = NO_WHERE_EXCEPTIONS.map(({ query }) => query);
    const violations: string[] = [];
    for (const file of files) {
      const content = readFile(file);
      if (!/\.(?:from|update|delete)\(/.test(content)) {
        continue;
      }
      for (const { query, line } of findQueriesWithoutWhere(file, content)) {
        const exception = allowed.indexOf(query);
        if (exception === -1) {
          violations.push(`${query} at line ${line}`);
        } else {
          allowed.splice(exception, 1);
        }
      }
    }
    expect(
      violations,
      "Add a .where() that names organizationId (or, for a child table, limits the parent), or an entry in NO_WHERE_EXCEPTIONS with the reason."
    ).toEqual([]);
    expect(allowed, "Remove these entries from NO_WHERE_EXCEPTIONS.").toEqual(
      []
    );
  });
});

// ─────────────────────────────────────────────────────────
// Direct queries on tenant tables
// ─────────────────────────────────────────────────────────

// Outside packages/db, a tenant table is reached through a function in
// packages/db/src/repositories that takes a TenantScope. A file in
// DIRECT_QUERY_FILES still queries one directly. Each change that moves queries
// lowers a number or removes an entry. This test fails when a file has more
// direct queries than its number, and also when it has fewer, so the list
// can only shrink.
//
// Not counted: a table chosen at run time or held in a variable, as in
// `db.select().from(table)` in apps/api/src/lib/activation-tracking.ts, a
// relation loaded with `with:` from another table, and raw SQL.

const TENANT_TABLES = new Set<string>([
  ...tenantOwned,
  ...Object.keys(throughTenantRow),
]);

/** File → number of direct queries on a tenant table that it still has. */
const DIRECT_QUERY_FILES: Record<string, number> = {
  "apps/api/src/(ee)/lib/workflow-limit.ts": 2,
  "apps/api/src/(ee)/services/workflow-scheduler.ts": 1,
  "apps/api/src/(ee)/workers/workflow-reaper.ts": 2,
  "apps/api/src/services/contact-limits.ts": 1,
  "apps/api/src/workers/broadcast-reaper.ts": 1,
  "apps/api/src/workers/message-send-cleanup.ts": 3,
  "apps/web/src/actions/(ee)/workflow-readiness.ts": 1,
  "apps/web/src/actions/(ee)/workflows.ts": 25,
  "apps/web/src/actions/address-detail.ts": 1,
  "apps/web/src/actions/contacts-analytics.ts": 12,
  "apps/web/src/actions/contacts-topics.ts": 3,
  "apps/web/src/actions/export.ts": 3,
  "apps/web/src/actions/import-contacts.ts": 5,
  "apps/web/src/actions/members.ts": 1,
  "apps/web/src/actions/search.ts": 5,
  "apps/web/src/actions/segments.ts": 3,
  "apps/web/src/actions/topics.ts": 12,
  "apps/web/src/app/(dashboard)/[orgSlug]/(ee)/automations/[workflowId]/page.tsx": 2,
  "apps/web/src/app/(dashboard)/[orgSlug]/page.tsx": 3,
  "apps/web/src/app/(dashboard)/[orgSlug]/topics/actions.ts": 1,
  "apps/web/src/app/api/[orgSlug]/(ee)/workflows/ai/generate/route.ts": 3,
  "apps/web/src/app/api/[orgSlug]/emails/templates/[id]/send-test/route.ts": 1,
  "apps/web/src/app/api/[orgSlug]/emails/templates/route.ts": 2,
  "apps/web/src/lib/activation-tracking.ts": 3,
  "apps/web/src/lib/plan-limits/index.ts": 2,
  "apps/web/src/lib/setup-status.ts": 3,
};

const DIRECT_QUERY_METHODS = new Set([
  "from",
  "update",
  "insert",
  "delete",
  "innerJoin",
  "leftJoin",
  "rightJoin",
  "fullJoin",
  "crossJoin",
  "$count",
]);

// A file without one of these can't hold a direct query, so it isn't parsed.
const DIRECT_QUERY_HINT =
  /\.(?:from|update|insert|delete|innerJoin|leftJoin|rightJoin|fullJoin|crossJoin|\$count)\(|\.query\b/;

type DirectQuery = { table: string; line: number };

/**
 * Calls of `from`, `update`, `insert`, `delete`, `$count` or a join whose first
 * argument is an imported tenant table (or `<namespace>.<table>` for `import * as
 * <namespace>`), and `<anything>.query.<table>.findFirst` or `.findMany`. The
 * second form needs no import, so it is matched by the property names alone.
 */
function findDirectQueries(file: string, content: string): DirectQuery[] {
  const source = ts.createSourceFile(
    file,
    content,
    ts.ScriptTarget.Latest,
    true
  );
  const tables = importedTables(source);
  const namespaces = new Set<string>();
  for (const statement of source.statements) {
    const bindings = ts.isImportDeclaration(statement)
      ? statement.importClause?.namedBindings
      : undefined;
    if (bindings && ts.isNamespaceImport(bindings)) {
      namespaces.add(bindings.name.text);
    }
  }
  const tableOf = (argument: ts.Expression | undefined) => {
    if (argument && ts.isIdentifier(argument)) {
      return tables.get(argument.text);
    }
    if (
      argument &&
      ts.isPropertyAccessExpression(argument) &&
      ts.isIdentifier(argument.expression) &&
      namespaces.has(argument.expression.text)
    ) {
      return argument.name.text;
    }
  };
  const queries: DirectQuery[] = [];
  const add = (at: ts.Node, table: string) =>
    queries.push({
      table,
      line: source.getLineAndCharacterOfPosition(at.getStart(source)).line + 1,
    });

  const visit = (node: ts.Node) => {
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      DIRECT_QUERY_METHODS.has(node.expression.name.text)
    ) {
      const table = tableOf(node.arguments[0]);
      if (table && TENANT_TABLES.has(table)) {
        add(node.expression.name, table);
      }
    }
    if (
      ts.isPropertyAccessExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === "query" &&
      TENANT_TABLES.has(node.name.text) &&
      ts.isPropertyAccessExpression(node.parent) &&
      ["findFirst", "findMany"].includes(node.parent.name.text)
    ) {
      add(node.name, node.name.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return queries;
}

describe("direct queries on tenant tables", () => {
  const find = (
    body: string,
    imports = 'import { contact, contact as people, contactTopic, topic, user } from "@wraps/db";\n'
  ) => findDirectQueries("sample.ts", imports + body).map(({ table }) => table);

  test.each([
    ["select", "await db.select().from(contact).where(x);", ["contact"]],
    ["renamed import", "await db.select().from(people);", ["contact"]],
    [
      "dynamic import",
      'const { topic: topics } = await import("@wraps/db"); await db.delete(topics);',
      ["topic"],
    ],
    ["insert", "await db.insert(contactTopic).values(row);", ["contactTopic"]],
    [
      "join",
      "await db.select().from(user).innerJoin(contact, on);",
      ["contact"],
    ],
    [
      "two queries in one statement",
      "await db.select().from(contact).leftJoin(topic, on);",
      ["topic", "contact"],
    ],
    ["db.query", "await db.query.contact.findFirst({ where });", ["contact"]],
    ["$count", "await db.$count(contact, x);", ["contact"]],
  ])("finds: %s", (_name, body, tables) => {
    expect(find(body)).toEqual(tables);
  });

  test("finds a table of a namespace import", () => {
    const imports = 'import * as schema from "@wraps/db";\n';
    expect(find("await db.select().from(schema.contact);", imports)).toEqual([
      "contact",
    ]);
    expect(find("await db.$count(schema.topic, x);", imports)).toEqual([
      "topic",
    ]);
  });

  test("finds db.query in a file that imports no table", () => {
    expect(find("await tx.query.workflow.findMany();", "")).toEqual([
      "workflow",
    ]);
  });

  test.each([
    ["another table", "await db.select().from(user);"],
    ["a repository call", "await listContacts(scope, { limit: 10 });"],
    ["a string", 'const sql = "select * from contact"; log("from(contact)");'],
    ["a request parameter", "const id = ctx.query.topic;"],
    [
      "a property of something that isn't an import",
      "seen.delete(row.contact);",
    ],
  ])("allows: %s", (_name, body) => {
    expect(find(body)).toEqual([]);
  });

  test("allows Map and Array calls that name a table when nothing is imported", () => {
    expect(find("seen.delete(topic); Array.from(segment);", "")).toEqual([]);
  });

  test("DIRECT_QUERY_FILES lists the files that still have direct queries, with their numbers", () => {
    const files = findFiles("{apps,packages}/*/src/**/*.{ts,tsx}").filter(
      (f) =>
        !(
          f.startsWith("packages/db/") ||
          f.includes("__tests__") ||
          f.includes(".test.")
        )
    );
    expect(files.length).toBeGreaterThan(0);

    const counts = new Map<string, DirectQuery[]>();
    for (const file of files) {
      const content = readFile(file);
      if (!DIRECT_QUERY_HINT.test(content)) {
        continue;
      }
      const queries = findDirectQueries(file, content);
      if (queries.length > 0) {
        counts.set(file, queries);
      }
    }

    const problems: string[] = [];
    for (const [file, queries] of [...counts].sort()) {
      const listed = DIRECT_QUERY_FILES[file] ?? 0;
      const where = queries
        .map((q) => `${q.table} at line ${q.line}`)
        .join(", ");
      if (queries.length > listed) {
        problems.push(
          `${file} has ${queries.length} direct queries on tenant tables (${where}), and DIRECT_QUERY_FILES in baseline/architecture.test.ts allows ${listed}. Query the table through a function in packages/db/src/repositories (packages/db/CLAUDE.md, rule 3). If you only moved this file, move its entry.`
        );
      } else if (queries.length < listed) {
        problems.push(
          `${file} has ${queries.length} direct queries on tenant tables, and DIRECT_QUERY_FILES in baseline/architecture.test.ts says ${listed}. Change the number to ${queries.length}.`
        );
      }
    }
    for (const file of Object.keys(DIRECT_QUERY_FILES)) {
      if (!counts.has(file)) {
        problems.push(
          existsSync(resolve(ROOT, file))
            ? `${file} has no direct queries. Remove its entry from DIRECT_QUERY_FILES in baseline/architecture.test.ts.`
            : `${file} doesn't exist. Remove its entry from DIRECT_QUERY_FILES in baseline/architecture.test.ts.`
        );
      }
    }
    expect(problems, problems.join("\n")).toEqual([]);
  });
});

// ─────────────────────────────────────────────────────────
// Test 4: No private env vars in client components
// (baseline.toml can't handle this: Rust regex lacks lookahead for NEXT_PUBLIC_)
// ─────────────────────────────────────────────────────────

describe("client components do not access private env vars", () => {
  test("no process.env access to non-NEXT_PUBLIC_ vars in 'use client' files", () => {
    const clientFiles = findFiles("apps/web/src/**/*.{ts,tsx}").filter(
      (f) => !(f.includes("__tests__") || f.includes(".test."))
    );

    const violations: string[] = [];

    for (const file of clientFiles) {
      const content = readFile(file);

      // Only check client components
      if (
        !(
          content.startsWith('"use client"') ||
          content.startsWith("'use client'")
        )
      ) {
        continue;
      }

      const lines = content.split("\n");
      const envRegex = /process\.env\.([A-Z_]+)/g;
      let backticksSoFar = 0;

      for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        // The backticks on the lines before this one (comment lines too), counted
        // as we go: re-joining and re-scanning lines 0..i for every line took
        // 12-23 s on the web app's files, quadratic in each file's length.
        const backticksBefore = backticksSoFar;
        backticksSoFar += countBackticks(line);

        // Skip comments
        const trimmed = line.trim();
        if (trimmed.startsWith("//") || trimmed.startsWith("*")) {
          continue;
        }

        // Skip lines inside template literals (code examples in UI)
        if (backticksBefore % 2 === 1) {
          continue;
        }

        envRegex.lastIndex = 0;

        for (const match of line.matchAll(envRegex)) {
          const varName = match[1];
          // NEXT_PUBLIC_ vars are inlined by Next.js at build time — safe
          if (varName.startsWith("NEXT_PUBLIC_")) {
            continue;
          }
          // NODE_ENV is always available
          if (varName === "NODE_ENV") {
            continue;
          }

          violations.push(
            `${file}:${i + 1} — client component accesses private env var: process.env.${varName}`
          );
        }
      }
    }

    expect(violations, violations.join("\n")).toEqual([]);
  });
});

// ─────────────────────────────────────────────────────────
// Test 7: No @tanstack/react-form in server components
// (baseline.toml can't handle this: file_not_contains only supports one string,
//  but files use both "use client" and 'use client')
// ─────────────────────────────────────────────────────────

describe("no client-only imports in server components", () => {
  test("@tanstack/react-form must only be imported in 'use client' files", () => {
    const files = findFiles("apps/web/src/**/*.{ts,tsx}").filter(
      (f) =>
        !(
          f.includes("__tests__") ||
          f.includes(".test.") ||
          f.includes("/lib/forms/")
        )
    );

    const violations: string[] = [];

    for (const file of files) {
      const content = readFile(file);
      if (!content.includes("@tanstack/react-form")) {
        continue;
      }

      const isClient =
        content.startsWith('"use client"') ||
        content.startsWith("'use client'");

      if (!isClient) {
        // Check if it's a pure type import or the server-safe nextjs subpath
        const lines = content.split("\n");
        const hasClientOnlyImport = lines.some(
          (line) =>
            line.includes("@tanstack/react-form") &&
            !line.includes("@tanstack/react-form-nextjs") &&
            !line.includes("@tanstack/react-form/nextjs") &&
            !line.trim().startsWith("//") &&
            !line.includes("import type")
        );

        if (hasClientOnlyImport) {
          violations.push(
            `${file} — imports @tanstack/react-form but is not a 'use client' component`
          );
        }
      }
    }

    expect(violations, violations.join("\n")).toEqual([]);
  });
});

// ─────────────────────────────────────────────────────────
// Test 8: No redirect() inside try/catch
// (baseline.toml can't handle this: needs brace-depth tracking)
// ─────────────────────────────────────────────────────────

describe("no redirect() inside try/catch", () => {
  test("Next.js redirect() must not be called inside try blocks", () => {
    const files = findFiles("apps/web/src/**/*.{ts,tsx}").filter(
      (f) => !(f.includes("__tests__") || f.includes(".test."))
    );

    const violations: string[] = [];

    for (const file of files) {
      const content = readFile(file);

      // Only check files that import redirect from next/navigation
      if (!content.includes('from "next/navigation"')) {
        continue;
      }
      if (!(content.includes("redirect(") || content.includes("redirect,"))) {
        continue;
      }

      // Simple brace-depth tracker: find try blocks and check for redirect inside
      const lines = content.split("\n");
      let inTryBlock = false;
      let tryDepth = 0;
      let braceDepth = 0;

      for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const trimmed = line.trim();

        // Skip comments
        if (trimmed.startsWith("//") || trimmed.startsWith("*")) {
          continue;
        }

        // Detect try block start
        if (/\btry\s*\{/.test(line)) {
          inTryBlock = true;
          tryDepth = braceDepth;
        }

        // Track brace depth
        for (const char of line) {
          if (char === "{") {
            braceDepth++;
          }
          if (char === "}") {
            braceDepth--;
            // Exiting the try block
            if (inTryBlock && braceDepth === tryDepth) {
              inTryBlock = false;
            }
          }
        }

        // Check for redirect() inside try block
        if (inTryBlock && /\bredirect\(/.test(line)) {
          violations.push(
            `${file}:${i + 1} — redirect() inside try/catch (redirect throws internally and will be swallowed)`
          );
        }
      }
    }

    expect(violations, violations.join("\n")).toEqual([]);
  });
});

// ─────────────────────────────────────────────────────────
// Test 9: No console.log in web app
// (baseline.toml can't handle this: needs template literal awareness)
// ─────────────────────────────────────────────────────────

describe("no console.log in web app", () => {
  test("no console.log calls in web app", () => {
    const files = findFiles("apps/web/src/**/*.{ts,tsx}").filter(
      (f) => !(f.includes("__tests__") || f.includes(".test."))
    );

    const violations: string[] = [];
    const consoleLogRegex = /console\.log\(/g;

    for (const file of files) {
      const content = readFile(file);
      const lines = content.split("\n");
      let backticksSoFar = 0;

      for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        // The backticks on the lines before this one (comment lines too), counted
        // as we go: re-joining and re-scanning lines 0..i for every line took
        // 12-23 s on the web app's files, quadratic in each file's length.
        const backticksBefore = backticksSoFar;
        backticksSoFar += countBackticks(line);
        const trimmed = line.trim();

        // Skip comments
        if (trimmed.startsWith("//") || trimmed.startsWith("*")) {
          continue;
        }

        // Skip lines inside template literals (code examples in UI)
        if (backticksBefore % 2 === 1) {
          continue;
        }

        // Skip lines with escape hatch
        if (line.includes("baseline:allow-console")) {
          continue;
        }

        consoleLogRegex.lastIndex = 0;
        if (consoleLogRegex.test(line)) {
          violations.push(`${file}:${i + 1} — console.log() call`);
        }
      }
    }

    expect(violations, violations.join("\n")).toEqual([]);
  });
});

// ─────────────────────────────────────────────────────────
// Test: Icon buttons must have aria-label or sr-only
// ─────────────────────────────────────────────────────────

describe("icon buttons have accessible labels", () => {
  test('size="icon" buttons must have aria-label or sr-only', () => {
    const files = findFiles("apps/web/src/**/*.tsx").filter(
      (f) => !(f.includes("__tests__") || f.includes(".test."))
    );

    const violations: string[] = [];

    for (const file of files) {
      const content = readFile(file);
      if (!content.includes('size="icon"')) {
        continue;
      }

      const lines = content.split("\n");

      for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        if (!line.includes('size="icon"')) {
          continue;
        }

        // Walk backwards to find the opening <Button or <button
        let elementStart = i;
        for (let j = i; j >= Math.max(0, i - 15); j--) {
          if (/<(?:Button|button)\b/.test(lines[j])) {
            elementStart = j;
            break;
          }
        }

        // Walk forward to find the closing </Button>, </button>, or self-closing />
        let elementEnd = i;
        for (let j = i; j < Math.min(lines.length, i + 15); j++) {
          if (
            lines[j].includes("</Button>") ||
            lines[j].includes("</button>") ||
            (lines[j].includes("/>") && !lines[j].includes("<"))
          ) {
            elementEnd = j;
            break;
          }
        }

        const elementBlock = lines
          .slice(elementStart, elementEnd + 1)
          .join("\n");

        const hasAriaLabel = elementBlock.includes("aria-label");
        const hasSrOnly = elementBlock.includes("sr-only");
        const hasEscapeHatch = elementBlock.includes(
          "baseline:allow-no-aria-label"
        );

        if (!(hasAriaLabel || hasSrOnly || hasEscapeHatch)) {
          violations.push(
            `${file}:${elementStart + 1} — size="icon" button missing aria-label or sr-only`
          );
        }
      }
    }

    expect(violations, violations.join("\n")).toEqual([]);
  });
});

// ─────────────────────────────────────────────────────────
// Test: CardContent must not re-add top padding
// ─────────────────────────────────────────────────────────

describe("cards do not stack top padding", () => {
  test("CardContent in a headerless Card must not add pt-*", () => {
    const files = [
      ...findFiles("apps/web/src/**/*.tsx"),
      ...findFiles("apps/website/src/**/*.tsx"),
      ...findFiles("packages/ui/src/**/*.tsx"),
      ...findFiles("packages/console/src/**/*.tsx"),
    ].filter((f) => !(f.includes("__tests__") || f.includes(".test.")));

    const violations: string[] = [];

    for (const file of files) {
      const content = readFile(file);
      if (!content.includes("<CardContent")) {
        continue;
      }

      const lines = content.split("\n");

      for (let i = 0; i < lines.length; i++) {
        if (!lines[i].includes("<CardContent")) {
          continue;
        }

        // The whole opening tag, which may wrap over a few lines.
        let tag = "";
        for (let j = i; j < Math.min(lines.length, i + 6); j++) {
          tag += lines[j];
          if (lines[j].includes(">")) {
            break;
          }
        }

        const classes =
          /className="([^"]*)"/.exec(tag)?.[1]?.split(/\s+/) ?? [];
        const addsTop = classes.some((c) => /(^|:)pt-\d/.test(c));
        const addsBottom = classes.some((c) => /(^|:)(pb|py)-\d/.test(c));

        if (!addsTop || addsBottom) {
          continue;
        }

        // A CardHeader between the opening <Card> and here means the gap is
        // Card's own `gap-6`, not the doubled py-6 this rule is about.
        let cardStart = i;
        for (let j = i; j >= Math.max(0, i - 60); j--) {
          if (/<Card(?![A-Za-z])/.test(lines[j])) {
            cardStart = j;
            break;
          }
        }
        const cardBlock = lines.slice(cardStart, i).join("\n");
        if (cardBlock.includes("<CardHeader")) {
          continue;
        }

        if (tag.includes("baseline:allow-card-padding")) {
          continue;
        }

        violations.push(
          `${file}:${i + 1} — Card already has py-6; CardContent pt-* doubles the top and leaves the bottom short. Drop it, or use CardHeader + CardAction for a title-and-button row.`
        );
      }
    }

    expect(violations, violations.join("\n")).toEqual([]);
  });
});

// ─────────────────────────────────────────────────────────
// Test: No Unicode ellipsis — use three dots instead
// ─────────────────────────────────────────────────────────

describe("typography: use three dots not Unicode ellipsis", () => {
  test("user-facing strings must use ... not \u2026 (U+2026)", () => {
    const files = findFiles("apps/web/src/**/*.tsx").filter(
      (f) => !(f.includes("__tests__") || f.includes(".test."))
    );

    const violations: string[] = [];

    for (const file of files) {
      const content = readFile(file);
      const lines = content.split("\n");

      for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const trimmed = line.trim();
        if (trimmed.startsWith("//") || trimmed.startsWith("*")) {
          continue;
        }

        if (line.includes("\u2026")) {
          violations.push(
            `${file}:${i + 1} — contains \u2026 (U+2026), use ... instead`
          );
        }
      }
    }

    expect(violations, violations.join("\n")).toEqual([]);
  });
});

function getCLICommandFiles(): string[] {
  return findFiles("packages/cli/src/commands/**/*.ts").filter(
    (f) => !(f.includes("__tests__") || f.includes(".test."))
  );
}

// ─────────────────────────────────────────────────────────
// Test 12: No metadata save before deployment completes
// (baseline.toml can't handle this: needs ordering semantics within function)
// ─────────────────────────────────────────────────────────

describe("metadata save order", () => {
  test("saveConnectionMetadata must not appear before deployment calls in same function", () => {
    const files = getCLICommandFiles();
    const violations: string[] = [];

    const saveRegex = /saveConnectionMetadata\s*\(/g;
    const deployRegex =
      /stack\.up\s*\(|deployEmailStack\s*\(|deploySmsStack\s*\(|deployCdnStack\s*\(/g;

    for (const file of files) {
      const content = readFile(file);

      // Only check files that have both save and deploy
      if (
        !(
          content.includes("saveConnectionMetadata") &&
          (content.includes("stack.up") ||
            content.includes("deployEmailStack") ||
            content.includes("deploySmsStack") ||
            content.includes("deployCdnStack"))
        )
      ) {
        continue;
      }

      const lines = content.split("\n");

      // Find all save and deploy line numbers
      const saveLines: number[] = [];
      const deployLines: number[] = [];

      for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        if (line.includes("baseline:allow-early-save")) {
          continue;
        }

        saveRegex.lastIndex = 0;
        deployRegex.lastIndex = 0;

        if (saveRegex.test(line)) {
          saveLines.push(i + 1);
        }
        if (deployRegex.test(line)) {
          deployLines.push(i + 1);
        }
      }

      if (saveLines.length === 0 || deployLines.length === 0) {
        continue;
      }

      // Check if any save appears before the first deploy
      const firstDeploy = Math.min(...deployLines);
      for (const saveLine of saveLines) {
        if (saveLine < firstDeploy) {
          violations.push(
            `${file}:${saveLine} — saveConnectionMetadata before deployment at line ${firstDeploy}`
          );
        }
      }
    }

    // Ratchet: 0 expected violations.
    expect(violations, violations.join("\n")).toEqual([]);
  });
});

// ─────────────────────────────────────────────────────────
// Test 13: No duplicate infrastructure helper functions
// (baseline.toml can't handle this: cross-file uniqueness check)
// ─────────────────────────────────────────────────────────

describe("no duplicate infrastructure helpers", () => {
  test("resource-check functions must not be duplicated across files", () => {
    const files = findFiles("packages/cli/src/infrastructure/**/*.ts").filter(
      (f) => !(f.includes("__tests__") || f.includes(".test."))
    );

    // Track function declarations
    const functionLocations: Record<string, string[]> = {};
    const funcDeclRegex =
      /(?:async\s+)?function\s+(roleExists|tableExists|sqsQueueExists|snsTopicExists|lambdaFunctionExists)\s*\(/g;

    for (const file of files) {
      const content = readFile(file);

      funcDeclRegex.lastIndex = 0;
      for (const match of content.matchAll(funcDeclRegex)) {
        const funcName = match[1];
        if (!functionLocations[funcName]) {
          functionLocations[funcName] = [];
        }
        functionLocations[funcName].push(file);
      }
    }

    const violations: string[] = [];
    for (const [funcName, locations] of Object.entries(functionLocations)) {
      if (locations.length > 1) {
        violations.push(`${funcName}() duplicated in: ${locations.join(", ")}`);
      }
    }

    // Ratchet: 0 — all helpers extracted to shared/resource-checks.ts.
    expect(violations, violations.join("\n")).toEqual([]);
  });
});

// ─────────────────────────────────────────────────────────
// Test 14: No duplicate verifyOrgAccess declarations
// ─────────────────────────────────────────────────────────

describe("no duplicate verifyOrgAccess", () => {
  test("verifyOrgAccess must not be declared outside shared module", () => {
    const files = findFiles("apps/web/src/actions/**/*.ts").filter(
      (f) =>
        !(
          f.includes("__tests__") ||
          f.includes(".test.") ||
          f.includes("/shared/")
        )
    );

    const violations: string[] = [];
    const funcRegex = /function\s+verifyOrgAccess\s*\(/g;

    for (const file of files) {
      const content = readFile(file);
      funcRegex.lastIndex = 0;
      if (funcRegex.test(content)) {
        violations.push(
          `${file} declares verifyOrgAccess locally (import from shared/verify-org-access instead)`
        );
      }
    }

    expect(violations, violations.join("\n")).toEqual([]);
  });
});

// ─────────────────────────────────────────────────────────
// Test 14b: Ratchet — raw verifyOrgAccess call sites outside shared/
// ─────────────────────────────────────────────────────────

describe("no raw verifyOrgAccess calls outside shared", () => {
  test("verifyOrgAccess call sites outside shared/ must not exceed the ratchet ceiling", () => {
    const files = findFiles("apps/web/src/actions/**/*.ts").filter(
      (f) =>
        !(
          f.includes("__tests__") ||
          f.includes(".test.") ||
          f.includes("/shared/")
        )
    );

    // Plans 026 + 037-043 moved server actions behind `orgAction`, which
    // calls `verifyOrgAccess` internally. A file that calls `verifyOrgAccess`
    // directly is hand-rolling the auth/permission skeleton `orgAction`
    // already provides — exactly the regression that landed in agents.ts on
    // 2026-07-10 (commit 4a90013e, agent mailboxes), after the 037-043
    // series was planned, while this ratchet sat unbuilt.
    //
    // Allowed today (ceiling = 8). Lower this when each is migrated to orgAction:
    //   agents.ts (5)          — NO follow-up plan yet; landed 2026-07-10 in 4a90013e,
    //                            after the 037-043 series, by copy-paste.
    //   api-keys.ts (1)        — NO follow-up plan; plan 033 (MERGED) did not migrate it.
    //   import-contacts.ts (1) — plan 025 (TODO) owns it.
    //   sso.ts (1)             — getExistingVerificationToken; plan 040 missed it.
    const RAW_VERIFY_ORG_ACCESS_CEILING = 8;

    const callRegex = /verifyOrgAccess\s*\(/g;
    const counts: Record<string, number> = {};
    let total = 0;

    for (const file of files) {
      const content = readFile(file);
      callRegex.lastIndex = 0;
      const matches = content.match(callRegex);
      if (matches && matches.length > 0) {
        counts[file] = matches.length;
        total += matches.length;
      }
    }

    const breakdown = Object.entries(counts)
      .map(([file, count]) => `  ${file}: ${count}`)
      .join("\n");

    expect(
      total,
      `Found ${total} raw verifyOrgAccess() call site(s) outside shared/ ` +
        `(ceiling is ${RAW_VERIFY_ORG_ACCESS_CEILING}):\n${breakdown}\n\n` +
        "New or grown call sites must use `orgAction` (apps/web/src/actions/shared/org-action.ts) " +
        "instead of hand-rolling verifyOrgAccess + checkPermission + audit boilerplate. " +
        "Never raise this ceiling to absorb a new site — migrate it, or add it to the " +
        "allowed-exceptions comment above with an owning plan if it is a pre-existing one. " +
        "Lower the ceiling (never raise it) when an exception above is migrated."
    ).toBeLessThanOrEqual(RAW_VERIFY_ORG_ACCESS_CEILING);
  });
});

// ─────────────────────────────────────────────────────────
// Test 15: No duplicate hash helpers
// ─────────────────────────────────────────────────────────

describe("no duplicate hash helpers", () => {
  test("hashEmail and hashPhone must not be declared outside shared module", () => {
    const files = findFiles("apps/web/src/actions/**/*.ts").filter(
      (f) =>
        !(
          f.includes("__tests__") ||
          f.includes(".test.") ||
          f.includes("/shared/")
        )
    );

    const violations: string[] = [];
    const hashRegex = /function\s+(hashEmail|hashPhone)\s*\(/g;

    for (const file of files) {
      const content = readFile(file);
      hashRegex.lastIndex = 0;
      for (const match of content.matchAll(hashRegex)) {
        violations.push(
          `${file} declares ${match[1]} locally (import from shared/hash instead)`
        );
      }
    }

    expect(violations, violations.join("\n")).toEqual([]);
  });
});

// ─────────────────────────────────────────────────────────
// Test 16: File size limits
// ─────────────────────────────────────────────────────────

describe("file size limits", () => {
  const LIMITS: Array<{ pattern: string; maxLines: number; label: string }> = [
    {
      pattern: "apps/web/src/actions/*.ts",
      maxLines: 1000,
      label: "action files",
    },
    {
      pattern: "apps/api/src/routes/**/*.ts",
      maxLines: 1500,
      label: "API route files",
    },
    {
      pattern: "apps/api/src/**/workers/**/*.ts",
      maxLines: 1000,
      label: "worker files",
    },
  ];

  for (const { pattern, maxLines, label } of LIMITS) {
    test(`${label} must not exceed ${maxLines} lines`, () => {
      const files = findFiles(pattern).filter(
        (f) => !(f.includes("__tests__") || f.includes(".test."))
      );

      const violations: string[] = [];

      for (const file of files) {
        const content = readFile(file);

        // Escape hatch: comment in first 5 lines
        const head = content.split("\n").slice(0, 5).join("\n");
        if (head.includes("// baseline:allow-large-file")) {
          continue;
        }

        const lineCount = content.split("\n").length;
        if (lineCount > maxLines) {
          violations.push(`${file} has ${lineCount} lines (max ${maxLines})`);
        }
      }

      expect(violations, violations.join("\n")).toEqual([]);
    });
  }
});

// ─────────────────────────────────────────────────────────
// Test: Plain <button> with only icon children must have aria-label
// (catches icon-only buttons that don't use size="icon")
// ─────────────────────────────────────────────────────────

describe("icon-only plain buttons have accessible labels", () => {
  test("plain <button> with only icon children must have aria-label or title", () => {
    const files = findFiles("apps/web/src/**/*.tsx").filter(
      (f) => !(f.includes("__tests__") || f.includes(".test."))
    );

    const violations: string[] = [];

    for (const file of files) {
      const content = readFile(file);
      if (!content.includes("<button")) {
        continue;
      }

      const lines = content.split("\n");

      for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        if (!/<button\b/.test(line)) {
          continue;
        }

        // Walk forward to find the closing </button>
        let elementEnd = -1;
        for (let j = i; j < Math.min(lines.length, i + 20); j++) {
          if (lines[j].includes("</button>")) {
            elementEnd = j;
            break;
          }
        }
        if (elementEnd === -1) {
          continue;
        }

        const elementBlock = lines.slice(i, elementEnd + 1).join("\n");

        // Skip if already has aria-label, title, or escape hatch
        if (
          elementBlock.includes("aria-label") ||
          elementBlock.includes("title=") ||
          elementBlock.includes("baseline:allow-no-label")
        ) {
          continue;
        }

        // Find where the opening tag ends, handling JSX expressions
        // that may contain > (arrow functions, comparisons).
        // Track {}-depth so we only match > at depth 0.
        const buttonIdx = elementBlock.indexOf("<button");
        if (buttonIdx === -1) {
          continue;
        }
        let depth = 0;
        let contentStart = -1;
        for (let c = buttonIdx + 7; c < elementBlock.length; c++) {
          const ch = elementBlock[c];
          if (ch === "{") {
            depth++;
          } else if (ch === "}") {
            depth--;
          } else if (ch === ">" && depth === 0) {
            contentStart = c + 1;
            break;
          }
        }
        if (contentStart === -1) {
          continue;
        }
        const closingIndex = elementBlock.lastIndexOf("</button>");
        if (closingIndex <= contentStart) {
          continue;
        }

        const innerContent = elementBlock.slice(contentStart, closingIndex);

        // Strip only self-closing JSX tags (icons like <X />, <Icon />)
        // and whitespace. If anything else remains (text, expressions, non-self-closing
        // elements), the button has content and is not icon-only.
        const textOnly = innerContent
          .replace(/<\w[^>]*\/>/g, "") // Remove self-closing tags only
          .replace(/\s+/g, "") // Remove whitespace
          .trim();

        if (textOnly.length === 0) {
          violations.push(
            `${file}:${i + 1} — icon-only <button> missing aria-label or title`
          );
        }
      }
    }

    expect(violations, violations.join("\n")).toEqual([]);
  });
});

// ─────────────────────────────────────────────────────────
// Test: Checkbox/radio inputs must have label association
// ─────────────────────────────────────────────────────────

describe("form inputs have labels", () => {
  test("checkbox and radio <input> must have id+label or aria-label", () => {
    const files = findFiles("apps/web/src/**/*.tsx").filter(
      (f) =>
        !(
          f.includes("__tests__") ||
          f.includes(".test.") ||
          f.includes("/ui/checkbox.tsx") ||
          f.includes("/ui/radio-group.tsx")
        )
    );

    const violations: string[] = [];

    for (const file of files) {
      const content = readFile(file);
      if (
        !(
          content.includes('type="checkbox"') ||
          content.includes('type="radio"')
        )
      ) {
        continue;
      }

      const lines = content.split("\n");

      for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        if (
          !(line.includes('type="checkbox"') || line.includes('type="radio"'))
        ) {
          continue;
        }

        // Only match raw <input elements, not component wrappers
        // Walk backwards to find the opening <input
        let elementStart = i;
        for (let j = i; j >= Math.max(0, i - 5); j--) {
          if (/<input\b/.test(lines[j])) {
            elementStart = j;
            break;
          }
        }
        if (!/<input\b/.test(lines[elementStart])) {
          continue;
        }

        // Walk forward to find /> or >
        let elementEnd = i;
        for (let j = i; j < Math.min(lines.length, i + 5); j++) {
          if (lines[j].includes("/>") || lines[j].includes(">")) {
            elementEnd = j;
            break;
          }
        }

        const elementBlock = lines
          .slice(elementStart, elementEnd + 1)
          .join("\n");

        // Skip hidden inputs
        if (elementBlock.includes('type="hidden"')) {
          continue;
        }

        // Skip if it has accessibility attributes
        if (
          elementBlock.includes("aria-label") ||
          elementBlock.includes("baseline:allow-no-label")
        ) {
          continue;
        }

        // Check if wrapped in a <label> element (implicit association)
        let isWrappedInLabel = false;
        for (
          let j = elementStart - 1;
          j >= Math.max(0, elementStart - 10);
          j--
        ) {
          if (/<label\b/.test(lines[j])) {
            isWrappedInLabel = true;
            break;
          }
          if (/<\/label>/.test(lines[j])) {
            break;
          }
        }
        if (isWrappedInLabel) {
          continue;
        }

        // Check if it has an id
        const idMatch = elementBlock.match(/id=["'{]([^"'}]+)["'}]/);
        if (idMatch) {
          // Check if a <label htmlFor="..."> or <Label htmlFor="..."> exists in the file
          const inputId = idMatch[1];
          if (
            content.includes(`htmlFor="${inputId}"`) ||
            content.includes(`htmlFor={'${inputId}'}`)
          ) {
            continue;
          }
        }

        violations.push(
          `${file}:${elementStart + 1} — <input type="checkbox|radio"> missing id+label or aria-label`
        );
      }
    }

    expect(violations, violations.join("\n")).toEqual([]);
  });
});

// ─────────────────────────────────────────────────────────
// Test: No `"us-east-1"` hardcoded region outside the allow-list.
//
// The allow-list covers places where us-east-1 is load-bearing (ACM for
// CloudFront must be us-east-1, CloudFront control plane is us-east-1,
// SES_REGIONS data arrays, IAM is global), plus test fixtures. New
// violations must either be fixed (thread region) or documented here with
// a reason.
// ─────────────────────────────────────────────────────────

describe("no hardcoded us-east-1 outside allow-list", () => {
  const US_EAST_1_ALLOW_LIST: RegExp[] = [
    // Legitimate defaults / data / user-facing suggestions
    /^packages\/cli\/src\/constants\.ts$/,
    /^packages\/cli\/src\/infrastructure\/resources\/acm\.ts$/,
    /^packages\/cli\/src\/infrastructure\/resources\/cloudfront\.ts$/,
    /^packages\/cli\/src\/infrastructure\/resources\/s3-cdn\.ts$/,
    // SDK-managed (non-Pulumi) equivalent of acm.ts/cloudfront.ts above, for
    // additional domains' HTTPS tracking: same ACM-for-CloudFront and
    // CloudFront-control-plane us-east-1 requirement.
    /^packages\/cli\/src\/utils\/email\/tracking-https\.ts$/,
    /^packages\/cli\/src\/commands\/cdn\//,
    /^packages\/cli\/src\/commands\/selfhost\//,
    /^packages\/cli\/src\/utils\/shared\/s3-state\.ts$/,
    /^packages\/cli\/src\/utils\/shared\/aws\.ts$/,
    /^packages\/cli\/src\/utils\/shared\/prompts\.ts$/,
    /^packages\/cli\/src\/types\/email\.ts$/,
    /^packages\/cli\/src\/commands\/aws\/setup\.ts$/,
    // Scaffolding: string literals inside generated example configs users
    // copy into their own projects. Not runtime region pins.
    /^packages\/cli\/src\/commands\/workflow\/init\.ts$/,
    /^packages\/cli\/src\/commands\/email\/workflows\/init\.ts$/,
    /^packages\/cli\/src\/commands\/email\/templates\/init\.ts$/,
    /^packages\/cli\/src\/commands\/email\/templates\/claude-content\.ts$/,
    // STS GetCallerIdentity is identity-only but SDK v3 requires a region to
    // build the client — us-east-1 is a harmless pin.
    /^packages\/cli\/src\/utils\/shared\/aws-detection\.ts$/,
    // Doctor is the diagnostic command — it deliberately falls back to
    // us-east-1 for the SES sandbox probe and annotates the result.
    /^packages\/cli\/src\/commands\/aws\/doctor\.ts$/,
    // IAM is global — the region is cosmetic on the client.
    /^packages\/cli\/src\/infrastructure\/vercel-oidc\.ts$/,
    /^packages\/cli\/src\/infrastructure\/resources\/smtp-credentials\.ts$/,
    /^packages\/cli\/src\/infrastructure\/shared\/resource-checks\.ts$/,
    /^packages\/cli\/src\/commands\/platform\/connect\.ts$/,
    /^packages\/cli\/src\/commands\/platform\/update-role\.ts$/,
    // Test fixtures. `__tests__/` covers most; the `.test.ts(x)` patterns
    // catch colocated tests that don't live under a `__tests__/` dir.
    /\/__tests__\//,
    /\.test\.ts$/,
    /\.test\.tsx$/,
    /^baseline\//,
  ];

  test("packages/cli/src is free of us-east-1 literals outside allow-list", () => {
    const files = findFiles("packages/cli/src/**/*.ts");

    const violations: string[] = [];
    for (const file of files) {
      if (US_EAST_1_ALLOW_LIST.some((rx) => rx.test(file))) {
        continue;
      }

      const content = readFile(file);
      const lines = content.split("\n");
      // Match "us-east-1", 'us-east-1', or `us-east-1` — single-quote and
      // template-literal forms are TypeScript-legal and would otherwise
      // evade the ratchet.
      const literalRegex = /['"`]us-east-1['"`]/;
      for (let i = 0; i < lines.length; i++) {
        if (literalRegex.test(lines[i])) {
          violations.push(`${file}:${i + 1} — ${lines[i].trim()}`);
        }
      }
    }

    // Ratchet: 0 violations outside allow-list.
    expect(violations, violations.join("\n")).toEqual([]);
  });
});

// ─────────────────────────────────────────────────────────
// Test: No silent region fallback in packages/cli/src/infrastructure/**.
//
// This pattern masks a missing region — the resolved value lies about the
// user's intent. Infrastructure must receive region explicitly and error
// if it's missing, not fall back to some default.
//
// Catches `||` and `??` on config.region / options.region. Earlier version
// only caught `||` on `config.region`; `??` and `options.region` variants
// would have bypassed the ratchet.
// ─────────────────────────────────────────────────────────

describe("no region fallback in infrastructure", () => {
  test("packages/cli/src/infrastructure is free of region fallback patterns", () => {
    const files = findFiles("packages/cli/src/infrastructure/**/*.ts").filter(
      (f) => !(f.includes("__tests__") || f.includes(".test."))
    );

    const violations: string[] = [];
    // Match `config.region ||`, `config.region ??`, `options.region ||`,
    // `options.region ??` — all equivalent silent-default shapes.
    const fallbackRegex = /(config|options)\.region\s*(\|\||\?\?)/;

    for (const file of files) {
      const content = readFile(file);
      const lines = content.split("\n");
      for (let i = 0; i < lines.length; i++) {
        if (fallbackRegex.test(lines[i])) {
          violations.push(`${file}:${i + 1} — ${lines[i].trim()}`);
        }
      }
    }

    expect(violations, violations.join("\n")).toEqual([]);
  });
});

// ─────────────────────────────────────────────────────────
// Test 5: CLI router forwards region flag to all AWS commands
// ─────────────────────────────────────────────────────────
//
// Commands that call AWS APIs depend on knowing which region to operate in.
// The router (cli.ts) receives `flags.region` from the user but historically
// forgot to forward it to several commands — they silently fell back to
// us-east-1 or whatever getAWSRegion() resolved.
//
// This test scans cli.ts for multi-line `await command({` call blocks that
// use any `flags.*` arg and checks that they include `region: flags.region`.
// Commands in REGION_NOT_NEEDED are explicitly exempted (API-backed or local).
//
// To add a new command that doesn't need region: add its name to the set.
// To add a new AWS command: it must include `region: flags.region`.
// ─────────────────────────────────────────────────────────

describe("cli router forwards region to all AWS commands", () => {
  test("packages/cli/src/cli.ts passes region: flags.region to every AWS command call", () => {
    // Commands that don't touch AWS directly — API-backed, local dev servers,
    // or informational. Adding a new entry here is a conscious opt-out.
    const REGION_NOT_NEEDED = new Set([
      // Local dev / informational — no AWS calls
      "dashboard",
      "platformInfo",
      "news",
      "support",
      "showHelp",
      // Auth / account — AWS credentials but not region-specific
      "authLogin",
      "authStatusCmd",
      "authLogout",
      "awsSetup",
      // Email DNS check — auto-discovers regions from existing connections
      "check",
      // Email reply — local decode, no AWS
      "replyDecode",
      // Domain management — uses Wraps API, not direct AWS
      "listDomains",
      "verifyDomain",
      "getDkim",
      "removeDomain",
      // Email agents — list/kill use Wraps API, not direct AWS (create deploys and forwards region)
      "agentList",
      "agentKill",
      // Templates / workflows — API-backed or local scaffold
      "templatesInit",
      "templatesPush",
      "templatesPreview",
      "templatesMigrateVariables",
      "workflowsInit",
      "workflowsValidate",
      "workflowsPush",
      "workflowInit",
      // IAM policy generator — outputs policy JSON, no AWS calls
      "permissions",
    ]);

    const content = readFile("packages/cli/src/cli.ts");
    const lines = content.split("\n");
    const violations: string[] = [];

    // Match the opening line of a multi-arg command call: `await fnName({`
    const callOpenRe = /^\s*await\s+(\w+)\s*\(\{/;

    let i = 0;
    while (i < lines.length) {
      const openMatch = lines[i].match(callOpenRe);
      if (openMatch) {
        const fnName = openMatch[1];
        const blockStart = i + 1; // 1-indexed for reporting
        // Collect the call block until the matching closing `});`
        const blockLines: string[] = [lines[i]];
        let j = i + 1;
        let depth = 1;
        while (j < lines.length && depth > 0) {
          const l = lines[j];
          for (const ch of l) {
            if (ch === "{") depth++;
            else if (ch === "}") depth--;
          }
          blockLines.push(l);
          j++;
        }

        if (!REGION_NOT_NEEDED.has(fnName)) {
          const block = blockLines.join("\n");

          // Only flag blocks that actually use flags.* (single-arg or no-arg
          // calls like `await foo()` are caught by the opening regex only when
          // they use `({`, so this filters edge cases).
          if (
            block.includes("flags.") &&
            !block.includes("region: flags.region") &&
            // baseline:allow-no-region — for legitimate exceptions annotate
            // the call site instead of broadening REGION_NOT_NEEDED
            !block.includes("baseline:allow-no-region")
          ) {
            violations.push(
              `cli.ts:${blockStart} — ${fnName}() uses flags.* but omits region: flags.region`
            );
          }
        }

        i = j; // skip past the block we just consumed
        continue;
      }
      i++;
    }

    expect(violations, violations.join("\n")).toEqual([]);
  });
});

// ─────────────────────────────────────────────────────────
// Test 6: Init/Upgrade commands forward --yes and --preview
// ─────────────────────────────────────────────────────────
//
// Interactive setup/upgrade commands must receive `yes: flags.yes` so callers
// can suppress all confirmation prompts (non-interactive CI, scripting).
// They must also receive `preview: flags.preview` so callers can do a dry-run
// without deploying.  Commands whose option types don't support preview yet
// belong in PREVIEW_NOT_SUPPORTED until the implementation catches up.
//
// To add a new init/upgrade command: include both flags in the router call.
// To skip preview only: add the function name to PREVIEW_NOT_SUPPORTED.
// ─────────────────────────────────────────────────────────

describe("cli router forwards --yes and --preview to init/upgrade commands", () => {
  test("all *Init and *Upgrade calls in cli.ts pass yes: flags.yes and preview: flags.preview", () => {
    // API-backed or local scaffold commands — no interactive AWS prompts.
    const YES_NOT_NEEDED = new Set([
      "templatesInit",
      "workflowsInit",
      "workflowInit",
    ]);

    // Commands whose option types don't include preview? yet.
    // Remove from this set when preview support is added to the implementation.
    const PREVIEW_NOT_SUPPORTED = new Set<string>([]);

    const content = readFile("packages/cli/src/cli.ts");
    const lines = content.split("\n");
    const violations: string[] = [];
    const callOpenRe = /^\s*await\s+(\w+)\s*\(\{/;

    let i = 0;
    while (i < lines.length) {
      const openMatch = lines[i].match(callOpenRe);
      if (openMatch) {
        const fnName = openMatch[1];
        const fnLower = fnName.toLowerCase();
        const isInitUpgrade =
          fnLower.endsWith("init") || fnLower.endsWith("upgrade");

        const blockStart = i + 1;
        const blockLines: string[] = [lines[i]];
        let j = i + 1;
        let depth = 1;
        while (j < lines.length && depth > 0) {
          const l = lines[j];
          for (const ch of l) {
            if (ch === "{") depth++;
            else if (ch === "}") depth--;
          }
          blockLines.push(l);
          j++;
        }

        if (isInitUpgrade) {
          const block = blockLines.join("\n");
          if (
            !(YES_NOT_NEEDED.has(fnName) || block.includes("yes: flags.yes"))
          ) {
            violations.push(
              `cli.ts:${blockStart} — ${fnName}() omits yes: flags.yes`
            );
          }
          const previewExempt =
            YES_NOT_NEEDED.has(fnName) || PREVIEW_NOT_SUPPORTED.has(fnName);
          if (!(previewExempt || block.includes("preview: flags.preview"))) {
            violations.push(
              `cli.ts:${blockStart} — ${fnName}() omits preview: flags.preview`
            );
          }
        }

        i = j;
        continue;
      }
      i++;
    }

    expect(violations, violations.join("\n")).toEqual([]);
  });
});

// ─────────────────────────────────────────────────────────
// Test 7: Destroy commands forward --force and --preview
// ─────────────────────────────────────────────────────────
//
// Destructive commands gate execution behind --force. If the router forgets
// to forward it, the command falls back to its default (false) and either
// always prompts interactively or rejects --force entirely.
// Destroy commands with a preview? option also need preview: flags.preview
// so callers can dry-run teardown.  Commands without preview support belong
// in PREVIEW_NOT_SUPPORTED until the type and implementation catch up.
//
// To add a new destroy command: include force in the router call.
// ─────────────────────────────────────────────────────────

describe("cli router forwards --force and --preview to destroy commands", () => {
  test("all *Destroy calls in cli.ts pass force: flags.force", () => {
    // Destroy commands whose option types don't include preview? yet.
    const PREVIEW_NOT_SUPPORTED = new Set<string>();

    const content = readFile("packages/cli/src/cli.ts");
    const lines = content.split("\n");
    const violations: string[] = [];
    const callOpenRe = /^\s*await\s+(\w+)\s*\(\{/;

    let i = 0;
    while (i < lines.length) {
      const openMatch = lines[i].match(callOpenRe);
      if (openMatch) {
        const fnName = openMatch[1];
        const isDestroy = fnName.toLowerCase().endsWith("destroy");

        const blockStart = i + 1;
        const blockLines: string[] = [lines[i]];
        let j = i + 1;
        let depth = 1;
        while (j < lines.length && depth > 0) {
          const l = lines[j];
          for (const ch of l) {
            if (ch === "{") depth++;
            else if (ch === "}") depth--;
          }
          blockLines.push(l);
          j++;
        }

        if (isDestroy) {
          const block = blockLines.join("\n");
          if (!block.includes("force: flags.force")) {
            violations.push(
              `cli.ts:${blockStart} — ${fnName}() omits force: flags.force`
            );
          }
          if (
            !(
              PREVIEW_NOT_SUPPORTED.has(fnName) ||
              block.includes("preview: flags.preview")
            )
          ) {
            violations.push(
              `cli.ts:${blockStart} — ${fnName}() omits preview: flags.preview`
            );
          }
        }

        i = j;
        continue;
      }
      i++;
    }

    expect(violations, violations.join("\n")).toEqual([]);
  });
});

// Broadcast resume: schema must declare the indexes that the
// out-of-band CONCURRENT script creates. Without this, a future
// db:generate could forget about them and drift silently.
// ─────────────────────────────────────────────────────────

describe("broadcast resume schema indexes", () => {
  test("message_send_dedup_idx is declared in schema/batch.ts", () => {
    const batchSchema = readFile("packages/db/src/schema/batch.ts");
    expect(batchSchema).toContain('uniqueIndex("message_send_dedup_idx")');
    expect(batchSchema).toMatch(
      /message_send_dedup_idx[\s\S]{0,200}contact_id IS NOT NULL/
    );
  });

  test("contact_keyset_idx is declared in schema/contacts.ts", () => {
    const contactsSchema = readFile("packages/db/src/schema/contacts.ts");
    expect(contactsSchema).toContain('index("contact_keyset_idx")');
    expect(contactsSchema).toMatch(
      /contact_keyset_idx[\s\S]{0,300}organizationId[\s\S]{0,100}createdAt[\s\S]{0,100}\bid\b/
    );
  });

  test("concurrent-index manifest covers both indexes", () => {
    // The DDL moved out of create-broadcast-resume-indexes.ts into the shared
    // manifest, so the per-area scripts and db:migrate-indexes cannot drift.
    // The contract is unchanged: both indexes must still be created
    // out-of-band, because migration 0055 deliberately omits them.
    const manifest = readFile("packages/db/scripts/index-manifest.ts");
    expect(manifest).toContain("CREATE UNIQUE INDEX CONCURRENTLY");
    expect(manifest).toContain("message_send_dedup_idx");
    expect(manifest).toContain("CREATE INDEX CONCURRENTLY");
    expect(manifest).toContain("contact_keyset_idx");

    // And the named script must still run them — migration `-- NOTE:` comments
    // point operators at it by name.
    const script = readFile(
      "packages/db/scripts/create-broadcast-resume-indexes.ts"
    );
    expect(script).toContain("message_send_dedup_idx");
    expect(script).toContain("contact_keyset_idx");
  });

  test("migration 0055 does NOT contain the concurrent indexes (kept out of drizzle-kit)", () => {
    const migration = readFile(
      "packages/db/src/migrations/0055_broadcast_resume_columns.sql"
    );
    const hasConcurrentIndexCreate =
      /^\s*CREATE\s+(UNIQUE\s+)?INDEX\s+(CONCURRENTLY\s+)?(IF NOT EXISTS\s+)?"?(message_send_dedup_idx|contact_keyset_idx)"?/m;
    expect(migration).not.toMatch(hasConcurrentIndexCreate);
  });

  // Self-hosted operators run these against their OWN Postgres. The Neon
  // serverless driver talks only to Neon's WebSocket proxy, so importing it
  // here means every statement dies in the handshake on RDS, Supabase, Docker
  // — anything that isn't Neon. It is also a devDependency, so a production
  // install would not even resolve it. Use `pg`, like the app runtime and the
  // selfhost migrator do.
  test.each([
    "packages/db/scripts/migrate-indexes.ts",
    "packages/db/scripts/run-index-subset.ts",
  ])("%s connects with pg, not the Neon serverless driver", (path) => {
    const script = readFile(path);
    // Match imports only — the scripts explain in prose why they avoid it.
    expect(script).not.toMatch(
      /^import[\s\S]*?from "@neondatabase\/serverless";$/m
    );
    expect(script).toMatch(/^import \{ Pool \} from "pg";$/m);
  });
});

// Test 14: Tailwind v3 CSS-variable shorthand
//
// `size-[--cell-size]` was v3 shorthand for `size-[var(--cell-size)]`.
// Tailwind v4 dropped the implicit var() and requires `size-(--cell-size)`.
// The v3 form still compiles — to `width: --cell-size`, which browsers
// discard. No build error, no type error, no lint error, just missing
// styles. It broke the broadcast date picker and time select in July 2026.
//
// This lives here rather than in baseline.toml because baseline skips any
// file containing a line >= 500 chars, and long className strings are
// precisely where this bug hides.
// ─────────────────────────────────────────────────────────

describe("no tailwind v3 css-variable shorthand", () => {
  test("all ts/tsx files use the v4 paren form", () => {
    const files = [
      ...findFiles("apps/*/src/**/*.{ts,tsx}"),
      ...findFiles("packages/*/src/**/*.{ts,tsx}"),
    ];

    const violations: string[] = [];
    // `-[--foo]` but not `[--foo:value]`, which still sets a variable in v4.
    const v3VarSyntax = /-\[(--[a-zA-Z0-9-]+)\]/g;

    for (const file of files) {
      const lines = readFile(file).split("\n");
      for (const [i, line] of lines.entries()) {
        for (const match of line.matchAll(v3VarSyntax)) {
          violations.push(
            `${file}:${i + 1} — ${match[0]} should be -(${match[1]})`
          );
        }
      }
    }

    expect(violations, violations.join("\n")).toEqual([]);
  });
});

// ─────────────────────────────────────────────────────────
// Test: SES config-set list/get permission parity
//
// `ses:GetConfigurationSet` takes a set NAME, so it is unreachable without
// `ses:ListConfigurationSets` to discover the names first. Every role template
// granted the Get pair and none granted List, which silently broke config-set
// discovery for every customer — the dashboard reported event tracking as
// disabled on accounts that had it fully configured.
//
// The policy is duplicated across six sources (two CloudFormation templates,
// the CLI's console-role builder, the CLI Pulumi stack, and the standalone
// Pulumi and CDK packages), so the pair can drift apart in any one of them.
// Paths are hardcoded rather than globbed: a repo-wide glob would match test
// fixtures and the gitignored .next-docs tree.
// ─────────────────────────────────────────────────────────

describe("ses config-set list/get permission parity", () => {
  test("every policy source granting GetConfigurationSet also grants ListConfigurationSets", () => {
    const POLICY_SOURCES = [
      "cloudformation/wraps-console-access-role.yaml",
      "cloudformation/wraps-email-infrastructure.yaml",
      "packages/cli/src/commands/platform/update-role.ts",
      "packages/cli/src/infrastructure/resources/iam.ts",
      "packages/pulumi/src/resources/iam.ts",
      "packages/cdk/src/email.ts",
    ];

    const violations: string[] = [];

    // Counted, not just present: three of these files define more than one
    // policy document (wraps-email-infrastructure.yaml alone carries three,
    // including a second copy of wraps-console-access-role), so a file-level
    // `includes` would pass while a block still went unfixed.
    // The negative lookahead keeps GetConfigurationSetEventDestinations —
    // which contains GetConfigurationSet as a substring — out of the count.
    const getRe = /ses:GetConfigurationSet(?!EventDestinations)/g;
    const listRe = /ses:ListConfigurationSets/g;

    for (const file of POLICY_SOURCES) {
      const content = readFile(file);
      const getCount = (content.match(getRe) ?? []).length;
      const listCount = (content.match(listRe) ?? []).length;

      if (getCount === 0) {
        violations.push(
          `${file} — expected a ses:GetConfigurationSet grant, found none. ` +
            "Did the policy move? Update POLICY_SOURCES."
        );
        continue;
      }
      if (listCount < getCount) {
        violations.push(
          `${file} — ${getCount} ses:GetConfigurationSet grant(s) but only ` +
            `${listCount} ses:ListConfigurationSets. Get takes a set name that ` +
            "only List can discover, so config-set scanning fails with " +
            "AccessDeniedException."
        );
      }
    }

    expect(violations, violations.join("\n")).toEqual([]);
  });
});

// ─────────────────────────────────────────────────────────
// Better-auth catch-all route serves every SCIM verb
// ─────────────────────────────────────────────────────────

describe("auth catch-all route exports every HTTP method", () => {
  test("apps/web/src/app/api/auth/[...all]/route.ts exports GET, POST, PUT, PATCH and DELETE", () => {
    // The SCIM plugin serves user updates on PUT and PATCH and deprovisioning
    // on DELETE. Next.js answers any verb the route file does not export with
    // 405, so dropping one silently breaks IdP sync for every enterprise
    // customer while Create (a POST) keeps working and hides it.
    const content = readFile("apps/web/src/app/api/auth/[...all]/route.ts");
    const missing = ["GET", "POST", "PUT", "PATCH", "DELETE"].filter(
      (method) =>
        !(
          new RegExp(`export\\s+(async\\s+)?function\\s+${method}\\b`).test(
            content
          ) ||
          new RegExp(`export\\s*\\{[^}]*\\b${method}\\b`, "s").test(content)
        )
    );

    expect(
      missing,
      `apps/web/src/app/api/auth/[...all]/route.ts does not export: ${missing.join(", ")}. ` +
        "better-auth's toNextJsHandler returns all five — re-export them or SCIM " +
        "update/deactivate/delete pushes 405."
    ).toEqual([]);
  });
});

// ─────────────────────────────────────────────────────────
// pnpm settings live where pnpm 11 reads them
// ─────────────────────────────────────────────────────────

const OVERRIDES_BLOCK = /^overrides:\n((?:[ \t]+\S.*\n|[ \t]*\n)*)/m;
const YAML_ENTRY_LINE = /^\s+\S/;

describe("pnpm config is not stranded in package.json", () => {
  // pnpm 11 stopped reading the "pnpm" field in package.json. It warns on
  // stderr and exits 0, so an overrides block left behind there goes on
  // looking authoritative in review while resolving nothing — CVE floors
  // silently unenforced, duplicate transitive copies back in the tree.
  test("no package.json declares a top-level pnpm field", () => {
    const manifests = [
      "package.json",
      ...findFiles("apps/*/package.json"),
      ...findFiles("packages/*/package.json"),
      "wraps/package.json",
    ];

    const violations = manifests
      .filter((file) => "pnpm" in JSON.parse(readFile(file)))
      .map(
        (file) =>
          `${file} — pnpm 11 ignores the "pnpm" field. Move overrides, ` +
          "packageExtensions and onlyBuiltDependencies (now allowBuilds) " +
          "into pnpm-workspace.yaml. See https://pnpm.io/settings."
      );

    expect(violations, violations.join("\n")).toEqual([]);
  });

  // Deleting the dead field without moving its contents is the other way to
  // lose the pins, and it looks like a clean diff.
  test("pnpm-workspace.yaml declares a non-empty overrides block", () => {
    const content = readFile("pnpm-workspace.yaml");
    const block = OVERRIDES_BLOCK.exec(content);
    const entries = (block?.[1] ?? "")
      .split("\n")
      .filter((line) => YAML_ENTRY_LINE.test(line));

    expect(
      entries.length,
      "pnpm-workspace.yaml has no overrides: block. Most of those entries are " +
        "CVE floors for transitive deps; dropping them re-admits the advisory " +
        "versions without any install-time signal."
    ).toBeGreaterThan(0);
  });
});

// ─────────────────────────────────────────────────────────
// File-presence guardrails baseline.toml cannot enforce
// ─────────────────────────────────────────────────────────
//
// code-baseline 1.6.0 does not load user-declared `file-presence` rules at
// all (proven by a scratch-directory probe: a banned-pattern rule alongside
// one loads as "1 rules loaded", and a missing required file produces no
// diagnostic). The `required-project-files` and `no-env-committed` rules in
// baseline.toml are left in place as documentation of intent, but they do
// not run — these tests are the real check. Root-level env files are also
// covered by the built-in `no-env-files` rule from `extends = ["security"]`;
// `apps/web/.env` and `apps/api/.env` are not, which is why they're checked
// here too.
describe("file-presence guardrails (baseline.toml's file-presence rules don't load)", () => {
  test("required project files exist", () => {
    const required = [
      "CLAUDE.md",
      "AGENTS.md",
      "CODING_STANDARDS.md",
      "baseline.toml",
      "turbo.json",
      "biome.jsonc",
    ];
    const missing = required.filter((file) => !existsSync(resolve(ROOT, file)));

    expect(
      missing,
      `Missing critical project files: ${missing.join(", ")}.`
    ).toEqual([]);
  });

  test("no env file is committed to the repository", () => {
    const forbidden = [".env", ".env.local", "apps/web/.env", "apps/api/.env"];
    const tracked = execSync("git ls-files", { cwd: ROOT, encoding: "utf-8" })
      .split("\n")
      .map((line) => line.trim());
    const committed = forbidden.filter((file) => tracked.includes(file));

    expect(
      committed,
      `Environment files must not be committed to the repository: ${committed.join(", ")}.`
    ).toEqual([]);
  });
});

// ─────────────────────────────────────────────────────────
// Every workspace package with a test script is run in CI
// ─────────────────────────────────────────────────────────

describe("every workspace package with a test script is run in CI", () => {
  // Packages deliberately not exercised by .github/workflows/test.yml today.
  // Keep this list short and comment why each entry is here — it exists so
  // this guard stays honest rather than getting deleted the first time it's
  // inconvenient. (Currently empty: every package with a test script has a
  // CI job.)
  const CI_TEST_OPT_OUT = new Set<string>([]);

  // Bare substring matching would let "@wraps/email-send" satisfy a search
  // for "@wraps/email" — this repo has exactly that pair — so dropping
  // "@wraps/email" from a filter list would go unnoticed. Require the name
  // to not be immediately extended by another name character on either side.
  function namedInWorkflow(name: string, workflow: string): boolean {
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp(`(?<![\\w@./-])${escaped}(?![\\w./-])`).test(workflow);
  }

  test("every package.json with scripts.test is named in .github/workflows/test.yml", () => {
    const manifestPaths = [
      ...findFiles("apps/*/package.json"),
      ...findFiles("packages/*/package.json"),
      "wraps/package.json",
    ];

    const testedPackages = manifestPaths
      .map((file) => ({ file, pkg: JSON.parse(readFile(file)) }))
      .filter(({ pkg }) => typeof pkg.scripts?.test === "string")
      .map(({ file, pkg }) => ({ file, name: pkg.name as string }));

    const workflow = readFile(".github/workflows/test.yml");

    const missing = testedPackages
      .filter(({ name }) => !CI_TEST_OPT_OUT.has(name))
      .filter(({ name }) => !namedInWorkflow(name, workflow))
      .map(
        ({ file, name }) =>
          `${file} (${name}) has a "test" script but is not named anywhere ` +
          "in .github/workflows/test.yml. Add it to an existing job's filter " +
          "list, give it its own job, or add it to CI_TEST_OPT_OUT with a reason."
      );

    expect(missing, missing.join("\n")).toEqual([]);
  });
});

// ─────────────────────────────────────────────────────────
// Test: clickable table rows must be reachable by keyboard
// (This cannot be a baseline.toml GritQL rule: deciding whether a row is
//  reachable requires reading the SIBLING columns.tsx, because cells are
//  rendered through flexRender and the link that opens the row lives there,
//  not in the row markup. GritQL matches within one file.
//  It is NOT here because of the 500-char baseline-skip gotcha — no file
//  containing <TableRow> comes close to that limit.)
// ─────────────────────────────────────────────────────────

/**
 * Tables that open on row click and have not yet been given a keyboard path.
 * Opening a row is then mouse-only: no role, no key handler, no link, so
 * keyboard and screen-reader users cannot reach the destination at all
 * (WCAG 2.1.1, Level A — audit finding F7 on the emails list).
 *
 * This list only shrinks. Fix a NAVIGATING table by making its primary cell a
 * real `<Link>` (see `emails/components/columns.tsx`); fix one that opens a
 * sheet or dialog by putting a real button in the row. Then delete its line.
 */
const CLICKABLE_ROW_ALLOWLIST = new Set([
  "apps/web/src/app/(dashboard)/[orgSlug]/(ee)/automations/[workflowId]/executions/components/executions-table.tsx",
  "apps/web/src/app/(dashboard)/[orgSlug]/(ee)/automations/components/workflows-table.tsx",
  // Opens a details sheet rather than navigating, so no link can stand in for
  // it. The fix is a real button inside the row; until then it is pinned here.
  "apps/web/src/app/(dashboard)/[orgSlug]/events/components/events-table.tsx",
  "apps/web/src/app/(dashboard)/[orgSlug]/emails/inbound/components/inbound-emails-table.tsx",
  "apps/web/src/app/(dashboard)/[orgSlug]/sms/components/sms-table.tsx",
]);

const TABLE_ROW_OPEN_TAG = /<TableRow\b/g;
const NAVIGATION_CALL =
  /\brouter\.(push|replace)\s*\(|\bredirect\s*\(|\bnavigate\s*\(|\bwindow\.location\b/;
const KEY_HANDLER = /onKeyDown|onKeyUp|onKeyPress/;
const ACTIVATABLE_ROLE = /role="(button|link)"/;
const CELL_LINK = /<Link\b|<a\s|role="link"/;
const IDENTIFIER = /[A-Za-z_$][\w$]*/g;
/** How far past a handler's declaration to look for a navigation call. */
const HANDLER_BODY_CHARS = 700;

/**
 * The full opening tag starting at `start`, brace-aware so the `>` inside an
 * inline `onClick={() => ...}` arrow does not truncate it.
 */
function openingTagAt(content: string, start: number): string {
  let depth = 0;
  for (let i = start; i < content.length; i++) {
    const char = content[i];
    if (char === "{") {
      depth += 1;
    } else if (char === "}") {
      depth -= 1;
    } else if (char === ">" && depth === 0) {
      return content.slice(start, i + 1);
    }
  }
  return content.slice(start);
}

/** The brace-matched value of `attr={...}`, or null if the attribute is absent. */
function jsxAttributeValue(tag: string, attr: string): string | null {
  const at = tag.indexOf(`${attr}={`);
  if (at === -1) {
    return null;
  }
  const start = tag.indexOf("{", at);
  let depth = 0;
  for (let i = start; i < tag.length; i++) {
    const char = tag[i];
    if (char === "{") {
      depth += 1;
    } else if (char === "}") {
      depth -= 1;
      if (depth === 0) {
        return tag.slice(start + 1, i);
      }
    }
  }
  return null;
}

/**
 * Whether the row's click handler navigates somewhere, as opposed to opening a
 * sheet, selecting, or expanding in place. Inline handlers are read directly;
 * `onClick={handleRowClick}` is followed one hop to the handler's declaration
 * in the same file. One hop only - a handler that delegates further reads as
 * non-navigating, which is the safe direction (it demands more, not less).
 */
function rowClickNavigates(content: string, openingTag: string): boolean {
  const handler = jsxAttributeValue(openingTag, "onClick");
  if (handler === null) {
    return false;
  }
  if (NAVIGATION_CALL.test(handler)) {
    return true;
  }
  for (const name of handler.match(IDENTIFIER) ?? []) {
    const declared = content.indexOf(`const ${name} =`);
    if (declared === -1) {
      continue;
    }
    if (
      NAVIGATION_CALL.test(
        content.slice(declared, declared + HANDLER_BODY_CHARS)
      )
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Whether the row itself can be operated from the keyboard: a key handler AND
 * a role that announces it as operable. `tabIndex` alone is deliberately NOT
 * enough - it makes the row focusable, which is not the same as activatable,
 * and a focus stop that does nothing on Enter is worse than none.
 */
function rowIsActivatableItself(openingTag: string): boolean {
  return KEY_HANDLER.test(openingTag) && ACTIVATABLE_ROLE.test(openingTag);
}

/**
 * Rows in `file` that open on click with no keyboard path to the same place.
 *
 * Cells render through `flexRender`, so the link that makes a navigating row
 * reachable normally lives in the sibling `columns.tsx`. Two paths are
 * accepted, and only two:
 *
 *   1. the row is activatable in its own markup (key handler + role), or
 *   2. the row's onClick NAVIGATES and the columns file renders a link.
 *
 * Requiring (2) to be a navigation is what stops an unrelated link in some
 * other cell - a "view contact" link in an events table, say - from exempting
 * a row that opens a details sheet, which no link can reach.
 *
 * Known limits, both deliberate:
 *   - when the row navigates, ANY link in the columns file counts; hrefs are
 *     not compared against the onClick destination. Checking that statically
 *     is not worth it, and a table whose row navigates and whose cells link
 *     somewhere is overwhelmingly linking to the row's own subject.
 *   - for a non-navigating row the affordance must be in the row markup. A
 *     button in a columns cell does not count, because in practice that is a
 *     row-actions menu, not the row's own action.
 */
function findClickOnlyRows(file: string, content: string): number[] {
  const columnsFile = `${file.slice(0, file.lastIndexOf("/"))}/columns.tsx`;
  let columnsContent = "";
  if (existsSync(resolve(ROOT, columnsFile))) {
    columnsContent = readFile(columnsFile);
  }
  const columnsLink = CELL_LINK.test(columnsContent);

  const rows: number[] = [];
  TABLE_ROW_OPEN_TAG.lastIndex = 0;
  for (const match of content.matchAll(TABLE_ROW_OPEN_TAG)) {
    const openingTag = openingTagAt(content, match.index);
    if (!openingTag.includes("onClick")) {
      continue;
    }
    if (rowIsActivatableItself(openingTag)) {
      continue;
    }
    if (columnsLink && rowClickNavigates(content, openingTag)) {
      continue;
    }
    rows.push(content.slice(0, match.index).split("\n").length);
  }
  return rows;
}

describe("clickable table rows are reachable by keyboard", () => {
  test("a <TableRow> with onClick offers a keyboard path to the same place", () => {
    const files = findFiles("apps/web/src/**/*.tsx").filter(
      (f) => !(f.includes("__tests__") || f.includes(".test."))
    );

    const violations: string[] = [];

    for (const file of files) {
      const content = readFile(file);
      if (!content.includes("<TableRow") || CLICKABLE_ROW_ALLOWLIST.has(file)) {
        continue;
      }

      for (const lineNum of findClickOnlyRows(file, content)) {
        violations.push(
          `${file}:${lineNum} — <TableRow onClick> with no keyboard path to what it opens. ` +
            "If the row navigates, make its primary cell a <Link> in columns.tsx. " +
            "If it opens a sheet or dialog, put a real button in the row."
        );
      }
    }

    expect(violations, violations.join("\n")).toEqual([]);
  });

  // A stale allowlist reads as coverage. Fixing a table must force its entry out.
  test("the clickable-row allowlist has no stale entries", () => {
    const stale = [...CLICKABLE_ROW_ALLOWLIST].filter(
      (file) => findClickOnlyRows(file, readFile(file)).length === 0
    );

    expect(
      stale,
      `These tables have a keyboard path now. Remove them from CLICKABLE_ROW_ALLOWLIST:\n${stale.join("\n")}`
    ).toEqual([]);
  });
});

// ─────────────────────────────────────────────────────────
// Agent briefing files stay true to the repo
//
// AGENTS.md (CLAUDE.md is a symlink to it) is loaded before every agent task;
// CODING_STANDARDS.md and the docs/agents/ files it points at are loaded when their
// trigger fires; the workspace map and CLI service list live in
// docs/agents/repo-map.md. Agents answer from all of them without re-checking.
// Keeping them accurate competes with real work and quietly loses — packages/cdk sat unmentioned for seven months. These tests
// make the drift fail CI instead of surfacing as a confidently wrong answer.
// ─────────────────────────────────────────────────────────

describe("agent briefing files stay true", () => {
  const claudeMd = readFile("CLAUDE.md");
  const agentsMd = readFile("AGENTS.md");
  const codingStandardsMd = readFile("CODING_STANDARDS.md");
  const repoMapMd = readFile("docs/agents/repo-map.md");
  const disclosedDocs = globSync("docs/agents/*.md", { cwd: ROOT })
    .map((f) => f.toString())
    .sort();
  const disclosed = disclosedDocs.map((f) => [f, readFile(f)] as const);
  const rootPkg = JSON.parse(readFile("package.json"));

  function workspaceDirs(parent: string): string[] {
    return globSync(`${parent}/*/package.json`, { cwd: ROOT })
      .map((f) => f.toString().split("/").slice(0, 2).join("/"))
      .sort();
  }

  test("every app and package is named in the repo map", () => {
    const missing = [
      ...workspaceDirs("apps"),
      ...workspaceDirs("packages"),
    ].filter((dir) => !repoMapMd.includes(dir));

    expect(
      missing,
      `docs/agents/repo-map.md never mentions these workspaces, so agents answer as if they do not exist:\n${missing.join("\n")}`
    ).toEqual([]);
  });

  test("packages without a CLAUDE.md are named as exceptions", () => {
    const undocumented = workspaceDirs("packages").filter(
      (dir) => !existsSync(resolve(ROOT, dir, "CLAUDE.md"))
    );
    const unacknowledged = undocumented.filter(
      (dir) => !repoMapMd.includes(`except \`${dir}\``)
    );

    expect(
      unacknowledged,
      "docs/agents/repo-map.md claims every package has its own CLAUDE.md. These do not, and are not " +
        `listed as exceptions — either add the file or update the claim:\n${unacknowledged.join("\n")}`
    ).toEqual([]);
  });

  test("every CLI service directory is named in the repo map", () => {
    const services = globSync("packages/cli/src/commands/*/", { cwd: ROOT })
      .map((f) => f.toString().replace(/\/$/, "").split("/").pop() as string)
      .filter((name) => name !== "__tests__" && name !== "shared")
      .sort();

    const missing = services.filter(
      (name) => !repoMapMd.includes(`\`${name}\``)
    );

    expect(
      missing,
      `docs/agents/repo-map.md lists the CLI services but omits these, which exist in packages/cli/src/commands:\n${missing.join("\n")}`
    ).toEqual([]);
  });

  test("the Node and pnpm versions the briefings claim match package.json", () => {
    const nodeMajor = (rootPkg.engines?.node ?? "").match(/(\d+)/)?.[1];
    const pnpmMajor = (rootPkg.packageManager ?? "").match(/pnpm@(\d+)/)?.[1];
    expect(nodeMajor, "package.json has no engines.node").toBeTruthy();
    expect(pnpmMajor, "package.json has no packageManager").toBeTruthy();

    const violations: string[] = [];
    for (const [name, source] of [
      ["CLAUDE.md", claudeMd],
      ["AGENTS.md", agentsMd],
      ["CODING_STANDARDS.md", codingStandardsMd],
      ...disclosed,
    ] as const) {
      for (const claimed of source.matchAll(/Node\.js (\d+)\+/g)) {
        if (claimed[1] !== nodeMajor) {
          violations.push(
            `${name} claims Node.js ${claimed[1]}+ but engines.node is ${rootPkg.engines.node}`
          );
        }
      }
      for (const claimed of source.matchAll(/pnpm (\d+)\+? /g)) {
        if (claimed[1] !== pnpmMajor) {
          violations.push(
            `${name} claims pnpm ${claimed[1]} but packageManager is ${rootPkg.packageManager}`
          );
        }
      }
    }

    expect(violations, violations.join("\n")).toEqual([]);
  });

  test("every pnpm script the briefings tell agents to run exists", () => {
    const scripts = new Set(Object.keys(rootPkg.scripts ?? {}));
    const missing = [
      ...claudeMd.matchAll(/`?pnpm ([\w:]+)/g),
      ...codingStandardsMd.matchAll(/`?pnpm ([\w:]+)/g),
      ...disclosed.flatMap(([, source]) => [
        ...source.matchAll(/`?pnpm ([\w:]+)/g),
      ]),
    ]
      .map((m) => m[1])
      .filter((name) => !(scripts.has(name) || /^\d/.test(name)))
      .filter((name) => !["install", "dlx", "add", "exec"].includes(name));

    expect(
      [...new Set(missing)],
      `CLAUDE.md, CODING_STANDARDS.md or docs/agents/ tells agents to run these, but they are not scripts in the root package.json:\n${[...new Set(missing)].join("\n")}`
    ).toEqual([]);
  });

  test("every docs/agents file is pointed at from AGENTS.md, and every pointer resolves", () => {
    expect(
      disclosedDocs.length,
      "docs/agents/ holds no briefing files"
    ).toBeGreaterThan(0);

    const unreachable = disclosedDocs.filter((f) => !agentsMd.includes(f));
    const dangling = [...agentsMd.matchAll(/docs\/agents\/[\w.-]+\.md/g)]
      .map((m) => m[0])
      .filter((f) => !existsSync(resolve(ROOT, f)));

    expect(
      [...unreachable, ...new Set(dangling)],
      "AGENTS.md is the only way agents reach docs/agents/. These files have no pointer " +
        `there, or a pointer names a file that does not exist:\n${[...unreachable, ...new Set(dangling)].join("\n")}`
    ).toEqual([]);
  });
});

// ─────────────────────────────────────────────────────────
// Plan resolution must go through getOrganizationPlan
// ─────────────────────────────────────────────────────────

describe("no hand-rolled subscription plan resolution", () => {
  // Three call sites each ran their own subscription query and defaulted the
  // result to the literal "starter". After the three-tier restructure, legacy
  // Starter carries maxAwsAccounts: 3, so an org with no subscription was
  // handed a paid tier's AWS account limit. `getOrganizationPlan` is the one
  // helper that honours a self-host licence, requires an active/trialing
  // subscription on a real paid plan, and defaults to "free".
  // Only *paid* fallbacks are flagged. `?.plan || "free"` is fail-closed and
  // appears legitimately in the billing UI and in getOrganizationPlanId.
  test("plan must not be defaulted to a paid plan name", () => {
    const files = findFiles("apps/web/src/**/*.ts")
      .concat(findFiles("apps/web/src/**/*.tsx"))
      .filter((f) => !(f.includes("__tests__") || f.includes(".test.")))
      // The plan config and the resolver itself legitimately name plans.
      .filter(
        (f) =>
          !(
            f.endsWith("src/lib/plans.ts") || f.includes("src/lib/plan-limits/")
          )
      );

    // e.g. `subscription?.plan || "starter"` / `sub?.plan ?? "growth"`
    const defaultRegex =
      /\?\.plan\s*(?:\|\||\?\?)\s*["'](pro|business|starter|growth|scale)["']/g;

    const violations: string[] = [];
    for (const file of files) {
      const content = readFile(file);
      defaultRegex.lastIndex = 0;
      for (const match of content.matchAll(defaultRegex)) {
        violations.push(
          `${file} defaults a subscription plan to "${match[1]}" (use getOrganizationPlan from @/lib/plan-limits instead)`
        );
      }
    }

    expect(violations, violations.join("\n")).toEqual([]);
  });
});

// ─────────────────────────────────────────────────────────
// Plan id and licence tier parity across packages
// ─────────────────────────────────────────────────────────

/** Pull the string literals out of a `const X = [...] as const` declaration. */
function readLiteralList(file: string, declaration: string): string[] {
  const content = readFile(file);
  const start = content.indexOf(declaration);
  if (start === -1) {
    throw new Error(`${file} no longer declares ${declaration}`);
  }
  const end = content.indexOf("]", start);
  const body = content.slice(start, end);
  return [...body.matchAll(/"([a-z]+)"/g)].map((m) => m[1]).sort();
}

describe("plan ladder parity across packages", () => {
  // The three-tier restructure renamed the ladder and left four independent
  // hardcoded copies of it behind. Each one failed *silently* — an unknown
  // plan name falls through to the Free entry rather than throwing — so a
  // paying customer was served Free limits and nothing failed to typecheck.
  // These are the guards that make the next rename loud.

  test("apps/api PLAN_IDS matches the PLANS keys in apps/web", () => {
    const apiPlans = readLiteralList(
      "apps/api/src/lib/plan-ids.ts",
      "export const PLAN_IDS = ["
    );

    // apps/web's PLANS is an object literal, so read its top-level keys.
    const webSource = readFile("apps/web/src/lib/plans.ts");
    const plansStart = webSource.indexOf("export const PLANS");
    const webPlans = [
      ...webSource
        .slice(plansStart)
        .matchAll(/^ {2}(free|pro|business|starter|growth|scale): \{/gm),
    ]
      .map((m) => m[1])
      .sort();

    expect(webPlans.length).toBeGreaterThan(0);
    expect(apiPlans).toEqual(webPlans);
  });

  test("every licence tier whitelist lists the same tiers", () => {
    const sources: [string, string][] = [
      ["apps/api/src/(ee)/lib/license.ts", "const VALID_TIERS = ["],
      [
        "apps/web/src/lib/plan-limits/index.ts",
        "const LICENSE_VALID_TIERS = [",
      ],
      ["packages/cli/src/utils/license.ts", "const VALID_TIERS = ["],
      [
        "packages/cli/src/commands/license/generate.ts",
        "const VALID_TIERS = [",
      ],
    ];

    const [firstFile, firstDecl] = sources[0];
    const expected = readLiteralList(firstFile, firstDecl);
    expect(expected.length).toBeGreaterThan(0);

    const violations: string[] = [];
    for (const [file, declaration] of sources.slice(1)) {
      const actual = readLiteralList(file, declaration);
      if (actual.join(",") !== expected.join(",")) {
        violations.push(
          `${file} lists [${actual.join(", ")}] but ${firstFile} lists [${expected.join(", ")}]`
        );
      }
    }

    expect(violations, violations.join("\n")).toEqual([]);
  });

  test("licence tiers are exactly the paid plans", () => {
    const tiers = readLiteralList(
      "apps/api/src/(ee)/lib/license.ts",
      "const VALID_TIERS = ["
    );
    const plans = readLiteralList(
      "apps/api/src/lib/plan-ids.ts",
      "export const PLAN_IDS = ["
    );

    // A licence never grants "free" — every other plan must be licensable.
    expect(tiers).toEqual(plans.filter((p) => p !== "free"));
  });
});

// ─────────────────────────────────────────────────────────
// apps/api plan allowances match apps/web's PLANS
// ─────────────────────────────────────────────────────────

/** Numeric field per plan, read out of apps/web's PLANS object literal. */
function readWebPlanField(field: string): Record<string, number> {
  const src = readFile("apps/web/src/lib/plans.ts");
  const start = src.indexOf("export const PLANS");
  const body = src.slice(start, src.indexOf("\n} as const;", start));
  const blocks = body.split(
    /\n {2}(free|pro|business|starter|growth|scale): \{/
  );

  const out: Record<string, number> = {};
  for (let i = 1; i < blocks.length; i += 2) {
    const match = new RegExp(`${field}:\\s*(-?\\d+)`).exec(blocks[i + 1]);
    if (match) {
      out[blocks[i]] = Number(match[1]);
    }
  }
  return out;
}

/**
 * Read a field per public tier out of apps/website's TIER_LIMITS literal.
 *
 * Values come back as strings because this table mixes numbers with the
 * sentinel "unlimited" — the caller decides what each means.
 */
function readWebsiteTierField(field: string): Record<string, string> {
  const src = readFile("apps/website/src/config/pricing.ts");
  const start = src.indexOf("export const TIER_LIMITS");
  const body = src.slice(start, src.indexOf("\n};", start));
  const blocks = body.split(/\n {2}(free|pro|business): \{/);

  const out: Record<string, string> = {};
  for (let i = 1; i < blocks.length; i += 2) {
    const match = new RegExp(`${field}:\\s*(-?\\d+|"[^"]*")`).exec(
      blocks[i + 1]
    );
    if (match) {
      out[blocks[i]] = match[1].replace(/"/g, "");
    }
  }
  return out;
}

/**
 * Rows of apps/website's FEATURE_COMPARISON, as `name -> {free, pro, business}`
 * with each cell kept as written ("true", "false", "Unlimited", "30 days").
 */
function readFeatureComparison(): Record<string, Record<string, string>> {
  const src = readFile("apps/website/src/config/pricing.ts");
  const start = src.indexOf("export const FEATURE_COMPARISON");
  const body = src.slice(start, src.indexOf("\n];", start));

  const out: Record<string, Record<string, string>> = {};
  const row =
    /name: "([^"]+)",\s*\n\s*free: ("[^"]*"|true|false),\s*\n\s*pro: ("[^"]*"|true|false),\s*\n\s*business: ("[^"]*"|true|false),/g;
  let match = row.exec(body);
  while (match !== null) {
    out[match[1]] = {
      free: match[2].replace(/"/g, ""),
      pro: match[3].replace(/"/g, ""),
      business: match[4].replace(/"/g, ""),
    };
    match = row.exec(body);
  }
  return out;
}

/** `features` booleans per plan, read out of apps/web's PLANS literal. */
function readWebPlanFeature(flag: string): Record<string, boolean> {
  const src = readFile("apps/web/src/lib/plans.ts");
  const start = src.indexOf("export const PLANS");
  const body = src.slice(start, src.indexOf("\n} as const;", start));
  const blocks = body.split(
    /\n {2}(free|pro|business|starter|growth|scale): \{/
  );

  const out: Record<string, boolean> = {};
  for (let i = 1; i < blocks.length; i += 2) {
    const match = new RegExp(`${flag}:\\s*(true|false)`).exec(blocks[i + 1]);
    if (match) {
      out[blocks[i]] = match[1] === "true";
    }
  }
  return out;
}

/** Numeric value per plan, read out of an apps/api lookup table. */
function readApiTable(
  file: string,
  declaration: string,
  valuePattern: string
): Record<string, number> {
  const src = readFile(file);
  const start = src.indexOf(declaration);
  if (start === -1) {
    throw new Error(`${file} no longer declares ${declaration}`);
  }
  // Tables close either `\n};` or `\n} as const satisfies …`, so stop at the
  // first line that begins with a closing brace rather than assuming one form.
  const closing = src.slice(start).search(/\n\}/);
  const body = src.slice(start, start + closing);
  const out: Record<string, number> = {};
  const re = new RegExp(
    `^ {2}(free|pro|business|starter|growth|scale): ${valuePattern}`,
    "gm"
  );
  for (const m of body.matchAll(re)) {
    out[m[1]] = Number(m[2]);
  }
  return out;
}

describe("apps/api plan allowances match apps/web", () => {
  // The dashboard and the API each keep their own copy of what a plan grants.
  // They drifted: the API still had legacy Starter at 2 AWS accounts and 500
  // req/min after the restructure raised them to 3 and 2000, so a
  // grandfathered org saw one allowance in the dashboard and hit a lower one
  // through the API. Grandfathering fixes which plan an org keeps — it must
  // not mean two services disagree about that plan.

  test("AWS account limits match maxAwsAccounts", () => {
    expect(
      readApiTable(
        "apps/api/src/routes/connections.ts",
        "const PLAN_AWS_ACCOUNT_LIMITS",
        "(-?\\d+)"
      )
    ).toEqual(readWebPlanField("maxAwsAccounts"));
  });

  test("workflow limits match maxWorkflows", () => {
    expect(
      readApiTable(
        "apps/api/src/(ee)/lib/workflow-limit.ts",
        "const PLAN_WORKFLOW_LIMITS",
        "(-?\\d+)"
      )
    ).toEqual(readWebPlanField("maxWorkflows"));
  });

  test("per-minute rate limits match rateLimits.minuteRequests", () => {
    expect(
      readApiTable(
        "apps/api/src/middleware/rate-limit.ts",
        "const PLAN_LIMITS",
        "\\{ daily: -?\\d+, minute: (-?\\d+) \\}"
      )
    ).toEqual(readWebPlanField("minuteRequests"));
  });

  // EVENT_LIMITS is the meter that decides whether a Free org's custom events
  // are accepted at all. A drift here either meters nobody or 429s a paying
  // customer, and neither shows up as a type error.
  test("custom event allowances match maxCustomEvents", () => {
    expect(
      readApiTable(
        "apps/api/src/middleware/event-limit.ts",
        "const EVENT_LIMITS",
        "(-?\\d+)"
      )
    ).toEqual(readWebPlanField("maxCustomEvents"));
  });

  // The grace margin is duplicated the same way. A mismatch means the
  // dashboard's "exceeded" banner and the API's 429 disagree about when an org
  // is actually cut off.
  test("the event grace multiplier matches across apps/api and apps/web", () => {
    const read = (path: string) =>
      readFile(path).match(/EVENT_GRACE_MULTIPLIER = ([\d.]+);/)?.[1];

    const api = read("apps/api/src/middleware/event-limit.ts");
    expect(api).toBeDefined();
    expect(read("apps/web/src/lib/plans.ts")).toBe(api);
  });

  // ── Advertised (apps/website) vs enforced (apps/web) ──────────────────
  //
  // Every other parity test in this file binds apps/api to apps/web —
  // enforcement to enforcement. These bind the PRICING PAGE to enforcement,
  // which is the more damaging direction: an api/web mismatch produces a
  // support ticket, while a website/web mismatch means the site sells
  // something the product refuses to deliver.
  //
  // Nothing bound these before. Free moved from 2 workflows to 1 during the
  // repricing; had only one side been edited, neither the compiler nor any
  // test would have noticed.
  const ADVERTISED_LIMITS: ReadonlyArray<{
    site: string;
    enforced: string;
  }> = [
    { site: "workflows", enforced: "maxWorkflows" },
    { site: "customEvents", enforced: "maxCustomEvents" },
    { site: "awsAccounts", enforced: "maxAwsAccounts" },
    { site: "historyDays", enforced: "historyRetentionDays" },
    { site: "aiGenerations", enforced: "aiMessages" },
    { site: "teamMembers", enforced: "maxTeamMembers" },
  ];

  const PUBLIC_TIERS = ["free", "pro", "business"] as const;

  test.each(ADVERTISED_LIMITS)(
    "advertised $site matches enforced $enforced",
    ({ site, enforced }) => {
      const enforcedValues = readWebPlanField(enforced);
      const advertised = readWebsiteTierField(site);

      for (const tier of PUBLIC_TIERS) {
        expect(
          enforcedValues[tier],
          `${tier}.${enforced} missing from PLANS`
        ).toBeDefined();
        expect(
          advertised[tier],
          `${tier}.${site} missing from TIER_LIMITS`
        ).toBeDefined();

        // -1 is the enforced sentinel for unlimited; the site spells it out.
        const expected =
          enforcedValues[tier] === -1
            ? "unlimited"
            : String(enforcedValues[tier]);

        expect(
          advertised[tier],
          `${tier}: site advertises ${site}=${advertised[tier]}, dashboard enforces ${enforced}=${enforcedValues[tier]}`
        ).toBe(expected);
      }
    }
  );

  // The *Display strings are what actually render on the card, so they can
  // drift from the number sitting directly above them in the same object.
  //
  // historyDisplay is deliberately absent: it is prose ("1 year" for 365), so
  // there is no mechanical relationship to assert. The rest are either a bare
  // number or a formatted one that still contains its digits.
  const DISPLAY_PAIRS: ReadonlyArray<{ numeric: string; display: string }> = [
    { numeric: "workflows", display: "workflowsDisplay" },
    { numeric: "customEvents", display: "customEventsDisplay" },
    { numeric: "awsAccounts", display: "awsAccountsDisplay" },
    { numeric: "teamMembers", display: "teamMembersDisplay" },
  ];

  test.each(DISPLAY_PAIRS)(
    "$display agrees with the $numeric it describes",
    ({ numeric, display }) => {
      const values = readWebsiteTierField(numeric);
      const shown = readWebsiteTierField(display);

      for (const tier of PUBLIC_TIERS) {
        if (values[tier] === "unlimited") {
          expect(shown[tier], `${tier}.${display}`).toBe("Unlimited");
          continue;
        }
        // Finite: formatting varies ("1", "5,000/mo"), but the digits survive.
        expect(
          shown[tier].replace(/,/g, ""),
          `${tier}: ${display}="${shown[tier]}" does not contain ${numeric}=${values[tier]}`
        ).toContain(values[tier]);
      }
    }
  );

  // The pricing page's feature table is what a prospect reads before buying.
  // Nothing bound it to the flags that actually gate the features, so "Audit
  // log" could say Business while `auditLog: true` sat on Pro — or, as
  // happened, the feature could be gated on a tier the table never mentioned
  // at all.
  const COMPARISON_FEATURE_ROWS: Readonly<Record<string, string>> = {
    "Broadcasts to all contacts": "batch",
    "Topics & preferences": "topics",
    "Segments & targeting": "segments",
    "Scheduled broadcasts": "campaigns",
    "SSO + SCIM": "sso",
    "Audit log": "auditLog",
    "Audit log export": "auditLogExport",
  };

  test.each(Object.entries(COMPARISON_FEATURE_ROWS))(
    'comparison row "%s" matches the %s flag',
    (rowName, flag) => {
      const row = readFeatureComparison()[rowName];
      const flags = readWebPlanFeature(flag);
      expect(
        row,
        `row "${rowName}" missing from FEATURE_COMPARISON`
      ).toBeDefined();

      for (const tier of PUBLIC_TIERS) {
        expect(
          row[tier],
          `${tier}: table says ${rowName}=${row[tier]}, PLANS says ${flag}=${flags[tier]}`
        ).toBe(String(flags[tier]));
      }
    }
  );

  // The map above is only airtight if it is exhaustive. Without this, adding a
  // gated feature to the table wires it to nothing and the drift it exists to
  // catch walks straight past.
  /**
   * Rows advertised as gated that no PlanFeature actually enforces.
   *
   * "Cross-channel cascades" is sold as Pro+ but the cascade node sits in the
   * workflow palette ungated (components/(ee)/workflow-builder/node-palette.ts),
   * so a Free org can build one today. Listed here rather than quietly skipped:
   * the entry is the record that the table promises something the product does
   * not withhold. Resolve it by adding a flag and gating the node, or by
   * dropping the row — not by extending this list.
   */
  const KNOWN_UNENFORCED_ROWS: readonly string[] = ["Cross-channel cascades"];

  test("every yes/no row in the comparison table is bound to a plan flag", () => {
    const boolRows = Object.entries(readFeatureComparison())
      .filter(([, cells]) =>
        Object.values(cells).every((v) => v === "true" || v === "false")
      )
      .map(([name]) => name);

    const unbound = boolRows.filter(
      (name) =>
        !(
          name in COMPARISON_FEATURE_ROWS ||
          KNOWN_UNENFORCED_ROWS.includes(name)
        )
    );

    expect(
      unbound,
      `these rows advertise a gate with nothing enforcing it: ${unbound.join(", ")}`
    ).toEqual([]);
  });

  // Pins the exception list. Without this, "add it to KNOWN_UNENFORCED_ROWS"
  // becomes the path of least resistance and the guard above rots into a
  // rubber stamp.
  test("the unenforced-row exception list has not grown", () => {
    expect(KNOWN_UNENFORCED_ROWS).toEqual(["Cross-channel cascades"]);
  });

  test("audit log retention matches historyRetentionDays", () => {
    expect(
      readApiTable(
        "apps/api/src/workers/audit-log-cleanup.ts",
        "const RETENTION_DAYS",
        "(-?\\d+)"
      )
    ).toEqual(readWebPlanField("historyRetentionDays"));
  });
});

// ─────────────────────────────────────────────────────────
// Test: Route53 auto-setup covers every DNS record SES needs
//
// The CloudFormation template takes an optional Route53HostedZoneId and, when
// given one, creates the DNS records for the customer instead of making them
// publish by hand. It set MailFromAttributes on the SES identity but only ever
// created the three DKIM CNAMEs — the MAIL FROM MX and SPF TXT existed solely
// as text in the stack Outputs. Every customer who handed over a hosted zone
// got a domain that verified DKIM immediately and then sat in MAIL FROM
// PENDING forever, with nothing in the UI saying why.
//
// Guard the pairing rather than the record count: if the identity declares a
// MAIL FROM domain, the Route53 branch has to publish both records that domain
// needs (MX for bounce handling, TXT for SPF alignment) alongside the CNAMEs.
// ─────────────────────────────────────────────────────────

describe("cloudformation route53 auto-setup", () => {
  const TEMPLATE = "cloudformation/wraps-email-infrastructure.yaml";

  // Resource blocks sit at two-space indent under `Resources:`. Slice on the
  // next top-level key so Outputs — which carry the same MX/SPF strings as
  // instructions — can never satisfy an assertion about resources.
  function route53RecordTypes(): string[] {
    const content = readFile(TEMPLATE);
    const resources = content.slice(
      content.indexOf("\nResources:"),
      content.indexOf("\nOutputs:")
    );

    const types: string[] = [];
    for (const block of resources.split(/\n {2}(?=\w+:\n)/)) {
      if (!block.includes("Type: AWS::Route53::RecordSet")) continue;
      if (!block.includes("Condition: HasRoute53")) continue;
      const recordType = block.match(/^ {6}Type: (CNAME|MX|TXT)$/m);
      if (recordType) types.push(recordType[1]);
    }
    return types;
  }

  test("declaring a MAIL FROM domain also creates its MX and SPF records", () => {
    const content = readFile(TEMPLATE);
    expect(
      content.includes("MailFromAttributes"),
      `${TEMPLATE} no longer sets MailFromAttributes — if MAIL FROM was ` +
        "removed, delete this test; otherwise it moved and the guard is blind."
    ).toBe(true);

    const types = route53RecordTypes();
    expect(
      types.filter((t) => t === "MX"),
      "SES identity sets a MAIL FROM domain but the Route53 branch creates no " +
        "MX record for it, so MAIL FROM stays PENDING and bounce handling " +
        "never routes through the customer's own subdomain."
    ).toHaveLength(1);
    expect(
      types.filter((t) => t === "TXT"),
      "SES identity sets a MAIL FROM domain but the Route53 branch creates no " +
        "SPF TXT record for it, so MAIL FROM stays PENDING and SPF does not align."
    ).toHaveLength(1);
  });

  test("all three DKIM CNAMEs are still created", () => {
    expect(
      route53RecordTypes().filter((t) => t === "CNAME"),
      "SES DKIM signing needs all three CNAME tokens published; a partial set " +
        "leaves the domain unverified."
    ).toHaveLength(3);
  });
});

describe("api route auth coverage", () => {
  // Routes that are INTENTIONALLY public or self-authenticating (token/secret),
  // NOT built via createAuthenticatedRoutes. Adding a file here is a deliberate,
  // reviewable decision: confirm the route exposes no org-scoped data without
  // its own auth (signed token, webhook secret, or genuinely public).
  const PUBLIC_API_ROUTES = new Set([
    "apps/api/src/routes/health.ts",
    "apps/api/src/routes/tools.ts",
    "apps/api/src/routes/well-known.ts",
    "apps/api/src/routes/unsubscribe.ts",
    "apps/api/src/routes/preference-events.ts",
    "apps/api/src/routes/webhooks.ts",
    "apps/api/src/routes/agents-webhook.ts",
  ]);

  test("every route group is auth-wrapped or explicitly allow-listed public", () => {
    const files = findFiles("apps/api/src/routes/**/*.ts")
      .concat(findFiles("apps/api/src/(ee)/routes/**/*.ts"))
      .filter((f) => !(f.includes("__tests__") || f.includes(".test.")));

    const violations: string[] = [];
    for (const file of files) {
      if (PUBLIC_API_ROUTES.has(file)) {
        continue;
      }
      const content = readFile(file);
      // Match the export, not the bare name: an import or a comment that
      // mentions createAuthenticatedRoutes must not count as wrapped. An
      // exported factory counts only when it returns the wrapped group
      // directly: `return createAuthenticatedRoutes(` must open its body, so a
      // later or nested mention does not count.
      if (
        !/^export (?:const \w+ = |function \w+\([^{;]*\{\s*return )createAuthenticatedRoutes\(/m.test(
          content
        )
      ) {
        violations.push(
          `${file} — not built via createAuthenticatedRoutes and not in PUBLIC_API_ROUTES. ` +
            "If this route serves org-scoped data, wrap it with createAuthenticatedRoutes(). " +
            "If it is intentionally public/token-authed, add it to PUBLIC_API_ROUTES in this test."
        );
      }
    }

    expect(violations).toEqual([]);
  });

  test("PUBLIC_API_ROUTES has no stale entries", () => {
    const existing = new Set(
      findFiles("apps/api/src/routes/**/*.ts").concat(
        findFiles("apps/api/src/(ee)/routes/**/*.ts")
      )
    );
    const stale = [...PUBLIC_API_ROUTES].filter((f) => !existing.has(f));
    expect(stale).toEqual([]); // remove deleted/renamed files from the allow-list
  });
});
