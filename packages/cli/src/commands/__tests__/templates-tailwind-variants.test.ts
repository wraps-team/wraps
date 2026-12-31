/**
 * `push` and `preview` bundle a template with the customer's own
 * `@react-email/tailwind`, which lacks the patch this workspace applies. So each
 * test builds a customer install in a temp project: the installed package with
 * the patch reversed, which is byte for byte what npm publishes.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  appendFileSync,
  cpSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import * as clack from "@clack/prompts";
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
import { tailwindVariantsPlugin } from "../../utils/email/tailwind-variants.js";
import { compileForPreview } from "../../utils/email/template-compiler.js";
import { resolveApiTarget } from "../../utils/shared/api-target.js";
import { validateAWSCredentialsWithDetails } from "../../utils/shared/aws.js";
import { setJsonMode } from "../../utils/shared/json-output.js";
import { templatesPush } from "../email/templates/push.js";

const { sesSend, unreadable } = vi.hoisted(() => ({
  sesSend: vi.fn(),
  unreadable: { path: undefined as RegExp | undefined },
}));

vi.mock("@clack/prompts", () => ({
  intro: vi.fn(),
  log: {
    info: vi.fn(),
    success: vi.fn(),
    error: vi.fn(),
    warn: vi.fn(),
    step: vi.fn(),
  },
  spinner: () => ({ start: () => {}, stop: () => {}, message: () => {} }),
}));
// Yarn Plug'n'Play keeps packages in zips: esbuild reads into them, Node's `fs`
// can't. This makes one path unreadable to the plugin and leaves esbuild be.
vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  const readFileSync = ((...args: Parameters<typeof fs.readFileSync>) => {
    if (unreadable.path?.test(String(args[0]))) {
      throw Object.assign(new Error("ENOTDIR"), { code: "ENOTDIR" });
    }
    return fs.readFileSync(...args);
  }) as typeof fs.readFileSync;
  return { ...fs, readFileSync, default: { ...fs, readFileSync } };
});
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
    constructor(readonly input: unknown) {}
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

// ── The customer's install ──

const here = dirname(fileURLToPath(import.meta.url));
const PATCH = join(
  here,
  "../../../../../patches/@react-email__tailwind@2.0.7.patch"
);
const PUBLISHED_MJS =
  "29f7e85b9ea29cf51603cc8913aab8cf88cee143d85229cff531f72bf9d56dd8";

/** The package directory of one the CLI's own tests resolve. */
const installed = (name: string) =>
  dirname(dirname(realpathSync(createRequire(import.meta.url).resolve(name))));

function setVersion(packageDir: string, version: string) {
  const file = join(packageDir, "package.json");
  const json = JSON.parse(readFileSync(file, "utf-8"));
  writeFileSync(file, JSON.stringify({ ...json, version }));
}

/**
 * `@react-email/components` and the unpatched tailwind package are real copies:
 * a symlinked components would resolve the workspace's patched sibling.
 */
function installEmailPackages(
  root: string,
  versions: { tailwind?: string; tailwindcss?: string } = {}
) {
  const modules = join(root, "node_modules");
  const components = installed("@react-email/components");
  const tailwind = installed("@react-email/tailwind");
  const siblings = join(components, "../..");
  const link = (name: string, from: string) => {
    mkdirSync(dirname(join(modules, name)), { recursive: true });
    symlinkSync(realpathSync(from), join(modules, name), "dir");
  };

  const copy = join(modules, "@react-email/tailwind");
  cpSync(tailwind, copy, { recursive: true });
  execFileSync("git", ["apply", "-R", PATCH], { cwd: copy });
  const published = createHash("sha256")
    .update(readFileSync(join(copy, "dist/index.mjs")))
    .digest("hex");
  expect(published).toBe(PUBLISHED_MJS);

  cpSync(components, join(modules, "@react-email/components"), {
    recursive: true,
  });
  const { dependencies } = JSON.parse(
    readFileSync(join(components, "package.json"), "utf-8")
  );
  for (const name of Object.keys(dependencies)) {
    if (name !== "@react-email/tailwind") {
      link(name, join(siblings, name));
    }
  }
  link("react", join(siblings, "react"));

  const tailwindcss = join(tailwind, "../../tailwindcss");
  if (versions.tailwindcss) {
    cpSync(realpathSync(tailwindcss), join(modules, "tailwindcss"), {
      recursive: true,
    });
    setVersion(join(modules, "tailwindcss"), versions.tailwindcss);
  } else {
    link("tailwindcss", tailwindcss);
  }

  if (versions.tailwind) {
    setVersion(copy, versions.tailwind);
    // An older release is other bytes: nothing to swap.
    for (const file of ["index.mjs", "index.cjs"]) {
      appendFileSync(join(copy, "dist", file), "\n");
    }
  }
  return copy;
}

// ── Templates and assertions ──

const CLASSES = "sm:hidden dark:bg-black max-[480px]:block";

const element = `
  <Tailwind>
    <Html>
      <Head />
      <Body>
        <Text className="${CLASSES}">hi</Text>
      </Body>
    </Html>
  </Tailwind>`;

const esmTemplate = `import { Body, Head, Html, Tailwind, Text } from "@react-email/components";
export default function Welcome() { return (${element}); }
`;

const cjsTemplate = `const { Body, Head, Html, Tailwind, Text } = require("@react-email/components");
export default function Welcome() { return (${element}); }
`;

const paragraph = (html: string) => /<p\b[^>]*>/.exec(html)?.[0] ?? "";

function expectConditional(html: string) {
  expect(paragraph(html)).not.toBe("");
  expect(paragraph(html)).not.toMatch(/display:|background-color:/);
  expect(html).toMatch(
    /@media[^{]*min-width:\s*40rem[^{]*\{\s*\.sm_hidden\{display:\s*none/
  );
  expect(html).toMatch(
    /@media[^{]*prefers-color-scheme:\s*dark[^{]*\{\s*\.dark_bg-black\{background-color:/
  );
  expect(html).toMatch(
    /@media[^{]*max-width:\s*480px[^{]*\{\s*\.max-480px_block\{display:\s*block/
  );
}

/** What the published package does to these classes. */
function expectInlined(html: string) {
  expect(paragraph(html)).toMatch(/display:block;background-color:/);
  expect(html).not.toContain("@media");
}

const WARNING = /every screen size and mode/;

const warnings = () =>
  vi
    .mocked(clack.log.warn)
    .mock.calls.map(([message]) => String(message))
    .filter((message) => WARNING.test(message));

describe("Tailwind variant classes in a customer's install", () => {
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
    vi.mocked(resolveApiTarget).mockResolvedValue({
      token: null,
      apiBase: "https://api.test",
      appUrl: "https://app.test",
      loginCommand: "wraps auth login",
      selfhosted: false,
    });
    vi.mocked(validateAWSCredentialsWithDetails).mockResolvedValue({
      identity: { accountId: "123456789012" },
    } as never);
    sesSend.mockResolvedValue({});

    project = await createProject();
    projects.push(project);
    previousCwd = process.cwd();
    process.chdir(project.root);
  });

  afterEach(() => {
    unreadable.path = undefined;
    process.chdir(previousCwd);
    setJsonMode(false);
    process.exitCode = undefined;
    vi.restoreAllMocks();
  });

  async function preview(
    template: string,
    plugin = tailwindVariantsPlugin((message) => clack.log.warn(message))
  ) {
    await project.write("templates/welcome.tsx", template);
    const { html } = await compileForPreview(
      join(project.wraps, "templates/welcome.tsx"),
      "welcome",
      project.wraps,
      plugin
    );
    return html;
  }

  /** The HTML `push` hands SES. */
  async function push() {
    await templatesPush({});
    return sesSend.mock.calls.map(
      ([command]) => command.input.TemplateContent.Html as string
    );
  }

  it("push sends them to SES as media queries", async () => {
    installEmailPackages(project.root);
    await project.write("templates/welcome.tsx", esmTemplate);

    const [html] = await push();

    expectConditional(html as string);
    expect(warnings()).toEqual([]);
  });

  it("preview renders them as media queries", async () => {
    installEmailPackages(project.root);

    expectConditional(await preview(esmTemplate));
    expect(warnings()).toEqual([]);
  });

  it("repairs the CommonJS build a require() reaches", async () => {
    installEmailPackages(project.root);

    expectConditional(await preview(cjsTemplate));
  });

  it("loads a file with any other hash as it is", async () => {
    const copy = installEmailPackages(project.root);
    appendFileSync(join(copy, "dist/index.mjs"), "\n// the customer's edit\n");

    expectInlined(await preview(esmTemplate));
  });

  it("push warns once for a pair it cannot repair", async () => {
    installEmailPackages(project.root, { tailwind: "2.0.5" });
    await project.write("templates/welcome.tsx", esmTemplate);
    await project.write("templates/receipt.tsx", esmTemplate);

    const sent = await push();

    expect(sent).toHaveLength(2);
    expect(warnings()).toHaveLength(1);
    expect(warnings()[0]).toContain("@react-email/components to 1.0.12");
  });

  it("push --json stays one JSON document for that pair", async () => {
    installEmailPackages(project.root, { tailwind: "2.0.5" });
    await project.write("templates/welcome.tsx", esmTemplate);
    setJsonMode(true);

    await push();

    expect(stdout).toHaveLength(1);
    expect(JSON.parse(stdout[0] as string).success).toBe(true);
    expect(warnings()).toEqual([]);
  });

  it("preview warns once however often it recompiles", async () => {
    installEmailPackages(project.root, { tailwind: "2.0.0" });
    const plugin = tailwindVariantsPlugin((message) => clack.log.warn(message));

    await preview(esmTemplate, plugin);
    await preview(esmTemplate, plugin);

    expect(warnings()).toHaveLength(1);
  });

  it("says nothing for tailwindcss 4.3.2", async () => {
    installEmailPackages(project.root, {
      tailwind: "2.0.5",
      tailwindcss: "4.3.2",
    });

    await preview(esmTemplate);

    expect(warnings()).toEqual([]);
  });

  it.each([
    ["the package's entry", "@react-email/tailwind/dist/index\\.mjs", {}],
    [
      "its package.json",
      "@react-email/tailwind/package\\.json",
      { tailwind: "2.0.5" },
    ],
    [
      "tailwindcss's package.json",
      "tailwindcss/package\\.json",
      { tailwind: "2.0.5" },
    ],
  ])(
    "loads the package as before when %s can't be read",
    async (_name, file, versions) => {
      installEmailPackages(project.root, versions);
      // The customer's copy only, never the workspace's that the CLI reads.
      unreadable.path = new RegExp(
        `${basename(project.root)}/node_modules/${file}$|\\.pnpm/tailwindcss@[^/]+/node_modules/${file}$`
      );
      const plugin = tailwindVariantsPlugin((message) =>
        clack.log.warn(message)
      );

      expectInlined(await preview(esmTemplate, plugin));
      await preview(esmTemplate, plugin);

      expect(warnings()).toEqual([
        expect.stringContaining("couldn't check @react-email/tailwind"),
      ]);
    }
  );

  describe("when the repaired copy is missing from the CLI", () => {
    const missing = () =>
      tailwindVariantsPlugin(
        (message) => clack.log.warn(message),
        join(project.root, "nowhere")
      );

    it("fails the compile rather than inline the classes", async () => {
      installEmailPackages(project.root);

      await expect(preview(esmTemplate, missing())).rejects.toThrow(
        /repaired copy of @react-email\/tailwind is missing.*Reinstall/s
      );
    });

    it("still compiles where the published package is correct", async () => {
      installEmailPackages(project.root, { tailwindcss: "4.3.2" });

      await expect(preview(esmTemplate, missing())).resolves.toContain("hi");
    });
  });
});
