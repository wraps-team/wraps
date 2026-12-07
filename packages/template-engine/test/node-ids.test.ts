// render(..., { nodeIds: true }) for the editor's canvas: every entry element
// carries its parse() id as data-node-id, and nothing else in the HTML moves.
// compile() and a plain render never carry one, and verifyHtml accepts an id
// only at the source stage and only from the entry's own set.
import { parse as parseHtml } from "parse5";
import { afterEach, describe, expect, it } from "vitest";
import { compile, LIMITS, parse, render, verifyHtml } from "../src/index";
import type { DocNode, ModuleSet } from "../src/types";
import { CORPUS, corpusTemplates, loadFiles, writeReport } from "./helpers";

const files = loadFiles(CORPUS);
const templates = corpusTemplates();

type HtmlNode = {
  nodeName: string;
  attrs?: { name: string; value: string }[];
  childNodes?: HtmlNode[];
  content?: HtmlNode;
};

/** Every data-node-id value, as a browser reads it (parse5 decodes and lower-cases). */
function idsIn(html: string): string[] {
  const out: string[] = [];
  const stack: HtmlNode[] = [parseHtml(html) as unknown as HtmlNode];
  while (stack.length > 0) {
    const n = stack.pop() as HtmlNode;
    for (const a of n.attrs ?? []) {
      if (a.name === "data-node-id") {
        out.push(a.value);
      }
    }
    stack.push(...(n.childNodes ?? []));
    if (n.content) {
      stack.push(n.content);
    }
  }
  return out;
}

/** React writes the attribute as ` data-node-id="<id>"`; ids need no escaping. */
function stripIds(html: string): string {
  return html.replace(/ data-node-id="[^"]*"/g, "");
}

/** Components that render no element of their own. */
const NO_ELEMENT = new Set(["Tailwind", "Preview", "Head"]);

/** Entry nodes that must be addressable: elements and library components that render an element. */
function expectedIds(root: DocNode | null): string[] {
  const out: string[] = [];
  const stack: DocNode[] = root ? [root] : [];
  while (stack.length > 0) {
    const n = stack.pop() as DocNode;
    if (n.kind !== "element" && n.kind !== "libraryComponent") {
      continue;
    }
    if (n.origin !== "fragment" && !NO_ELEMENT.has(n.tag)) {
      out.push(n.id);
    }
    stack.push(...n.children);
  }
  return out;
}

describe("render with node ids, on the corpus", () => {
  const growth: Array<{ template: string; plain: number; added: number }> = [];

  it.each(templates)(
    "%s: ids are parse()'s, every element has one, and stripping them gives the plain render",
    async (entry) => {
      const moduleSet = { entry, files };
      const plain = await render(moduleSet);
      const withIds = await render(moduleSet, { nodeIds: true });
      const doc = parse(moduleSet);

      expect(withIds.issues).toEqual([]);
      expect(withIds.html).not.toBe("");
      const ids = idsIn(withIds.html);
      const known = new Set(doc.nodes.keys());
      expect(ids.filter((id) => !known.has(id))).toEqual([]);
      const missing = expectedIds(doc.root).filter((id) => !ids.includes(id));
      expect(missing).toEqual([]);

      // The STOP check: ids are the only difference, byte for byte.
      expect(stripIds(withIds.html)).toBe(plain.html);
      expect(withIds.text).toBe(plain.text);
      expect(withIds.variables).toEqual(plain.variables);

      // Never in sent email: compile and a plain render carry none.
      expect(plain.html).not.toContain("data-node-id");
      const compiled = await compile(moduleSet);
      expect(compiled.compiledHtml).not.toBe("");
      expect(compiled.compiledHtml).not.toContain("data-node-id");

      growth.push({
        template: entry,
        plain: plain.html.length,
        added: withIds.html.length - plain.html.length,
      });
    }
  );

  it("reports what the ids add to the largest template", () => {
    expect(growth).toHaveLength(templates.length);
    const largest = growth.reduce((a, b) => (b.plain > a.plain ? b : a));
    const most = growth.reduce((a, b) => (b.added > a.added ? b : a));
    writeReport("node-ids-growth", { largest, most });
    // Recorded in the 091a evidence; well under LIMITS.outputBytes.
    expect(largest.added).toBeGreaterThan(0);
    expect(most.added).toBeLessThan(LIMITS.outputBytes / 10);
  });
});

function set(
  entry: string,
  extra: Record<string, string> = {}
): (src: string) => ModuleSet {
  return (src) => ({ entry, files: { [entry]: src, ...extra } });
}

const LIB = "templates/_components/lib.tsx";
const withLib = (lib: string) => set("templates/t.tsx", { [LIB]: lib });

describe("render with node ids, library components", () => {
  it("puts the library node's id on the outermost element it returns", async () => {
    const ms = withLib(
      `import { Section, Text } from "@react-email/components";
export function Card({ title }) { return <Section className="card"><Text>{title}</Text></Section>; }`
    )(
      `import { Html } from "@react-email/components";
import { Card } from "./_components/lib";
export default function T() { return <Html><Card title="Hi" /></Html>; }`
    );
    const doc = parse(ms);
    const card = [...doc.nodes.values()].find(
      (n) => n.kind === "libraryComponent"
    );
    const r = await render(ms, { nodeIds: true });
    expect(r.issues).toEqual([]);
    expect(r.html).toContain(`class="card" data-node-id="${card?.id}"><tbody>`);
    // Nodes inside the library file get none: only Html and Card are ids.
    expect(idsIn(r.html).sort()).toEqual(
      [doc.root?.id, card?.id].sort() as string[]
    );
    expect(stripIds(r.html)).toBe((await render(ms)).html);
  });

  it("gives a library's string or fragment output no id, and changes nothing around it", async () => {
    const ms = withLib(
      `export function Name() { return "Ada"; }
export function Pair() { return <><b>a</b><i>b</i></>; }`
    )(
      `import { Html, Text } from "@react-email/components";
import { Name, Pair } from "./_components/lib";
export default function T() { return <Html><Text>Hi <Name /> there</Text><Text><Pair /></Text></Html>; }`
    );
    const doc = parse(ms);
    const libIds = [...doc.nodes.values()]
      .filter((n) => n.kind === "libraryComponent")
      .map((n) => n.id);
    expect(libIds).toHaveLength(2);
    const plain = await render(ms);
    const r = await render(ms, { nodeIds: true });
    expect(r.issues).toEqual([]);
    expect(idsIn(r.html).filter((id) => libIds.includes(id))).toEqual([]);
    // A wrapper span would drop React's separators between adjacent text.
    expect(plain.html).toContain("Hi <!-- -->Ada<!-- --> there");
    expect(stripIds(r.html)).toBe(plain.html);
  });

  it("leaves the id of an entry element a library returns as its children", async () => {
    const ms = withLib(
      "export function Pass({ children }) { return children; }"
    )(
      `import { Html, Text } from "@react-email/components";
import { Pass } from "./_components/lib";
export default function T() { return <Html><Pass><Text>x</Text></Pass></Html>; }`
    );
    const doc = parse(ms);
    const text = [...doc.nodes.values()].find(
      (n) => n.kind === "element" && n.tag === "Text"
    );
    const r = await render(ms, { nodeIds: true });
    expect(r.issues).toEqual([]);
    expect(r.html).toContain(`data-node-id="${text?.id}"`);
  });

  describe("output budget", () => {
    const before = LIMITS.outputBytes;
    afterEach(() => {
      LIMITS.outputBytes = before;
    });

    // A library returning one shared element: each further placement renders
    // it again and is charged again. Rebuilding it to carry an id must not
    // make those placements free.
    const big = "x".repeat(4000);
    const shared = (uses: number) =>
      withLib(
        `import { Text } from "@react-email/components";
const Big = <Text>${big}</Text>;
export function B() { return Big; }`
      )(
        `import { Html } from "@react-email/components";
import { B } from "./_components/lib";
export default function T() { return <Html>${"<B />".repeat(uses)}</Html>; }`
      );

    it("charges a reused library element the same with and without ids", async () => {
      LIMITS.outputBytes = 10_000;
      for (const nodeIds of [false, true]) {
        const one = await render(shared(1), { nodeIds });
        expect(one.issues).toEqual([]);
        // One build plus one re-placement fits; a double charge would not.
        const two = await render(shared(2), { nodeIds });
        expect(two.issues).toEqual([]);
        const four = await render(shared(4), { nodeIds });
        expect(four.html).toBe("");
        expect(four.issues.map((i) => i.message)).toContain(
          "output budget of 10000 bytes exceeded"
        );
      }
    });
  });
});

describe("verifyHtml with node ids", () => {
  const ok = new Set(["0.1#abc123"]);
  const page = (attr: string) =>
    `<!DOCTYPE html><html><head></head><body><p ${attr}>x</p></body></html>`;

  it("accepts an id from the set at the source stage, in any spelling", () => {
    for (const attr of [
      'data-node-id="0.1#abc123"',
      "data-node-id='0.1#abc123'",
      "data-node-id=0.1#abc123",
      'DATA-NODE-ID="0.1#abc123"',
      'data-node-id="0&#46;1&#x23;abc123"',
    ]) {
      expect(verifyHtml(page(attr), { stage: "source", nodeIds: ok })).toEqual(
        []
      );
    }
  });

  it("refuses a forged id in any spelling", () => {
    for (const attr of [
      'data-node-id="0.2#abc123"',
      "data-node-id='0.2#abc123'",
      "data-node-id=0.2#abc123",
      'DATA-NODE-ID="0.2#abc123"',
      'Data-Node-Id="0.2#abc123"',
      'data-node-id="0&#46;2&#x23;abc123"',
    ]) {
      expect(
        verifyHtml(page(attr), { stage: "source", nodeIds: ok }).map(
          (i) => i.message
        )
      ).toEqual(["attribute data-node-id is reserved for the editor"]);
    }
  });

  it("refuses every id without a set, and at the compiled stage even with one", () => {
    const html = page('data-node-id="0.1#abc123"');
    const refused = ["attribute data-node-id is reserved for the editor"];
    expect(verifyHtml(html, { stage: "source" }).map((i) => i.message)).toEqual(
      refused
    );
    expect(verifyHtml(html).map((i) => i.message)).toEqual(refused);
    expect(
      verifyHtml(html, { stage: "compiled", nodeIds: ok }).map((i) => i.message)
    ).toEqual(refused);
  });

  it("refuses data-wraps-* whatever the set holds", () => {
    const issues = verifyHtml(page('data-wraps-x="0.1#abc123"'), {
      stage: "source",
      nodeIds: new Set(["0.1#abc123"]),
    });
    expect(issues.map((i) => i.message)).toEqual([
      "attribute data-wraps-x is reserved for the editor",
    ]);
  });

  it("refuses an id a template writes itself, even in a nodeIds render", async () => {
    const r = await render(
      set("templates/t.tsx")(
        `import { Html, Text } from "@react-email/components";
export default function T() { return <Html><Text {...{ "data-node-id": "0#000000" }}>x</Text></Html>; }`
      ),
      { nodeIds: true }
    );
    // The element is refused and renders nothing; its forged id never lands.
    expect(r.html).not.toContain("0#000000");
    expect(r.html).not.toContain("<p");
    expect(r.issues.map((i) => i.message)).toContain(
      "prop data-node-id is reserved for the editor"
    );
  });
});
