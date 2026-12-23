/**
 * `wraps email templates migrate-variables`.
 *
 * The CLI has no engine, so `fetch` is a stand-in for the route: a quoted
 * `{"{{name}}"}` becomes `{name}`, and a dotted name counts as `engine-only`.
 * The command is a preview, so every run is checked to leave the temp project
 * as it found it, apart from the config loader's cache in `wraps/.wraps`.
 */

import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import {
  readdir,
  readFile,
  readlink,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { intro, log, outro, spinner } from "@clack/prompts";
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
  createProject,
  type Project,
} from "../../__tests__/helpers/fake-templates-api.js";
import { trackCommand, trackError } from "../../telemetry/events.js";
import {
  type ApiTarget,
  resolveApiTarget,
} from "../../utils/shared/api-target.js";
import { parseCliArgs } from "../../utils/shared/arg-parser.js";
import { setJsonMode } from "../../utils/shared/json-output.js";
import { templatesMigrateVariables } from "../email/templates/migrate-variables.js";

vi.mock("@clack/prompts");
vi.mock("../../telemetry/events.js", () => ({
  trackCommand: vi.fn(),
  trackError: vi.fn(),
}));
vi.mock("../../utils/shared/api-target.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../utils/shared/api-target.js")>();
  return { resolveApiTarget: vi.fn(), checkApiTarget: actual.checkApiTarget };
});

const TARGET: ApiTarget = {
  apiBase: "https://api.test",
  appUrl: "https://app.test",
  token: "wraps_test",
  tokenType: "api-key",
  selfhosted: false,
  loginCommand: "wraps auth login",
};

type Site = { line: number; column: number };
type Body = { source: string; path: string };

/** What the route would answer for the quoted placeholders in `source`. */
function codemod({ source }: Body) {
  const migrated: Array<{ site: Site; kind: string }> = [];
  const out = source
    .split("\n")
    .map((line, i) =>
      line.replace(/\{"\{\{([\w.]+)\}\}"\}/g, (_all, name, at) => {
        const kind = name.includes(".") ? "engine-only" : "bare";
        migrated.push({ site: { line: i + 1, column: at + 2 }, kind });
        return `{${name}}`;
      })
    )
    .join("\n");
  return { source: out, migrated, skipped: [] };
}

const json = (
  status: number,
  body: unknown,
  headers?: Record<string, string>
) => new Response(JSON.stringify(body), { status, headers });

type Sent = { url: string; headers: Record<string, string>; body: Body };

let sent: Sent[];
/** Return a Response to answer a request yourself; nothing to fall through. */
let answer: (
  body: Body
) => Response | undefined | Promise<Response | undefined>;
let project: Project;
// Removed together at the end: esbuild's service process keeps the cwd it
// started in, and every build fails once that directory is gone.
const projects: Project[] = [];
let previousCwd: string;
let stdout: ReturnType<typeof vi.spyOn>;

const BARE = '      <p>{"{{firstName}}"}</p>';
const DOTTED = '      <p>{"{{contact.company}}"}</p>';

const template = (...lines: string[]) =>
  [
    "export default function Email() {",
    "  return (",
    "    <div>",
    ...lines,
    "    </div>",
    "  );",
    "}",
    "",
  ].join("\n");

const importing = (from: string) =>
  [
    `import Other from "${from}";`,
    "export default function Email() {",
    "  return <Other />;",
    "}",
    "",
  ].join("\n");

async function write(files: Record<string, string>) {
  for (const [path, source] of Object.entries(files)) {
    await project.write(path, source);
  }
}

const sentPaths = () => sent.map((s) => s.body.path).sort();

/** Everything a person saw: clack output and plain stdout. */
function printed(): string {
  const clack = [
    log.info,
    log.warn,
    log.error,
    log.success,
    log.step,
    log.message,
    intro,
    outro,
  ].flatMap((fn) => vi.mocked(fn).mock.calls.map((c) => String(c[0])));
  return [...clack, ...stdout.mock.calls.map((c) => String(c[0]))].join("\n");
}

type FileResult = {
  path: string;
  migrated: Array<{ site: Site; kind: string }>;
  skipped: Array<{ site: Site; reason: string }>;
  error?: { code: string; message: string };
};

/** The one `--json` envelope printed. */
function envelope() {
  const lines = stdout.mock.calls.map((c) => String(c[0]));
  expect(lines).toHaveLength(1);
  return JSON.parse(lines[0]) as {
    success: boolean;
    command: string;
    data?: { dryRun: boolean; files: FileResult[] };
    error?: { code: string; message: string; suggestion: string };
  };
}

/** Every file, folder and link in the project, outside the loader's cache. */
async function snapshot(dir = project.root): Promise<Record<string, string>> {
  const all: Record<string, string> = {};
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (path === join(project.wraps, ".wraps")) {
      continue;
    }
    if (entry.isSymbolicLink()) {
      all[path] = `link to ${await readlink(path)}`;
    } else if (entry.isDirectory()) {
      Object.assign(all, { [path]: "folder" }, await snapshot(path));
    } else {
      all[path] = (await readFile(path)).toString("base64");
    }
  }
  return all;
}

async function run(
  options: Parameters<typeof templatesMigrateVariables>[0] = {}
): Promise<void> {
  const before = await snapshot();
  try {
    await templatesMigrateVariables(options);
  } finally {
    expect(await snapshot()).toEqual(before);
  }
}

beforeEach(async () => {
  vi.clearAllMocks();
  process.exitCode = undefined;
  setJsonMode(false);
  project = await createProject();
  projects.push(project);
  previousCwd = process.cwd();
  process.chdir(project.root);
  vi.mocked(spinner).mockReturnValue({
    start: vi.fn(),
    stop: vi.fn(),
    message: vi.fn(),
  });
  stdout = vi.spyOn(console, "log").mockImplementation(() => undefined);
  sent = [];
  answer = () => undefined;
  vi.mocked(resolveApiTarget).mockResolvedValue(TARGET);
  vi.stubGlobal(
    "fetch",
    vi.fn(
      async (
        url: string,
        init: { body: string; headers: Record<string, string> }
      ) => {
        const body = JSON.parse(init.body) as Body;
        sent.push({ url, headers: init.headers, body });
        return (await answer(body)) ?? json(200, codemod(body));
      }
    )
  );
});

afterEach(() => {
  process.chdir(previousCwd);
  stdout.mockRestore();
  vi.unstubAllGlobals();
  setJsonMode(false);
  process.exitCode = undefined;
});

afterAll(async () => {
  for (const p of projects) {
    await p.remove();
  }
});

describe("the preview", () => {
  it("prints the diff, engine-only sites included, and changes nothing", async () => {
    const source = template(BARE, DOTTED);
    await write({ "templates/welcome.tsx": source });

    await run();

    expect(sent).toHaveLength(1);
    expect(sent[0].url).toBe("https://api.test/v1/templates/migrate-variables");
    expect(sent[0].body).toEqual({ source, path: "templates/welcome.tsx" });
    const out = printed();
    expect(out).toContain('-      <p>{"{{firstName}}"}</p>');
    expect(out).toContain("+      <p>{firstName}</p>");
    expect(out).toContain('-      <p>{"{{contact.company}}"}</p>');
    expect(out).toContain("+      <p>{contact.company}</p>");
    expect(out).toContain(
      "Preview only: no template or library file was changed."
    );
    expect(process.exitCode).toBeUndefined();
  });

  it("says which sites can be made by hand and which not yet", async () => {
    await write({ "templates/welcome.tsx": template(BARE, DOTTED) });

    await run();

    const out = printed();
    expect(out).toContain("You can make 1 site by hand now: 4:11");
    expect(out).toContain(
      "Don't make 1 site yet, though the diff shows it: it needs the new template mode, which isn't on yet: 5:11"
    );
    expect(out).not.toContain("conditional");
  });

  it("offers nothing to make when every site is engine-only", async () => {
    await write({ "templates/welcome.tsx": template(DOTTED, DOTTED) });

    await run();

    const out = printed();
    expect(out).toContain(
      "Don't make 2 sites yet, though the diff shows them: they need the new template mode, which isn't on yet: 4:11, 5:11"
    );
    expect(out).not.toContain("by hand now");
    expect(process.exitCode).toBeUndefined();
  });

  it("lists a site the API skipped, with its reason", async () => {
    const source = template(BARE);
    await write({ "templates/welcome.tsx": source });
    answer = () =>
      json(200, {
        source,
        migrated: [],
        skipped: [{ site: { line: 4, column: 11 }, reason: "module export" }],
      });

    await run();

    expect(printed()).toContain("Skipped 4:11: module export");
  });

  it("sends each path relative to wraps/", async () => {
    await write({
      "templates/welcome.tsx": template(BARE),
      "templates/reset.ts": "export default function Reset() {}\n",
    });

    await run();

    expect(sentPaths()).toEqual([
      "templates/reset.ts",
      "templates/welcome.tsx",
    ]);
  });
});

describe("flags", () => {
  it.each([
    ["alone", ["--write"]],
    ["before a file", ["--write", "wraps/templates/a.tsx"]],
    ["after a file", ["wraps/templates/a.tsx", "--write"]],
    ["given a value", ["--write=true"]],
  ])("refuses --write %s and sends nothing", async (_where, args) => {
    await write({ "templates/a.tsx": template(BARE) });

    await expect(runArgs(...args)).rejects.toMatchObject({
      code: "INVALID_FLAG_USAGE",
      message: "migrate-variables doesn't take --write. Nothing was sent.",
    });
    expect(sent).toEqual([]);
  });

  it.each([
    ["a misspelled flag, which would swallow the file name", ["--wirte"]],
    ["a flag this command doesn't take", ["--template", "welcome"]],
  ])("refuses %s", async (_name, extra) => {
    await write({ "templates/welcome.tsx": template(BARE) });

    await expect(runArgs(...extra)).rejects.toMatchObject({
      code: "INVALID_FLAG_USAGE",
    });

    expect(sent).toEqual([]);
  });

  it("names the whole token when a known flag has the wrong form", async () => {
    await write({ "templates/welcome.tsx": template(BARE) });

    await expect(runArgs("--dry-run=true")).rejects.toMatchObject({
      message:
        "migrate-variables doesn't take --dry-run=true. Nothing was sent.",
    });
    expect(sent).toEqual([]);
  });

  it("takes the flags it documents", async () => {
    await write({ "templates/welcome.tsx": template(BARE) });

    await runArgs("--token", "wraps_other", "--dry-run", "--json", "--verbose");

    expect(sent).toHaveLength(1);
  });
});

describe("which files are sent", () => {
  it("takes named files, relative to the current directory or to wraps/", async () => {
    await write({
      "templates/a.tsx": template(BARE),
      "templates/b.tsx": template(BARE),
      "templates/c.tsx": template(BARE),
    });

    await run({
      files: ["wraps/templates/a.tsx", "templates/b.tsx"],
    });

    expect(sentPaths()).toEqual(["templates/a.tsx", "templates/b.tsx"]);
  });

  it("never sends a library file", async () => {
    await write({
      "templates/_shared.tsx": template(BARE),
      "templates/_components/footer.tsx": template(BARE),
      "brand.ts": "export default {};\n",
      "templates/welcome.tsx": template(BARE),
    });

    await run();
    expect(sentPaths()).toEqual(["templates/welcome.tsx"]);

    sent = [];
    await expect(
      run({
        files: [
          "wraps/templates/_shared.tsx",
          "wraps/templates/_components/footer.tsx",
          "wraps/brand.ts",
        ],
      })
    ).rejects.toMatchObject({ code: "MIGRATION_INCOMPLETE" });

    expect(sent).toEqual([]);
    expect(printed()).toContain("not a template file in wraps/templates");
  });

  it.each([
    [
      "another template",
      { "templates/digest.tsx": importing("./welcome") },
      "templates/digest.tsx",
    ],
    [
      "a library file",
      {
        "templates/_wrap.tsx": 'export { default } from "./welcome";\n',
        "templates/digest.tsx": importing("./_wrap"),
      },
      "templates/_wrap.tsx",
    ],
    [
      "a tsconfig path alias",
      {
        "tsconfig.json": JSON.stringify({
          compilerOptions: { baseUrl: ".", paths: { "@/*": ["./*"] } },
        }),
        "templates/digest.tsx": importing("@/templates/welcome"),
      },
      "templates/digest.tsx",
    ],
    [
      "an import it never uses",
      {
        "templates/digest.tsx": `import Unused from "./welcome";\nexport default function D() { return <div />; }\n`,
      },
      "templates/digest.tsx",
    ],
  ])(
    "refuses a template imported by %s, naming the importer",
    async (_name, extra, importer) => {
      await write({
        "templates/welcome.tsx": template(BARE),
        ...(extra as Record<string, string>),
      });

      await expect(run()).rejects.toMatchObject({
        code: "MIGRATION_INCOMPLETE",
      });

      expect(sentPaths()).not.toContain("templates/welcome.tsx");
      expect(printed()).toContain(`wraps/${importer} imports it`);
    }
  );

  it("finds an importer that wasn't named", async () => {
    await write({
      "templates/welcome.tsx": template(BARE),
      "templates/digest.tsx": importing("./welcome"),
    });

    await expect(
      run({ files: ["wraps/templates/welcome.tsx"] })
    ).rejects.toThrow();

    expect(sent).toEqual([]);
  });

  it("sends nothing when a template's imports can't be read", async () => {
    await write({
      "templates/welcome.tsx": template(BARE),
      "templates/broken.tsx": importing("./missing"),
    });

    await expect(run()).rejects.toMatchObject({
      code: "IMPORTS_UNREADABLE",
      message: expect.stringContaining("wraps/templates/broken.tsx"),
    });

    expect(sent).toEqual([]);
  });

  it("says another templatesDir isn't supported and sends nothing", async () => {
    await write({
      "wraps.config.ts":
        'export default { org: "acme", templatesDir: "./emails" };\n',
      "emails/welcome.tsx": template(BARE),
    });

    await expect(run()).rejects.toMatchObject({
      code: "UNSUPPORTED_TEMPLATES_DIR",
      message: expect.stringContaining("isn't supported"),
    });

    expect(sent).toEqual([]);
  });

  it("does not send a symlinked template", async () => {
    await write({ "shared/real.tsx": template(BARE) });
    await symlink(
      join(project.wraps, "shared/real.tsx"),
      join(project.wraps, "templates/welcome.tsx")
    );

    await expect(run()).rejects.toThrow();

    expect(sent).toEqual([]);
    expect(printed()).toContain("is a symlink");
  });

  it("does not send a file that isn't UTF-8", async () => {
    const file = join(project.wraps, "templates/welcome.tsx");
    const bytes = Buffer.concat([
      Buffer.from("// caf"),
      Buffer.from([0xe9, 0x0a]),
      Buffer.from(template(BARE)),
    ]);
    await writeFile(file, bytes);

    await expect(run()).rejects.toThrow();

    expect(sent).toEqual([]);
    expect(await readFile(file)).toEqual(bytes);
  });

  it("names a file over the size cap and says what to do; the rest go", async () => {
    await write({
      "templates/big.tsx": `${"//".padEnd(512_001, "x")}\n`,
      "templates/welcome.tsx": template(BARE),
    });

    await expect(run()).rejects.toThrow();

    expect(sentPaths()).toEqual(["templates/welcome.tsx"]);
    expect(printed()).toContain(
      "wraps/templates/big.tsx: it is over 512,000 characters"
    );
    expect(printed()).toContain("Split it, then run the command again.");
  });
});

describe("the API", () => {
  it("asks for no token and sends nothing without one", async () => {
    await write({ "templates/welcome.tsx": template(BARE) });
    vi.mocked(resolveApiTarget).mockResolvedValue({ ...TARGET, token: null });

    await expect(run()).rejects.toMatchObject({
      code: "NOT_AUTHENTICATED",
      suggestion: "Run: wraps auth login",
    });
    expect(sent).toEqual([]);
  });

  it("uses the resolved target and the config's organization", async () => {
    await write({ "templates/welcome.tsx": template(BARE) });
    vi.mocked(resolveApiTarget).mockResolvedValue({
      ...TARGET,
      tokenType: "session",
      organizations: [
        { id: "org_2", name: "Other", slug: "other" },
        { id: "org_1", name: "Acme", slug: "acme" },
      ],
    });

    await run({ token: "flag-token" });

    expect(resolveApiTarget).toHaveBeenCalledWith({ token: "flag-token" });
    expect(sent[0].headers).toMatchObject({
      Authorization: "Bearer wraps_test",
      "X-Organization-Id": "org_1",
    });
  });

  it("reports the rollout gate's 404", async () => {
    await write({ "templates/welcome.tsx": template(BARE) });
    answer = () => json(404, { error: "Not found" });

    await expect(run()).rejects.toMatchObject({
      code: "NOT_AVAILABLE",
      message: expect.stringContaining("not available for this account"),
    });
  });

  it.each([
    [401, "NOT_AUTHENTICATED"],
    [403, "FORBIDDEN"],
    [500, "SERVER_ERROR"],
  ])("maps %i to %s and names the file", async (status, code) => {
    await write({
      "templates/a.tsx": template(BARE),
      "templates/b.tsx": template(BARE),
    });
    answer = (body) =>
      body.path === "templates/b.tsx" ? json(status, {}) : undefined;

    await expect(run()).rejects.toMatchObject({
      code,
      message: expect.stringMatching(/Stopped at wraps\/templates\/b\.tsx\.$/),
    });
  });

  it("reports a request that gets no answer", async () => {
    await write({ "templates/welcome.tsx": template(BARE) });
    answer = () => {
      throw new TypeError("fetch failed");
    };

    await expect(run()).rejects.toMatchObject({
      code: "NETWORK_ERROR",
    });
  });

  it("waits out a 429 and sends the file again", async () => {
    await write({ "templates/welcome.tsx": template(BARE) });
    let tries = 0;
    answer = () => {
      tries += 1;
      return tries === 1 ? json(429, {}, { "Retry-After": "0" }) : undefined;
    };

    await run();

    expect(sent).toHaveLength(2);
  });

  it("names the file and what to do when the rate limit holds", async () => {
    await write({
      "templates/a.tsx": template(BARE),
      "templates/b.tsx": template(BARE),
    });
    answer = (body) =>
      body.path === "templates/b.tsx"
        ? json(429, {}, { "Retry-After": "0" })
        : undefined;

    await expect(run()).rejects.toMatchObject({
      code: "RATE_LIMITED",
      message: expect.stringContaining("templates/b.tsx"),
      suggestion: expect.stringContaining("Wait a minute"),
    });
  });

  it.each([400, 413, 422])(
    "names the file the API refused with %i and goes on",
    async (status) => {
      await write({
        "templates/a.tsx": template(BARE),
        "templates/b.tsx": template(BARE),
      });
      answer = (body) =>
        body.path === "templates/a.tsx"
          ? json(status, { error: "template.tsx: Unexpected token (1:1)" })
          : undefined;

      await expect(run()).rejects.toMatchObject({
        code: "MIGRATION_INCOMPLETE",
      });

      expect(sentPaths()).toEqual(["templates/a.tsx", "templates/b.tsx"]);
      expect(printed()).toContain("wraps/templates/a.tsx: the API refused it");
    }
  );
});

describe("--json and telemetry", () => {
  it("gives per-file results", async () => {
    await write({ "templates/welcome.tsx": template(BARE, DOTTED) });
    setJsonMode(true);

    await run();

    expect(envelope()).toEqual({
      success: true,
      command: "email.templates.migrate-variables",
      data: {
        dryRun: true,
        files: [
          {
            path: "templates/welcome.tsx",
            migrated: [
              { site: { line: 4, column: 11 }, kind: "bare" },
              { site: { line: 5, column: 11 }, kind: "engine-only" },
            ],
            skipped: [],
          },
        ],
      },
    });
  });

  it("gives the results with the error, and no source", async () => {
    await write({
      "templates/welcome.tsx": template(BARE),
      "templates/digest.tsx": importing("./welcome"),
    });
    setJsonMode(true);

    await run();

    const out = envelope();
    expect(out.success).toBe(false);
    expect(out.command).toBe("email.templates.migrate-variables");
    expect(out.error?.code).toBe("MIGRATION_INCOMPLETE");
    expect(out.data?.files).toContainEqual(
      expect.objectContaining({
        path: "templates/welcome.tsx",
        error: expect.objectContaining({ code: "IMPORTED" }),
      })
    );
    expect(JSON.stringify(out)).not.toContain("{{firstName}}");
    expect(process.exitCode).toBe(1);
  });

  it("gives an error envelope for a failure before any result", async () => {
    await write({ "templates/welcome.tsx": template(BARE) });
    answer = () => json(404, { error: "Not found" });
    setJsonMode(true);

    await run();

    expect(envelope().error?.code).toBe("NOT_AVAILABLE");
    expect(process.exitCode).toBe(1);
  });

  it("puts no path, source or variable name in telemetry", async () => {
    await write({ "templates/secret-launch.tsx": template(BARE, DOTTED) });
    setJsonMode(true);

    await run();
    answer = () => json(404, {});
    await run();

    const tracked = JSON.stringify([
      vi.mocked(trackCommand).mock.calls,
      vi.mocked(trackError).mock.calls,
    ]);
    expect(tracked).toContain("email:templates:migrate-variables");
    expect(tracked).toContain("NOT_AVAILABLE");
    for (const private_ of ["secret-launch", "firstName", "company", "<p>"]) {
      expect(tracked).not.toContain(private_);
    }
  });
});

/** Run the command the way cli.ts does, from the raw arguments. */
function runArgs(...args: string[]) {
  const argv = ["email", "templates", "migrate-variables", ...args];
  const { sub: positionals, flags } = parseCliArgs(["node", "wraps", ...argv]);
  return run({
    files: positionals.slice(3),
    token: flags.token,
    argv,
  });
}

describe("--token without a value", () => {
  it.each([
    [
      "followed by a flag, as an unset variable leaves it",
      ["--token", "--template", "wraps/templates/a.tsx"],
    ],
    ["last", ["--token"]],
    ["empty after =", ["--token="]],
    ["an empty string", ["--token", ""]],
    ["followed by a dash", ["--token", "-odd-token"]],
    ["given a dash after =", ["--token=-x"]],
  ])("is refused when %s", async (_name, args) => {
    await write({
      "templates/a.tsx": template(BARE),
      "templates/b.tsx": template(BARE),
    });

    await expect(runArgs(...args)).rejects.toMatchObject({
      code: "INVALID_FLAG_USAGE",
      message: "--token needs a value. Nothing was sent.",
    });

    expect(sent).toEqual([]);
  });

  it("is taken when it has one", async () => {
    await write({ "templates/a.tsx": template(BARE) });

    await runArgs("--token=wraps_key", "wraps/templates/a.tsx");

    expect(sentPaths()).toEqual(["templates/a.tsx"]);
  });
});

const CASE_INSENSITIVE = (() => {
  const dir = mkdtempSync(join(tmpdir(), "wraps-case-"));
  writeFileSync(join(dir, "a"), "");
  const insensitive = existsSync(join(dir, "A"));
  rmSync(dir, { recursive: true, force: true });
  return insensitive;
})();

// Two names that differ only in case are one file on macOS and Windows.
describe.skipIf(CASE_INSENSITIVE)("names that differ only in case", () => {
  const DIGEST = { "templates/digest.tsx": template(BARE) };

  async function expectStopped(first: string, second: string) {
    await expect(run()).rejects.toMatchObject({
      code: "IMPORTS_UNREADABLE",
      message: expect.stringMatching(
        new RegExp(
          `${first} and ${second} differ only in case.*Nothing was sent\\.$`
        )
      ),
      suggestion: expect.stringContaining("Rename one of the two"),
    });
    expect(sent).toEqual([]);
  }

  it.each([
    ["welcome.tsx", "Welcome.tsx"],
    ["Welcome.tsx", "welcome.tsx"],
  ])(
    "stops when %s imports a template and %s is plain",
    async (importer, plain) => {
      await write({
        ...DIGEST,
        [`templates/${importer}`]: importing("./digest"),
        [`templates/${plain}`]: template(BARE),
      });

      await expectStopped(
        "wraps/templates/Welcome.tsx",
        "wraps/templates/welcome.tsx"
      );
    }
  );

  it("stops for two templates that nothing imports", async () => {
    await write({
      "templates/Welcome.tsx": template(BARE),
      "templates/welcome.tsx": template(BARE),
    });

    await expectStopped(
      "wraps/templates/Welcome.tsx",
      "wraps/templates/welcome.tsx"
    );
  });

  it.each([
    ["card.tsx", "Card.tsx"],
    ["Card.tsx", "card.tsx"],
  ])(
    "stops when the library file %s imports a template and %s is plain",
    async (importer, plain) => {
      await write({
        ...DIGEST,
        "templates/promo.tsx": importing("./_components/card"),
        [`templates/_components/${importer}`]: importing("../digest"),
        [`templates/_components/${plain}`]:
          "export default function Card() {\n  return <div />;\n}\n",
      });

      await expectStopped(
        "wraps/templates/_components/Card.tsx",
        "wraps/templates/_components/card.tsx"
      );
    }
  );

  it("stops for two folders, one of them imported", async () => {
    await write({
      ...DIGEST,
      "templates/promo.tsx": importing("./_components/card"),
      "templates/_components/card.tsx": importing("../digest"),
      "templates/_Components/other.ts": "export const other = 1;\n",
    });

    await expectStopped(
      "wraps/templates/_Components",
      "wraps/templates/_components"
    );
  });

  it("goes ahead with twins that no template reaches", async () => {
    await write({
      ...DIGEST,
      "templates/_components/card.ts": "export const card = 1;\n",
      "templates/_components/Card.ts": "export const card = 2;\n",
      "scratch/a.ts": "export const a = 1;\n",
      "scratch/A.ts": "export const a = 2;\n",
    });

    await run();

    expect(sentPaths()).toEqual(["templates/digest.tsx"]);
  });
});

describe("messages", () => {
  it.each([
    ["a file outside wraps/", "src/foo.tsx", "not a template file"],
    ["a file that doesn't exist", "wraps/templates/typo.tsx", "no such file."],
  ])("names %s as it was typed", async (_name, typed, reason) => {
    await write({ "templates/welcome.tsx": template(BARE) });
    await project.write("../src/foo.tsx", "");
    setJsonMode(true);

    await run({ files: [typed] });

    const out = envelope();
    expect(out.data?.files.map((f) => f.path)).toEqual([typed]);
    expect(out.error).toMatchObject({
      message: `1 file(s) could not be migrated: ${typed}.`,
    });
    expect(out.data?.files[0].error?.message).toContain(reason);
  });

  it("points a 404 at the API address and its version too", async () => {
    await write({ "templates/welcome.tsx": template(BARE) });
    answer = () => json(404, { error: "Not found" });

    await expect(run()).rejects.toMatchObject({
      code: "NOT_AVAILABLE",
      suggestion: expect.stringMatching(/WRAPS_API_URL.*version/),
    });
  });
});

describe("kept as they are", () => {
  it("sends a byte order mark and CRLF line endings as they are", async () => {
    const bom = String.fromCharCode(0xfeff);
    const source = bom + template(BARE).replaceAll("\n", "\r\n");
    await write({ "templates/welcome.tsx": source });

    await run();

    expect(sent[0].body.source).toBe(source);
  });

  it.each([
    ["no source", { migrated: [], skipped: [] }],
    ["a site with no position", { source: "x", migrated: [{}], skipped: [] }],
    ["no skipped list", { source: "x", migrated: [] }],
  ])("refuses a 200 with %s", async (_name, body) => {
    await write({ "templates/welcome.tsx": template(BARE) });
    answer = () => json(200, body);

    await expect(run()).rejects.toMatchObject({
      code: "API_ERROR",
    });
  });

  it("sends a file named twice once", async () => {
    await write({ "templates/welcome.tsx": template(BARE) });

    await run({
      files: ["wraps/templates/welcome.tsx", "templates/welcome.tsx"],
    });

    expect(sentPaths()).toEqual(["templates/welcome.tsx"]);
  });

  it("refuses an imported template that another template links to", async () => {
    await write({
      "templates/digest.tsx": importing("./welcome"),
      "templates/welcome.tsx": template(BARE),
    });
    await symlink("welcome.tsx", join(project.root, "wraps/templates/zz.tsx"));

    await expect(run()).rejects.toMatchObject({
      code: "MIGRATION_INCOMPLETE",
    });

    expect(sentPaths()).toEqual(["templates/digest.tsx"]);
  });

  it.each([
    [
      "a dynamic import",
      {
        "templates/digest.tsx":
          'export default async () => (await import("./welcome")).default;\n',
      },
      "wraps/templates/digest.tsx",
    ],
    [
      "an index file",
      {
        "templates/digest.tsx": importing("./shared"),
        "templates/shared/index.ts": 'export { default } from "../welcome";\n',
      },
      "wraps/templates/shared/index.ts",
    ],
  ])(
    "refuses a template imported through %s",
    async (_name, files, importer) => {
      await write({ ...files, "templates/welcome.tsx": template(BARE) });

      await expect(run()).rejects.toMatchObject({
        code: "MIGRATION_INCOMPLETE",
      });

      expect(printed()).toContain(
        `wraps/templates/welcome.tsx: ${importer} imports it, so it was not sent`
      );
    }
  );
});

describe("the project's own package name", () => {
  const WELCOME = { "templates/welcome.tsx": template(BARE) };

  it.each([
    ["the name", "acme", "acme"],
    ["a path under the name", "acme", "acme/emails/welcome"],
    ["a scoped name", "@acme/mail", "@acme/mail/welcome"],
  ])("sends nothing when a template imports %s", async (_what, name, spec) => {
    await write({
      ...WELCOME,
      "templates/digest.tsx": importing(spec),
      "../package.json": JSON.stringify({ name }),
    });

    await expect(run()).rejects.toMatchObject({
      code: "IMPORTS_UNREADABLE",
      message: expect.stringContaining(
        `wraps/templates/digest.tsx imports "${spec}"`
      ),
    });

    expect(sent).toEqual([]);
  });

  it("reads the name from wraps/package.json first", async () => {
    await write({
      ...WELCOME,
      "templates/digest.tsx": importing("emails/welcome"),
      "package.json": JSON.stringify({ name: "emails" }),
      "../package.json": JSON.stringify({ name: "acme" }),
    });

    await expect(run()).rejects.toMatchObject({
      code: "IMPORTS_UNREADABLE",
    });
  });

  it.each([
    ["another package is imported", JSON.stringify({ name: "acme" })],
    ["package.json has no name", "{}"],
    ["there is no package.json", null],
  ])("goes ahead when %s", async (_when, manifest) => {
    if (manifest === null) {
      await rm(join(project.root, "package.json"), { force: true });
    } else {
      await write({ "../package.json": manifest });
    }
    await write({
      ...WELCOME,
      "templates/digest.tsx": [
        'import { Html } from "acme-ui";',
        "export default function Digest() {",
        "  return <Html />;",
        "}",
        "",
      ].join("\n"),
    });

    await run();

    expect(sentPaths()).toContain("templates/welcome.tsx");
  });
});

describe("the project's package.json", () => {
  const BOM = String.fromCharCode(0xfeff);
  const projectWith = (manifest: string, imported: string) =>
    write({
      "../package.json": manifest,
      "templates/welcome.tsx": template(BARE),
      "templates/digest.tsx": [
        `import { Html } from "${imported}";`,
        "export default function Digest() {",
        "  return <Html />;",
        "}",
        "",
      ].join("\n"),
    });

  it("is read past a byte order mark", async () => {
    await projectWith(`${BOM}{"name":"acme"}`, "acme/welcome");

    await expect(run()).rejects.toMatchObject({
      code: "IMPORTS_UNREADABLE",
      message: expect.stringContaining(
        'wraps/templates/digest.tsx imports "acme/welcome"'
      ),
    });

    expect(sent).toEqual([]);
  });

  it("lets an ordinary project with a byte order mark migrate", async () => {
    await projectWith(`${BOM}{"name":"acme"}`, "acme-ui");

    await run();

    expect(sentPaths()).toContain("templates/welcome.tsx");
  });

  it.each([
    ["is not JSON", async () => projectWith("{ name: acme", "acme-ui")],
    [
      "is a folder",
      async () => {
        await write({ "../package.json/keep": "" });
        await write({ "templates/welcome.tsx": template(BARE) });
      },
    ],
  ])("stops the run when it %s", async (_what, setUp) => {
    await setUp();

    await expect(run()).rejects.toMatchObject({
      code: "IMPORTS_UNREADABLE",
      message: expect.stringMatching(
        /package\.json can't be read.*Nothing was sent\.$/
      ),
      suggestion: expect.stringContaining("Fix package.json"),
    });

    expect(sent).toEqual([]);
  });
});

describe("an import path built from a variable", () => {
  const computed = (expression: string) =>
    [
      'const name = ["welcome"][0];',
      `export default async () => ${expression};`,
      "",
    ].join("\n");

  // The forms push can render: esbuild bundles every file the pattern matches.
  it.each([
    ["a template literal", "import(`./${name}.tsx`)", "./**/*.tsx"],
    ["concatenation", 'import("./" + name + ".tsx")', "./**/*.tsx"],
    ["require", "require(`./${name}.tsx`)", "./**/*.tsx"],
    [
      "a ../ pattern",
      "import(`../templates/${name}.tsx`)",
      "../templates/**/*.tsx",
    ],
  ])("sends nothing for %s", async (_form, expression, pattern) => {
    await write({
      "templates/welcome.tsx": template(BARE),
      "templates/digest.tsx": computed(expression),
    });

    await expect(run()).rejects.toMatchObject({
      code: "IMPORTS_UNREADABLE",
      message: expect.stringContaining(
        `wraps/templates/digest.tsx builds an import path from a variable (${pattern})`
      ),
    });

    expect(sent).toEqual([]);
  });

  it("sends nothing when a library file holds it", async () => {
    await write({
      "templates/welcome.tsx": template(BARE),
      "templates/digest.tsx": importing("./_components/loader"),
      "templates/_components/loader.ts": computed("import(`../${name}.tsx`)"),
    });

    await expect(run()).rejects.toMatchObject({
      code: "IMPORTS_UNREADABLE",
      message: expect.stringContaining(
        "wraps/templates/_components/loader.ts builds an import path from a variable"
      ),
    });

    expect(sent).toEqual([]);
  });

  it("goes ahead with the imports an ordinary project has", async () => {
    await write({
      "../package.json": JSON.stringify({
        name: "acme",
        imports: { "#lib/*": "./wraps/templates/_components/*.ts" },
      }),
      "templates/welcome.tsx": template(BARE),
      "templates/_components/header.ts": "export const header = 1;\n",
      "templates/_components/footer.ts": "export const footer = 2;\n",
      "templates/_components/types.ts": "export type Props = { a: string };\n",
      "templates/digest.tsx": [
        'import { join } from "node:path";',
        'import { Html } from "acme-ui";',
        'import { footer } from "#lib/footer";',
        'import { header } from "./_components/header";',
        // Used only as a type, and never used: with the project's own
        // compiler settings esbuild lists both as external.
        'import { Props } from "./_components/types";',
        'import unused from "./_components/footer";',
        "export type DigestProps = Props;",
        'export const lazy = () => import("./_components/header");',
        "export default function Digest() {",
        "  return <Html>{join(header, footer)}</Html>;",
        "}",
        "",
      ].join("\n"),
    });

    await run();

    expect(sentPaths()).toEqual([
      "templates/digest.tsx",
      "templates/welcome.tsx",
    ]);
  });
});
