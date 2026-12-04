import { describe, expect, it } from "vitest";
import {
  apply,
  bundleHash,
  type DocNode,
  type ElementNode,
  type ModuleSet,
  OpError,
  parse,
  render,
  StaleOpError,
} from "../src/index";
import { LIMITS } from "../src/values";
import { FIXTURES, loadFiles } from "./helpers";

const small: ModuleSet = {
  entry: "templates/sample.tsx",
  files: loadFiles(`${FIXTURES}/small`),
};
const ENTRY = small.entry;
const original = small.files[ENTRY] as string;

function nodes(ms: ModuleSet = small): DocNode[] {
  return [...parse(ms).nodes.values()];
}

function element(tag: string, has?: (n: ElementNode) => boolean): ElementNode {
  const hit = nodes().find(
    (n): n is ElementNode =>
      (n.kind === "element" || n.kind === "libraryComponent") &&
      n.tag === tag &&
      (has ? has(n) : true)
  );
  if (!hit) {
    throw new Error(`no <${tag}>`);
  }
  return hit;
}

function textNode(contains: string): DocNode {
  const hit = nodes().find(
    (n) =>
      (n.kind === "text" || n.kind === "handlebars") &&
      n.value.includes(contains)
  );
  if (!hit) {
    throw new Error(`no text containing ${contains}`);
  }
  return hit;
}

const literalProp = (n: ElementNode, name: string) =>
  n.props.find((p) => p.name === name && p.kind === "literal");

function changedLines(patch: string): { added: string[]; removed: string[] } {
  const lines = patch.split("\n").slice(4);
  return {
    added: lines.filter((l) => l.startsWith("+")).map((l) => l.slice(1)),
    removed: lines.filter((l) => l.startsWith("-")).map((l) => l.slice(1)),
  };
}

/** Apply `ops`, check the result renders cleanly, then check the inverse restores the input byte for byte. */
async function roundTrip(ops: unknown[], ms: ModuleSet = small) {
  const result = apply(ms, ops, { bundleHash: bundleHash(ms) });
  const rendered = await render(result.moduleSet);
  if (rendered.issues.length > 0) {
    throw new Error(
      `the edited template renders with issues: ${JSON.stringify(rendered.issues)}`
    );
  }
  const back = apply(result.moduleSet, result.inverse, {
    bundleHash: bundleHash(result.moduleSet),
    allowInternal: true,
  });
  for (const [path, text] of Object.entries(ms.files)) {
    if (back.moduleSet.files[path] !== text) {
      throw new Error(`the inverse did not restore ${path}`);
    }
  }
  return result;
}

function onlyDiff(result: { diffs: { path: string; patch: string }[] }) {
  if (result.diffs.length !== 1) {
    throw new Error(`expected one file diff, got ${result.diffs.length}`);
  }
  return changedLines(result.diffs[0]?.patch ?? "");
}

describe("parse", () => {
  it("gives every node an index path plus hash id", () => {
    const doc = parse(small);
    expect(doc.root?.id).toMatch(/^0#[0-9a-f]{6}$/);
    for (const id of doc.nodes.keys()) {
      expect(id).toMatch(/^0(\.\d+)*#[0-9a-f]{6}$/);
    }
  });

  it("classifies kinds, library components and the import closure", () => {
    const doc = parse(small);
    expect(doc.libraryImports).toEqual(["templates/_components/footer.tsx"]);
    expect(doc.codeOnly).toBe(false);
    const footer = element("Footer");
    expect(footer.kind).toBe("libraryComponent");
    expect(footer.definedIn).toBe("templates/_components/footer.tsx");
    expect(textNode("#if firstName").kind).toBe("handlebars");
    expect(nodes().some((n) => n.kind === "ref" && n.ref === "firstName")).toBe(
      true
    );
  });

  it("parses an {{#if}} run into its parts", () => {
    const hb = textNode("#if firstName");
    expect(hb).toMatchObject({
      kind: "handlebars",
      variable: "firstName",
      whenSet: "Hey {{firstName}},",
      otherwise: "Hey there,",
    });
  });

  it("marks a template code-only when it imports outside the allowlist", () => {
    const ms: ModuleSet = {
      entry: "templates/t.tsx",
      files: {
        "templates/t.tsx": `import { Text } from "@react-email/components";\nimport { format } from "date-fns";\nimport { defineBrand, other } from "@wraps.dev/client";\nimport type { X } from "zod";\nexport default function T() { return <Text>{format(1)}</Text>; }\n`,
      },
    };
    const doc = parse(ms);
    expect(doc.codeOnly).toBe(true);
    expect(doc.codeOnlyReasons.join("\n")).toContain('"date-fns"');
    expect(doc.codeOnlyReasons.join("\n")).toContain('"other"');
    expect(doc.codeOnlyReasons.join("\n")).not.toContain("zod");
  });

  it("marks a relative import outside the module set as code-only", () => {
    const ms: ModuleSet = {
      entry: "templates/t.tsx",
      files: {
        "templates/t.tsx": `import { X } from "./missing";\nexport default function T() { return <X />; }\n`,
      },
    };
    expect(parse(ms).codeOnlyReasons).toEqual([
      'templates/t.tsx imports "./missing", which is not in the module set',
    ]);
  });
});

describe("code nodes", () => {
  it("reports .map() and && as code nodes and refuses edits inside them", () => {
    const doc = parse(small);
    expect(doc.codeNodes.map((c) => c.reason).sort()).toEqual([
      ".map()",
      "logical (&&)",
    ]);
    for (const { id } of doc.codeNodes) {
      const code = doc.nodes.get(id);
      expect(code?.kind).toBe("code");
      expect(() =>
        apply(small, [{ op: "setText", id, text: "x" }], {
          bundleHash: bundleHash(small),
        })
      ).toThrow(OpError);
    }
    // The JSX inside a code node is not in the tree, so nothing in it is addressable.
    expect(nodes().some((n) => n.kind === "text" && n.value === "Extra")).toBe(
      false
    );
  });

  it("can still remove a code node as a unit", async () => {
    const map = parse(small).codeNodes.find((c) => c.reason === ".map()");
    await roundTrip([{ op: "remove", id: map?.id }]);
  });
});

describe("ops", () => {
  it("setText rewrites a wrapped paragraph in place", async () => {
    const t = textNode("building blocks");
    const r = await roundTrip([
      {
        op: "setText",
        id: t.id,
        text: "Templates are the building blocks of Wraps. Use them in broadcasts, workflows, or the API.",
      },
    ]);
    const d = onlyDiff(r);
    // Rewrapped at the paragraph's own indent, inside the 80-column limit.
    expect(d.removed).toEqual([
      "              Templates are the building blocks of Wraps. Use them in broadcasts",
      "              to reach your audience, in workflows to automate sequences, or via",
      "              the API for transactional emails.",
    ]);
    expect(d.added).toEqual([
      "              Templates are the building blocks of Wraps. Use them in",
      "              broadcasts, workflows, or the API.",
    ]);
  });

  it('setText keeps a handlebars run in its {"..."} form', async () => {
    const hb = textNode("#if firstName");
    const r = await roundTrip([
      {
        op: "setText",
        id: hb.id,
        text: "{{#if firstName}}Hi {{firstName}},{{else}}Hi,{{/if}}",
      },
    ]);
    expect(onlyDiff(r).added).toEqual([
      '              {"{{#if firstName}}Hi {{firstName}},{{else}}Hi,{{/if}}"}',
    ]);
  });

  it("setText to the current value changes nothing", () => {
    const t = textNode("building blocks");
    const r = apply(
      small,
      [{ op: "setText", id: t.id, text: (t as { value: string }).value }],
      {
        bundleHash: bundleHash(small),
      }
    );
    expect(r.diffs).toEqual([]);
    expect(r.inverse).toEqual([]);
  });

  it("setProp replaces a literal prop", async () => {
    const btn = element("Button");
    const r = await roundTrip([
      { op: "setProp", id: btn.id, name: "href", value: "https://wraps.dev" },
    ]);
    expect(onlyDiff(r)).toEqual({
      removed: ['                href="https://app.wraps.dev"'],
      added: ['                href="https://wraps.dev"'],
    });
  });

  it("setProp adds a missing prop and encodes unsafe strings as expressions", async () => {
    const hr = element("Hr");
    const r = await roundTrip([
      { op: "setProp", id: hr.id, name: "title", value: 'say "hi" & bye' },
    ]);
    expect(onlyDiff(r).added).toEqual([
      `            <Hr title={${JSON.stringify('say "hi" & bye')}} />`,
    ]);
  });

  it("setProp refuses library components and style", () => {
    const hash = bundleHash(small);
    expect(() =>
      apply(
        small,
        [
          {
            op: "setProp",
            id: element("Footer").id,
            name: "unsubscribeUrl",
            value: "x",
          },
        ],
        { bundleHash: hash }
      )
    ).toThrow(/setComponentProp/);
    expect(() =>
      apply(
        small,
        [{ op: "setProp", id: element("Hr").id, name: "style", value: "x" }],
        { bundleHash: hash }
      )
    ).toThrow(/setStyle/);
  });

  it("setStyle rewrites the Tailwind colour token in className", async () => {
    const btn = element("Button");
    const r = await roundTrip([
      { op: "setStyle", id: btn.id, key: "backgroundColor", value: "#16a34a" },
    ]);
    expect(onlyDiff(r).added).toEqual([
      '                className="rounded-md bg-[#16a34a] px-6 py-3 text-white"',
    ]);
  });

  it("setStyle edits an inline style literal", async () => {
    const div = element("div");
    const r = await roundTrip([
      { op: "setStyle", id: div.id, key: "backgroundColor", value: "#fee2e2" },
    ]);
    expect(onlyDiff(r).added).toEqual([
      '            <div style={{ backgroundColor: "#fee2e2", padding: "16px" }}>',
    ]);
  });

  it("setStyle adds an entry to an existing style object", async () => {
    const div = element("div");
    const r = await roundTrip([
      { op: "setStyle", id: div.id, key: "borderRadius", value: "8px" },
    ]);
    expect(onlyDiff(r).added).toEqual([
      '            <div style={{ backgroundColor: "#dbeafe", padding: "16px", borderRadius: "8px" }}>',
    ]);
  });

  it("setStyle adds a style prop, reflowing the tag past 80 columns", async () => {
    const section = element(
      "Section",
      (n) => literalProp(n, "className") !== undefined
    );
    const r = await roundTrip([
      {
        op: "setStyle",
        id: section.id,
        key: "backgroundColor",
        value: "#f0fdf4",
      },
    ]);
    expect(onlyDiff(r)).toEqual({
      removed: ['            <Section className="my-7 text-center">'],
      added: [
        "            <Section",
        '              className="my-7 text-center"',
        '              style={{ backgroundColor: "#f0fdf4" }}',
        "            >",
      ],
    });
  });

  it("setComponentProp sets a prop on a library component instance", async () => {
    const footer = element("Footer");
    const r = await roundTrip([
      {
        op: "setComponentProp",
        id: footer.id,
        name: "unsubscribeUrl",
        value: "https://x.test/u",
      },
    ]);
    expect(onlyDiff(r).added).toEqual([
      '          <Footer unsubscribeUrl="https://x.test/u" />',
    ]);
  });

  it("setComponentProp refuses plain elements", () => {
    expect(() =>
      apply(
        small,
        [{ op: "setComponentProp", id: element("Hr").id, name: "x", value: 1 }],
        { bundleHash: bundleHash(small) }
      )
    ).toThrow(/not a library component/);
  });

  it("insert adds a palette element, copying a Text sibling's className", async () => {
    const container = element("Container");
    const r = await roundTrip([
      {
        op: "insert",
        parentId: container.id,
        index: 2,
        node: { palette: "Text" },
      },
    ]);
    const d = onlyDiff(r);
    expect(d.removed).toEqual([]);
    expect(d.added).toEqual([
      '            <Text className="m-0 text-base text-gray-600">New paragraph</Text>',
    ]);
  });

  it("insert adds the missing import, and the inverse removes it again", async () => {
    const container = element("Container");
    const r = await roundTrip([
      {
        op: "insert",
        parentId: container.id,
        index: 0,
        node: { palette: "Image" },
      },
    ]);
    const d = onlyDiff(r);
    expect(d.added).toContain("  Img,");
    expect(d.added).toContain(
      '            <Img src="https://placehold.co/560x200/png" alt="" width="560" />'
    );
  });

  it("insert clones a sibling with new text", async () => {
    const t = element("Text", (n) =>
      n.children.some((c) => c.kind === "text" && c.value === "Inline styled")
    );
    const div = element("div");
    const r = await roundTrip([
      {
        op: "insert",
        parentId: div.id,
        index: 1,
        node: { cloneOf: t.id, text: "Cloned" },
      },
    ]);
    expect(onlyDiff(r).added).toEqual(["              <Text>Cloned</Text>"]);
  });

  it("remove deletes a node's own line", async () => {
    const r = await roundTrip([{ op: "remove", id: element("Hr").id }]);
    expect(onlyDiff(r)).toEqual({ removed: ["            <Hr />"], added: [] });
  });

  it("move relocates a node and reindents it", async () => {
    const hr = element("Hr");
    const body = element("Body");
    const r = await roundTrip([
      { op: "move", id: hr.id, parentId: body.id, index: 2 },
    ]);
    const d = onlyDiff(r);
    expect(d.removed).toEqual(["            <Hr />"]);
    expect(d.added).toEqual(["          <Hr />"]);
  });

  it("move refuses a node into its own subtree", () => {
    const container = element("Container");
    const hr = element("Hr");
    expect(() =>
      apply(
        small,
        [{ op: "move", id: container.id, parentId: hr.id, index: 0 }],
        { bundleHash: bundleHash(small) }
      )
    ).toThrow(OpError);
  });

  it("replaceSource replaces a whole file", async () => {
    const path = "templates/_components/footer.tsx";
    const text = (small.files[path] as string).replace(
      "Unsubscribe",
      "Opt out"
    );
    const r = await roundTrip([{ op: "replaceSource", path, text }]);
    expect(r.diffs.map((x) => x.path)).toEqual([path]);
  });

  it("replaceSource on a path outside the module set throws", () => {
    expect(() =>
      apply(
        small,
        [
          {
            op: "replaceSource",
            path: "templates/new.tsx",
            text: "export default 1;",
          },
        ],
        { bundleHash: bundleHash(small) }
      )
    ).toThrow(/not in the module set/);
  });

  it("replaceSource on a module-set file outside the import closure throws", () => {
    const withExtra: ModuleSet = {
      ...small,
      files: { ...small.files, "templates/other.tsx": "export default 1;\n" },
    };
    expect(() =>
      apply(
        withExtra,
        [
          {
            op: "replaceSource",
            path: "templates/other.tsx",
            text: "export default 2;\n",
          },
        ],
        { bundleHash: bundleHash(withExtra) }
      )
    ).toThrow(/not the entry or a file it imports/);
  });

  it("addresses every op in a set against the input module set", async () => {
    const btn = element("Button");
    const hr = element("Hr");
    const t = textNode("building blocks");
    const container = element("Container");
    const r = await roundTrip([
      { op: "setStyle", id: btn.id, key: "padding", value: "12px" },
      { op: "setProp", id: btn.id, name: "href", value: "https://wraps.dev" },
      { op: "remove", id: hr.id },
      {
        op: "insert",
        parentId: container.id,
        index: 3,
        node: { palette: "Divider" },
      },
      { op: "setText", id: t.id, text: "Short." },
    ]);
    const after = r.moduleSet.files[ENTRY] as string;
    expect(after).toContain("Short.");
    expect(after).toContain('href="https://wraps.dev"');
    expect(after).toContain('padding: "12px"');
  });
});

describe("stale and internal ops", () => {
  it("throws StaleOpError on a stale bundleHash", () => {
    const t = textNode("building blocks");
    expect(() =>
      apply(small, [{ op: "setText", id: t.id, text: "x" }], {
        bundleHash: "0".repeat(64),
      })
    ).toThrow(StaleOpError);
  });

  it("throws StaleOpError on an id that doesn't resolve", () => {
    const hr = element("Hr");
    const wrongHash = hr.id.replace(/#.*/, "#000000");
    for (const id of ["0.99#abcdef", wrongHash]) {
      try {
        apply(small, [{ op: "remove", id }], { bundleHash: bundleHash(small) });
        expect.unreachable();
      } catch (err) {
        expect(err).toBeInstanceOf(StaleOpError);
        expect((err as StaleOpError).reason).toBe("id");
      }
    }
  });

  it("throws StaleOpError when a library file changed since the ops were computed", () => {
    const hash = bundleHash(small);
    const changed: ModuleSet = {
      ...small,
      files: {
        ...small.files,
        "templates/_components/footer.tsx": `${small.files["templates/_components/footer.tsx"]}\n`,
      },
    };
    expect(() => apply(changed, [], { bundleHash: hash })).toThrow(
      StaleOpError
    );
  });

  it("rejects internal restore ops unless allowInternal is set", () => {
    const hr = element("Hr");
    const hash = bundleHash(small);
    for (const op of [
      { op: "restoreOpeningTag", id: hr.id, source: "<Hr onClick={x}" },
      {
        op: "restoreNode",
        parentId: hr.id,
        index: 0,
        source: "<script />",
        offset: 0,
      },
      { op: "restoreImports", source: "" },
      { op: "setText", id: hr.id, text: "x", raw: "</Hr>" },
      { op: "remove", id: hr.id, before: 0, after: 0 },
    ]) {
      expect(() => apply(small, [op], { bundleHash: hash })).toThrow(OpError);
    }
  });

  it("leaves the input module set untouched", () => {
    apply(small, [{ op: "remove", id: element("Hr").id }], {
      bundleHash: bundleHash(small),
    });
    expect(small.files[ENTRY]).toBe(original);
  });
});

describe("the prop allowlist in apply (087 review 2)", () => {
  const hb = { bundleHash: bundleHash(small) };
  const one = (op: Record<string, unknown>) => () => apply(small, [op], hb);

  it.each([
    [
      "Button href javascript:",
      "Button",
      "href",
      "javascript:alert(1)",
      /scheme/,
    ],
    ["Button href data:", "Button", "href", "data:text/html,x", /scheme/],
    [
      "a className with a backslash",
      "Text",
      "className",
      "hover:bg-[url('\\3c')]",
      /className/,
    ],
    ["a className with <", "Text", "className", "a<b", /className/],
    [
      "an attribute Text doesn't take",
      "Text",
      "srcDoc",
      "<script>x</script>",
      /not allowed on <Text>/,
    ],
    ["Button target other than the four", "Button", "target", "evil", /target/],
    [
      "a huge Button padding class",
      "Button",
      "className",
      "pl-[900000000px]",
      /padding/,
    ],
  ])("refuses setProp: %s", (_name, tag, name, value, message) => {
    expect(one({ op: "setProp", id: element(tag).id, name, value })).toThrow(
      message
    );
  });

  it("refuses setProp as=script on a Heading", () => {
    const ms: ModuleSet = {
      entry: "templates/h.tsx",
      files: {
        "templates/h.tsx": `import { Html, Heading } from "@react-email/components";\nexport default function T() { return <Html><Heading as="h2">x</Heading></Html>; }\n`,
      },
    };
    const heading = [...parse(ms).nodes.values()].find(
      (n) => n.kind === "element" && n.tag === "Heading"
    ) as ElementNode;
    expect(() =>
      apply(
        ms,
        [{ op: "setProp", id: heading.id, name: "as", value: "script" }],
        {
          bundleHash: bundleHash(ms),
        }
      )
    ).toThrow(/h1 to h6/);
    const ok = apply(
      ms,
      [{ op: "setProp", id: heading.id, name: "as", value: "h3" }],
      {
        bundleHash: bundleHash(ms),
      }
    );
    expect(ok.moduleSet.files["templates/h.tsx"]).toContain('as="h3"');
  });

  it("refuses setComponentProp with an unsafe className or URL", () => {
    const footer = element("Footer").id;
    expect(
      one({
        op: "setComponentProp",
        id: footer,
        name: "className",
        value: "a\\b",
      })
    ).toThrow(/className/);
    expect(
      one({
        op: "setComponentProp",
        id: footer,
        name: "href",
        value: "vbscript:x",
      })
    ).toThrow(/scheme/);
    expect(
      one({ op: "setComponentProp", id: footer, name: "onClick", value: "x" })
    ).toThrow(OpError);
  });

  it("refuses more ops than LIMITS.opsPerApply", () => {
    const t = textNode("building blocks");
    const ops = Array.from({ length: LIMITS.opsPerApply + 1 }, () => ({
      op: "setText",
      id: t.id,
      text: "x",
    }));
    expect(() => apply(small, ops, hb)).toThrow(/more than/);
  });

  it("refuses a replaceSource text over LIMITS.sourceBytes", () => {
    expect(
      one({
        op: "replaceSource",
        path: ENTRY,
        text: `// ${"x".repeat(LIMITS.sourceBytes)}\n${original}`,
      })
    ).toThrow(/over/);
  });
});
