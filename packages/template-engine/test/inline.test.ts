// setInline: JSX children <-> runs, minimal patches, the public op's validation, and restoreChildren.
import { describe, expect, it } from "vitest";
import {
  apply,
  bundleHash,
  type InlineRun,
  inlineBlockFor,
  internalOpSchema,
  LIMITS,
  OpError,
  opSchema,
  parse,
  parseInline,
  render,
} from "../src/index";
import { textBlocks } from "../src/inline/analyze";
import { parseEntry } from "../src/parse";
import { CORPUS, corpusTemplates, loadFiles } from "./helpers";
import {
  applyOps,
  blockIds,
  diffLines,
  ENTRY,
  moduleSetOf,
  undo,
} from "./inline-helpers";

type Run = InlineRun;
type Mark = Run["marks"][number];

const FIXTURE = `import { Html, Text, Link, Preview } from "@react-email/components";
export default function T({ name }) {
  return (
    <Html>
      <Preview>Hello there</Preview>
      <Text className="m-0 text-gray-700">
        Hello <strong>world</strong>, read the{" "}
        <Link className="text-gray-900 underline" href="https://wraps.dev/docs">
          docs
        </Link>{" "}
        today.
        <br />
        {"{{#if firstName}}Hi {{firstName}}{{else}}Hi{{/if}}"} and {name}
      </Text>
      <Text className="m-0 text-gray-700">
        A second paragraph that wraps over more than one line because it is long
        enough to need it, with plain words only.
      </Text>
    </Html>
  );
}
`;

const SITE_KIT = `import { P, A, Code } from "./_components/site-kit";
export default function T() {
  return (
    <P>
      Read the <A href="https://wraps.dev">guide</A> and run <Code>wraps init</Code> now.
    </P>
  );
}
`;

function read(source: string, index: number) {
  const ms = moduleSetOf(source);
  const id = blockIds(ms)[index] as string;
  const r = parseInline(ms, id);
  if (!r.ok) {
    throw new Error(r.reason);
  }
  return { ms, id, runs: structuredClone(r.runs) };
}

function edit(source: string, index: number, fn: (runs: Run[]) => Run[]) {
  const { ms, id, runs } = read(source, index);
  const res = applyOps(ms, [{ op: "setInline", id, runs: fn(runs) }]);
  const out = res.moduleSet.files[ENTRY] as string;
  const after = parseInline(res.moduleSet, id);
  return {
    source: out,
    diff: diffLines(source, out),
    runs: after.ok ? after.runs : [],
    res,
    ms,
    id,
  };
}

// split text run `i` at [a, b) and give the middle part extra marks
function markRange(
  runs: Run[],
  i: number,
  a: number,
  b: number,
  marks: Mark[]
) {
  const r = runs[i] as Extract<Run, { type: "text" }>;
  const parts: Run[] = [];
  if (a > 0) {
    parts.push({ ...r, text: r.text.slice(0, a) });
  }
  parts.push({ ...r, text: r.text.slice(a, b), marks: [...r.marks, ...marks] });
  if (b < r.text.length) {
    parts.push({ ...r, text: r.text.slice(b) });
  }
  return [...runs.slice(0, i), ...parts, ...runs.slice(i + 1)];
}

const summary = (runs: Run[]) =>
  runs.map((x) => [
    x.type,
    x.type === "text" ? x.text : (x.src ?? ""),
    x.marks.map((m) => m.type + (m.href ? `(${m.href})` : "")).join(","),
  ]);

describe("parseInline: JSX children -> runs", () => {
  it("reads marks, links, br, handlebars blocks and refs", () => {
    const { runs } = read(FIXTURE, 1);
    expect(summary(runs)).toEqual([
      ["text", "Hello ", ""],
      ["text", "world", "bold"],
      ["text", ", read the ", ""],
      ["text", "docs", "link(https://wraps.dev/docs)"],
      ["text", " today.", ""],
      ["br", "", ""],
      ["hb", "{{#if firstName}}Hi {{firstName}}{{else}}Hi{{/if}}", ""],
      ["text", " and ", ""],
      ["ref", "name", ""],
    ]);
  });

  it("names the reason a block can't be edited as rich text", () => {
    const sec = `import { Section, Hr } from "@react-email/components";
export default function T() {
  return (
    <Section>
      loose text
      <Hr />
    </Section>
  );
}
`;
    const sms = moduleSetOf(sec);
    const root = parse(sms).root as { id: string };
    expect(parseInline(sms, root.id)).toEqual({
      ok: false,
      reason: "contains <Hr>",
    });
    const pre = `export default function T() {
  return <pre>{"a\\nb"}</pre>;
}
`;
    const pms = moduleSetOf(pre);
    const r = parseInline(pms, blockIds(pms)[0] as string);
    expect(r).toEqual({
      ok: false,
      reason: "preformatted text (a string with \\n)",
    });
    expect(parseInline(pms, "0#nope")).toMatchObject({ ok: false });
  });
});

describe("setInline", () => {
  it("same runs: zero patches and an empty inverse", () => {
    const { ms, id, runs } = read(FIXTURE, 1);
    const res = applyOps(ms, [{ op: "setInline", id, runs }]);
    expect(res.moduleSet.files[ENTRY]).toBe(FIXTURE);
    expect(res.inverse).toEqual([]);
    expect(res.diffs).toEqual([]);
  });

  it("bold a word in a wrapped paragraph: one line changes", () => {
    const e = edit(FIXTURE, 2, (runs) =>
      markRange(runs, 0, 2, 8, [{ type: "bold" }])
    );
    expect(e.source).toContain("A <strong>second</strong> paragraph");
    expect(e.diff).toEqual({ added: 2, removed: 1 }); // the line got longer than 80 and was re-broken
  });

  it('bold the first word of a continuation line keeps the line break and writes {" "}', () => {
    const e = edit(FIXTURE, 2, (runs) => {
      const k = (runs[0] as { text: string }).text.indexOf("enough");
      return markRange(runs, 0, k, k + 6, [{ type: "bold" }]);
    });
    expect(e.source).toContain(`{" "}<strong>enough</strong> to need it`);
    expect(e.runs[1]).toMatchObject({
      text: "enough",
      marks: [{ type: "bold" }],
    });
    expect(e.diff).toEqual({ added: 1, removed: 1 });
  });

  it("link a word copies the attributes of links in the same kind of block", () => {
    const e = edit(FIXTURE, 2, (runs) =>
      markRange(runs, 0, 2, 8, [{ type: "link", href: "https://example.com" }])
    );
    expect(e.source).toContain(
      `<Link className="text-gray-900 underline" href="https://example.com">second</Link>`
    );
  });

  it("changing a kept link's href edits only the attribute", () => {
    const e = edit(FIXTURE, 1, (runs) =>
      runs.map((r) => ({
        ...r,
        marks: r.marks.map((m) =>
          m.type === "link" ? { ...m, href: "https://wraps.dev/new" } : m
        ),
      }))
    );
    expect(e.diff).toEqual({ added: 1, removed: 1 });
    expect(e.source).toContain(
      `<Link className="text-gray-900 underline" href="https://wraps.dev/new">`
    );
  });

  it("Shift+Enter line break and a variable chip", () => {
    const e = edit(FIXTURE, 2, (runs) => [
      { type: "text", text: "Hi ", marks: [] },
      { type: "var", src: "{{firstName}}", marks: [] },
      { type: "br", marks: [] },
      ...runs,
    ]);
    expect(e.source).toMatch(
      /Hi \{"\{\{firstName\}\}"\}<br \/>A second paragraph/
    );
    expect(e.runs.slice(0, 3).map((r) => r.type)).toEqual([
      "text",
      "var",
      "br",
    ]);
  });

  it("typed {{name}} text becomes a variable", () => {
    const e = edit(FIXTURE, 2, (runs) => [
      { type: "text", text: "Dear {{firstName}}, ", marks: [] },
      ...runs,
    ]);
    expect(e.source).toContain(`Dear {"{{firstName}}"}, A second`);
  });

  it("text edits next to a handlebars block keep the block's literal byte-for-byte", () => {
    const e = edit(FIXTURE, 1, (runs) =>
      runs.map((r) =>
        r.type === "text" && r.text === " and " ? { ...r, text: " or " } : r
      )
    );
    expect(e.source).toContain(
      `{"{{#if firstName}}Hi {{firstName}}{{else}}Hi{{/if}}"} or {name}`
    );
    expect(e.diff).toEqual({ added: 1, removed: 1 });
  });

  it("unmark a strong", () => {
    const e = edit(FIXTURE, 1, (runs) =>
      runs.map((r) => ({
        ...r,
        marks: r.marks.filter((m) => m.type !== "bold"),
      }))
    );
    expect(e.source).toContain("Hello world, read the");
    expect(e.diff).toEqual({ added: 1, removed: 1 });
  });

  it("paste a paragraph: inserted text is wrapped at 80 columns", () => {
    const pasted =
      "Pasted from a document: the quick brown fox jumps over the lazy dog, then keeps running across the field until the evening comes. ";
    const e = edit(FIXTURE, 2, (runs) => [
      { type: "text", text: pasted, marks: [] },
      ...runs,
    ]);
    expect(
      Math.max(...e.source.split("\n").map((l) => l.length))
    ).toBeLessThanOrEqual(80);
    expect(
      (e.runs[0] as { text: string }).text.startsWith("Pasted from a document")
    ).toBe(true);
  });

  it("Preview text stays plain", () => {
    const ms = moduleSetOf(FIXTURE);
    const id = blockIds(ms)[0] as string;
    expect(() =>
      applyOps(ms, [
        {
          op: "setInline",
          id,
          runs: [{ type: "text", text: "Hi", marks: [{ type: "bold" }] }],
        },
      ])
    ).toThrow(/must be plain/);
  });

  it("an unknown key is dropped and the mark is written as new", () => {
    const e = edit(FIXTURE, 2, (runs) =>
      markRange(runs, 0, 2, 8, [{ type: "bold", key: "e999999" }])
    );
    expect(e.source).toContain("<strong>second</strong>");
  });

  it("site-kit: a new link is <A>, code is <Code>, and nothing nests inside them", () => {
    const e = edit(SITE_KIT, 0, (runs) =>
      markRange(runs, 0, 0, 4, [{ type: "link", href: "https://x.dev" }])
    );
    expect(e.source).toContain(`<A href="https://x.dev">Read</A> the`);
    const c = edit(SITE_KIT, 0, (runs) =>
      markRange(runs, 0, 5, 8, [{ type: "code" }])
    );
    expect(c.source).toContain("Read <Code>the</Code> <A");
    const { ms, id, runs } = read(SITE_KIT, 0);
    const bad = runs.map((r) =>
      r.marks.some((m) => m.type === "link")
        ? { ...r, marks: [...r.marks, { type: "bold" as const }] }
        : r
    );
    expect(() => applyOps(ms, [{ op: "setInline", id, runs: bad }])).toThrow(
      /only takes plain text/
    );
  });

  it("a new link in a template that doesn't import Link adds the import, and undo removes it", () => {
    const src = `import { Html, Text } from "@react-email/components";
export default function T() {
  return (
    <Html>
      <Text>Read the docs today.</Text>
    </Html>
  );
}
`;
    const e = edit(src, 0, (runs) =>
      markRange(runs, 0, 9, 13, [
        { type: "link", href: "https://wraps.dev/docs" },
      ])
    );
    expect(e.source).toContain(
      `import { Html, Text, Link } from "@react-email/components";`
    );
    expect(e.source).toContain(
      `<Link href="https://wraps.dev/docs">docs</Link>`
    );
    expect(undo(e.res).files[ENTRY]).toBe(src);
  });
});

describe("setInline validation (decision 8)", () => {
  const ms = moduleSetOf(FIXTURE);
  const id = blockIds(ms)[1] as string;
  const runs = read(FIXTURE, 1).runs as Run[];
  const tryRuns = (next: Run[]) =>
    applyOps(ms, [{ op: "setInline", id, runs: next }]);
  const prepend = (r: Run) => [r, ...runs];

  it("refuses a javascript: href, and a data: one, naming the run", () => {
    for (const href of [
      "javascript:alert(1)",
      "data:text/html,x",
      "  JaVaScRiPt:x",
    ]) {
      expect(() =>
        tryRuns(
          prepend({ type: "text", text: "x", marks: [{ type: "link", href }] })
        )
      ).toThrow(/run 0: link href URL scheme is not allowed/);
    }
  });

  it("refuses retargeting a kept link to javascript:", () => {
    const next = runs.map((r) => ({
      ...r,
      marks: r.marks.map((m) =>
        m.type === "link" ? { ...m, href: "javascript:x" } : m
      ),
    }));
    expect(() => tryRuns(next)).toThrow(/link href URL scheme is not allowed/);
  });

  it("allows an https href and a placeholder href", () => {
    expect(() =>
      tryRuns(
        prepend({
          type: "text",
          text: "x",
          marks: [{ type: "link", href: "https://ok.dev/a" }],
        })
      )
    ).not.toThrow();
    expect(() =>
      tryRuns(
        prepend({
          type: "text",
          text: "x",
          marks: [{ type: "link", href: "{{unsubscribeUrl}}" }],
        })
      )
    ).not.toThrow();
  });

  it("refuses a code, ref or hb atom, and a hrefExpr, that the block doesn't hold", () => {
    for (const r of [
      { type: "code", src: "process.exit()", marks: [] },
      { type: "ref", src: "other", marks: [] },
      { type: "hb", src: "{{#each x}}y{{/each}}", marks: [] },
    ] as Run[]) {
      expect(() => tryRuns(prepend(r))).toThrow(
        /run 0: a (code|ref|hb) atom must equal one already in the block/
      );
    }
    expect(() =>
      tryRuns(
        prepend({
          type: "text",
          text: "x",
          marks: [{ type: "link", hrefExpr: "evil()" }],
        })
      )
    ).toThrow(/run 0: a link's hrefExpr must equal one already in the block/);
  });

  it("refuses an hb written as typed text, and a variable that isn't {{NAME}}", () => {
    expect(() =>
      tryRuns(
        prepend({ type: "text", text: "{{#each x}}y{{/each}}", marks: [] })
      )
    ).toThrow(/run 0/);
    for (const src of [
      "{{ a b }}",
      "{{else}}",
      "{{if}}",
      "{{a|fallback}}",
      "{{{a}}}",
      "{{this}}",
      "{{a-b}}",
    ]) {
      expect(() => tryRuns(prepend({ type: "var", src, marks: [] }))).toThrow(
        /run 0/
      );
    }
  });

  it("accepts an atom the block already holds, and a new {{NAME}}", () => {
    expect(() =>
      tryRuns(prepend({ type: "var", src: "{{lastName}}", marks: [] }))
    ).not.toThrow();
    expect(() =>
      tryRuns(prepend({ type: "var", src: "{{user.name}}", marks: [] }))
    ).not.toThrow();
    const ref = runs.find((r) => r.type === "ref") as Run;
    expect(() => tryRuns(prepend(ref))).not.toThrow();
  });

  it("refuses new attributes the prop allowlist refuses on a new mark element", () => {
    const bad = `import { Html, Text, Link } from "@react-email/components";
export default function T() {
  return (
    <Html>
      <Text>Read the <Link className="a\\b" href="https://wraps.dev">docs</Link> now, in this paragraph.</Text>
      <Text>Another paragraph.</Text>
    </Html>
  );
}
`;
    const m2 = moduleSetOf(bad);
    const ids = blockIds(m2);
    const r = parseInline(m2, ids[1] as string);
    if (!r.ok) {
      throw new Error(r.reason);
    }
    const next = markRange(r.runs, 0, 0, 7, [
      { type: "link", href: "https://x.dev" },
    ]);
    expect(() =>
      applyOps(m2, [{ op: "setInline", id: ids[1] as string, runs: next }])
    ).toThrow(/new <Link>/);
  });

  it("the schema bounds runs, text and href, and is strict", () => {
    const base = { op: "setInline", id: "0#aaaaaa" };
    expect(
      opSchema.safeParse({
        ...base,
        runs: [{ type: "text", text: "a", marks: [] }],
      }).success
    ).toBe(true);
    expect(
      opSchema.safeParse({
        ...base,
        runs: [{ type: "text", text: "a", marks: [], extra: 1 }],
      }).success
    ).toBe(false);
    expect(
      opSchema.safeParse({
        ...base,
        runs: [{ type: "text", text: "a".repeat(50_001), marks: [] }],
      }).success
    ).toBe(false);
    expect(
      opSchema.safeParse({
        ...base,
        runs: Array.from({ length: 2001 }, () => ({ type: "br", marks: [] })),
      }).success
    ).toBe(false);
    expect(
      opSchema.safeParse({
        ...base,
        runs: [
          {
            type: "text",
            text: "a",
            marks: [{ type: "link", href: "h".repeat(2049) }],
          },
        ],
      }).success
    ).toBe(false);
    expect(
      opSchema.safeParse({ ...base, runs: [{ type: "evil", marks: [] }] })
        .success
    ).toBe(false);
    expect(
      opSchema.safeParse({ op: "restoreChildren", id: "0#a", source: "x" })
        .success
    ).toBe(false);
    expect(
      internalOpSchema.safeParse({
        op: "restoreChildren",
        id: "0#a",
        source: "x",
      }).success
    ).toBe(true);
  });

  it("a public apply refuses restoreChildren", () => {
    expect(() =>
      apply(ms, [{ op: "restoreChildren", id, source: "x" }], {
        bundleHash: bundleHash(ms),
      })
    ).toThrow(OpError);
  });
});

describe("restoreChildren", () => {
  const ms = moduleSetOf(FIXTURE);
  const id = blockIds(ms)[2] as string;
  const run = (source: string) =>
    apply(ms, [{ op: "restoreChildren", id, source }], {
      bundleHash: bundleHash(ms),
      allowInternal: true,
    });

  it("replaces the children and returns the exact old ones", () => {
    const res = run("replaced");
    expect(res.moduleSet.files[ENTRY]).toContain(
      `<Text className="m-0 text-gray-700">replaced</Text>`
    );
    expect(undo(res).files[ENTRY]).toBe(FIXTURE);
  });

  it("refuses a source that closes the element early or changes its tag", () => {
    expect(() => run("a</Text><Text>b")).toThrow(OpError);
    expect(() => run("a</Text>")).toThrow();
  });

  it("refuses a self-closing element", () => {
    const src = `export default function T() {
  return <div><br /></div>;
}
`;
    const m2 = moduleSetOf(src);
    const br = (parse(m2).root as { children: { id: string }[] })
      .children[0] as { id: string };
    expect(() =>
      apply(m2, [{ op: "restoreChildren", id: br.id, source: "x" }], {
        bundleHash: bundleHash(m2),
        allowInternal: true,
      })
    ).toThrow(/self-closing/);
  });

  it("setInline kills the block's child ids for the rest of the list", () => {
    const e = read(FIXTURE, 1);
    const root = parse(e.ms).root as {
      children: { id: string; children: { id: string }[] }[];
    };
    const strong = root.children[1]?.children[1] as {
      id: string;
      children: { id: string }[];
    };
    const text = strong.children[0] as { id: string };
    expect(() =>
      applyOps(e.ms, [
        { op: "setInline", id: e.id, runs: e.runs.slice(0, 1) },
        { op: "setText", id: text.id, text: "x" },
      ])
    ).toThrow(/removed by an earlier op/);
  });
});

// ---- review 1 -------------------------------------------------------------------------------------------------

const PLAIN = `import { Html, Text } from "@react-email/components";
export default function T() {
  return (
    <Html>
      <Text>Read the docs today, and then read them again tomorrow.</Text>
    </Html>
  );
}
`;

describe("a new mark is written with a tag the renderer accepts", () => {
  it.each(["bold", "italic", "underline", "strike", "code", "link"] as const)(
    "a new %s mark renders with no issue",
    async (type) => {
      const mark: Mark =
        type === "link" ? { type, href: "https://wraps.dev/docs" } : { type };
      const e = edit(PLAIN, 0, (runs) => markRange(runs, 0, 9, 13, [mark]));
      const out = await render(e.res.moduleSet);
      expect(out.issues).toEqual([]);
      expect(out.html).toContain(">docs<");
      // it reads back as the mark that was asked for
      expect(e.runs.map((r) => r.marks.map((m) => m.type))).toContainEqual([
        type,
      ]);
      expect(undo(e.res).files[ENTRY]).toBe(PLAIN);
    }
  );

  it("a strike is a span with a line-through style (neither <s> nor <del> render)", async () => {
    const e = edit(PLAIN, 0, (runs) =>
      markRange(runs, 0, 9, 13, [{ type: "strike" }])
    );
    expect(e.source).toContain(
      `<span style={{ textDecoration: "line-through" }}>docs</span>`
    );
    expect((await render(e.res.moduleSet)).html).toContain("line-through");
  });

  it("refuses a vocabulary tag the renderer doesn't allow", () => {
    const src = `import { Html, Text, CodeInline } from "@react-email/components";
export default function T() {
  return (
    <Html>
      <Text>Run <CodeInline>wraps init</CodeInline> now.</Text>
      <Text>Then run something else, and also this.</Text>
    </Html>
  );
}
`;
    const { ms, id, runs } = read(src, 1);
    expect(() =>
      applyOps(ms, [
        {
          op: "setInline",
          id,
          runs: markRange(runs, 0, 5, 9, [{ type: "code" }]),
        },
      ])
    ).toThrow(/new <CodeInline>: the renderer doesn't allow this component/);
  });

  it("copies only the template's literal attributes (strings, flags, all-literal style) onto a new mark", () => {
    const src = `import { Html, Text, Link } from "@react-email/components";
export default function T({ go }) {
  return (
    <Html>
      <Text className="p">Read the <Link className="u" style={{ color: "red" }} data-tone={go} onClick={go} href="https://a.dev">docs</Link> now.</Text>
      <Text className="p">Another paragraph, with words in it.</Text>
    </Html>
  );
}
`;
    const e = edit(src, 1, (runs) =>
      markRange(runs, 0, 0, 7, [{ type: "link", href: "https://b.dev" }])
    );
    expect(e.source).toContain(
      `<Link className="u" style={{ color: "red" }} href="https://b.dev">Another</Link>`
    );
    expect(e.source).not.toMatch(
      /<Link className="u"[^>]*href="https:\/\/b.dev"[^>]*(data-tone|onClick)/
    );
  });

  it("drops a style object that names a variable or calls something", () => {
    const src = `import { Html, Text, Link } from "@react-email/components";
export default function T({ tone }) {
  return (
    <Html>
      <Text className="p">Read the <Link className="u" style={{ color: tone }} href="https://a.dev">docs</Link> now.</Text>
      <Text className="p">Another paragraph, with words in it.</Text>
    </Html>
  );
}
`;
    const e = edit(src, 1, (runs) =>
      markRange(runs, 0, 0, 7, [{ type: "link", href: "https://b.dev" }])
    );
    expect(e.source).toContain(
      `<Link className="u" href="https://b.dev">Another</Link>`
    );
  });
});

describe("hrefs that JSX strings can't hold", () => {
  it.each([
    'https://x.dev/a"b',
    "https://x.dev/a\\b",
    "https://x.dev/?a=1&amp;b=2",
    "https://x.dev/a&b",
  ])("write %s and read it back exactly", (href) => {
    const neu = edit(PLAIN, 0, (runs) =>
      markRange(runs, 0, 9, 13, [{ type: "link", href }])
    );
    expect(neu.runs.find((r) => r.marks.length)?.marks[0]).toMatchObject({
      type: "link",
      href,
    });
    expect(undo(neu.res).files[ENTRY]).toBe(PLAIN);
    // and retargeting a kept link
    const kept = edit(FIXTURE, 1, (runs) =>
      runs.map((r) => ({
        ...r,
        marks: r.marks.map((m) => (m.type === "link" ? { ...m, href } : m)),
      }))
    );
    expect(
      kept.runs
        .find((r) => r.marks.some((m) => m.type === "link"))
        ?.marks.find((m) => m.type === "link")
    ).toMatchObject({ href });
    expect(kept.source).toContain(`className="text-gray-900 underline"`);
  });
});

describe("limits", () => {
  it("the schema caps the characters of all the runs together", () => {
    const run = {
      type: "text",
      text: "a".repeat(LIMITS.inlineTextChars),
      marks: [],
    };
    const ok = { op: "setInline", id: "0#aaaaaa", runs: [run, run, run, run] };
    expect(opSchema.safeParse(ok).success).toBe(true); // 4 x 50k = 200k
    const over = {
      ...ok,
      runs: [
        ...ok.runs,
        { type: "br", marks: [{ type: "link", href: "h".repeat(2) }] },
      ],
    };
    expect(opSchema.safeParse(over).success).toBe(false);
    const manyHrefs = {
      ...ok,
      runs: Array.from({ length: 200 }, () => ({
        type: "text",
        text: "x",
        marks: [{ type: "link", href: "h".repeat(LIMITS.inlineHrefChars) }],
      })),
    };
    expect(opSchema.safeParse(manyHrefs).success).toBe(false);
  });

  it("a setInline that changes nothing still costs its analysis, so a list of them hits the parse budget", () => {
    const big = `${FIXTURE}// ${"x".repeat(2200)}\n`;
    const { ms, id, runs } = read(big, 1);
    const ops = Array.from({ length: 1000 }, () => ({
      op: "setInline",
      id,
      runs,
    }));
    expect(() => applyOps(ms, ops)).toThrow(/re-parses more than/);
    // a handful is fine
    expect(() => applyOps(ms, ops.slice(0, 5))).not.toThrow();
  });
});

describe("string-only library components take no marks", () => {
  const src = `import { Html } from "@react-email/components";
import { PrimaryButton, SecondaryButton } from "./_components/site-kit";
export default function T() {
  return (
    <Html>
      <SecondaryButton href="https://wraps.dev/mcp">MCP reference</SecondaryButton>
      <PrimaryButton href="https://wraps.dev">Get started</PrimaryButton>
    </Html>
  );
}
`;
  it.each([0, 1])(
    "refuses a link, bold or break inside button %i, and allows plain typing",
    (i) => {
      const { ms, id, runs } = read(src, i);
      const first = runs[0] as Extract<Run, { type: "text" }>;
      for (const marks of [
        [{ type: "link", href: "https://x.dev" }],
        [{ type: "bold" }],
      ] as Mark[][]) {
        const err = (() => {
          try {
            applyOps(ms, [
              { op: "setInline", id, runs: [{ ...first, marks }] },
            ]);
          } catch (e) {
            return e;
          }
        })();
        expect(err).toBeInstanceOf(OpError);
        expect((err as Error).message).toMatch(/only takes plain text/);
      }
      expect(() =>
        applyOps(ms, [
          { op: "setInline", id, runs: [{ ...first, text: `${first.text}!` }] },
        ])
      ).not.toThrow();
      expect(() =>
        applyOps(ms, [
          { op: "setInline", id, runs: [first, { type: "br", marks: [] }] },
        ])
      ).toThrow(OpError);
    }
  );
});

describe("mark keys and earlier ops in the same list", () => {
  it("a setStyle on the block first leaves a kept link's opening tag byte for byte", () => {
    const { ms, id, runs } = read(FIXTURE, 1);
    const typed = runs.map((r) =>
      r.type === "text" && r.text === " today."
        ? { ...r, text: " today, yes." }
        : r
    );
    const res = applyOps(ms, [
      { op: "setStyle", id, key: "color", value: "red" },
      { op: "setInline", id, runs: typed },
    ]);
    const out = res.moduleSet.files[ENTRY] as string;
    expect(out).toContain(
      `<Link className="text-gray-900 underline" href="https://wraps.dev/docs">`
    );
    expect(out).toContain("today, yes.");
    expect(out).toMatch(/<Text[^>]*color/);
    expect(undo(res).files[ENTRY]).toBe(FIXTURE);
  });

  it("an earlier edit inside the block's children refuses the setInline", () => {
    const { ms, id, runs } = read(FIXTURE, 1);
    const root = parse(ms).root as {
      children: { id: string; children: { id: string }[] }[];
    };
    const hello = (root.children[1] as { children: { id: string }[] })
      .children[0] as { id: string };
    expect(() =>
      applyOps(ms, [
        { op: "setText", id: hello.id, text: "Howdy " },
        { op: "setInline", id, runs },
      ])
    ).toThrow(/already edited earlier in this list/);
    expect(() =>
      applyOps(ms, [
        { op: "setInline", id, runs: runs.slice(0, 2) },
        { op: "setInline", id, runs },
      ])
    ).toThrow(/already edited earlier in this list/);
  });
});

describe("blocks that can't take children", () => {
  it("a fragment, a self-closing element and a locked block are OpErrors", () => {
    const src = `import { Section, Hr } from "@react-email/components";
export default function T() {
  return (
    <>
      <Section>
        loose text
        <Hr />
      </Section>
      <Hr />
    </>
  );
}
`;
    const ms = moduleSetOf(src);
    const tree = parse(ms).root as {
      id: string;
      children: { id: string; children: { id: string }[] }[];
    };
    const runs = [{ type: "text" as const, text: "x", marks: [] }];
    for (const id of [tree.id, (tree.children[1] as { id: string }).id]) {
      expect(() => applyOps(ms, [{ op: "setInline", id, runs }])).toThrow(
        OpError
      );
    }
    expect(() =>
      applyOps(ms, [
        { op: "setInline", id: (tree.children[0] as { id: string }).id, runs },
      ])
    ).toThrow(/block can't be edited as rich text: contains <Hr>/);
  });
});

describe("inlineBlockFor: the editor's read, for the text block around any node", () => {
  /** Every node id in the tree, with its tag (elements) or kind. */
  function nodesOf(ms: ReturnType<typeof moduleSetOf>) {
    const out: { id: string; tag: string }[] = [];
    const walk = (n: {
      id: string;
      kind: string;
      tag?: string;
      children?: unknown[];
    }) => {
      out.push({ id: n.id, tag: n.tag ?? n.kind });
      for (const c of (n.children ?? []) as (typeof n)[]) {
        walk(c);
      }
    };
    const root = parse(ms).root;
    if (root) {
      walk(root as Parameters<typeof walk>[0]);
    }
    return out;
  }

  it("an id inside a mark (the <strong>, the <Link>, its text) answers for the enclosing block", () => {
    const ms = moduleSetOf(FIXTURE);
    const block = blockIds(ms)[1] as string;
    const strong = nodesOf(ms).find((n) => n.tag === "strong")?.id as string;
    const link = nodesOf(ms).find((n) => n.tag === "Link")?.id as string;
    const linkText = nodesOf(ms).find(
      (n) => n.tag === "text" && n.id.startsWith(`${link.split("#")[0]}.`)
    )?.id as string;
    const direct = parseInline(ms, block);
    for (const id of [block, strong, link, linkText]) {
      const r = inlineBlockFor(ms, id);
      expect(r.ok, id).toBe(true);
      if (!r.ok) {
        continue;
      }
      expect(r.blockId).toBe(block);
      expect(direct.ok && r.runs).toEqual(direct.ok && direct.runs);
    }
  });

  it("maps each mark key to its element's tree id, so the island can find the mark's rendered tag", () => {
    const ms = moduleSetOf(FIXTURE);
    const r = inlineBlockFor(ms, blockIds(ms)[1] as string);
    if (!r.ok) {
      throw new Error(r.reason);
    }
    const nodes = nodesOf(ms);
    const keys = new Set(r.runs.flatMap((run) => run.marks.map((m) => m.key)));
    expect(keys.size).toBe(2);
    const tags = Object.entries(r.keyNodeIds).map(
      ([key, id]) =>
        [keys.has(key), nodes.find((n) => n.id === id)?.tag] as const
    );
    expect(tags.sort()).toEqual([
      [true, "Link"],
      [true, "strong"],
    ]);
    expect(r.stringOnlyKeys).toEqual([]);
  });

  it("an <A> or <Code> inside a block lists its key as string-only; the block itself is not", () => {
    const ms = moduleSetOf(SITE_KIT);
    const r = inlineBlockFor(ms, blockIds(ms)[0] as string);
    if (!r.ok) {
      throw new Error(r.reason);
    }
    expect(r.stringOnly).toBe(false);
    const markKey = (text: string) =>
      r.runs.find((run) => run.type === "text" && run.text === text)?.marks[0]
        ?.key;
    expect(r.stringOnlyKeys.sort()).toEqual(
      [markKey("guide"), markKey("wraps init")].sort()
    );
  });

  it("says which new marks would be string-only: a new link is an <A> where the template links with <A>", () => {
    const kit = moduleSetOf(SITE_KIT);
    const k = inlineBlockFor(kit, blockIds(kit)[0] as string);
    expect(k.ok && k.newStringOnlyMarks).toEqual(["code", "link"]);
    const plain = moduleSetOf(FIXTURE);
    const p = inlineBlockFor(plain, blockIds(plain)[1] as string);
    expect(p.ok && p.newStringOnlyMarks).toEqual([]);
  });

  it("passes parseInline's plain and stringOnly through for the block", () => {
    const ms = moduleSetOf(FIXTURE);
    const preview = nodesOf(ms).find((n) => n.tag === "Preview")?.id as string;
    const r = inlineBlockFor(ms, preview);
    expect(r.ok && r.plain).toBe(true);
    const buttons = moduleSetOf(`import { Html } from "@react-email/components";
import { PrimaryButton } from "./_components/site-kit";
export default function T() {
  return (
    <Html>
      <PrimaryButton href="https://wraps.dev">Get started</PrimaryButton>
    </Html>
  );
}
`);
    const b = inlineBlockFor(buttons, blockIds(buttons)[0] as string);
    expect(b.ok && b.stringOnly).toBe(true);
  });

  it("a node with no text block at or above it is refused with no blockId; a block that can't be rich text names itself", () => {
    const ms = moduleSetOf(FIXTURE);
    const root = parse(ms).root?.id as string;
    const none = inlineBlockFor(ms, root);
    expect(none).toEqual({ ok: false, reason: "not inside a text block" });
    expect(inlineBlockFor(ms, "0.9#abcdef")).toMatchObject({ ok: false });
    const pre =
      moduleSetOf(`import { Html, Text } from "@react-email/components";
export default function T() {
  return (
    <Html>
      <Text>{"line one\\nline two"}</Text>
    </Html>
  );
}
`);
    const id = blockIds(pre)[0] as string;
    const r = inlineBlockFor(pre, id);
    expect(r).toEqual({
      ok: false,
      reason: "preformatted text (a string with \\n)",
      blockId: id,
    });
  });

  it("corpus: for every text block, the read gives parseInline's runs, and setInline of them leaves the source byte-identical", () => {
    const files = loadFiles(CORPUS);
    let blocks = 0;
    for (const entry of corpusTemplates()) {
      const ms = { entry, files };
      for (const block of textBlocks(parseEntry(ms))) {
        const direct = parseInline(ms, block.id);
        const r = inlineBlockFor(ms, block.id);
        expect(r.ok, `${entry} ${block.id}`).toBe(direct.ok);
        if (!(r.ok && direct.ok)) {
          continue;
        }
        blocks++;
        expect(r.blockId).toBe(block.id);
        expect(r.runs).toEqual(direct.runs);
        const res = apply(
          ms,
          [{ op: "setInline", id: r.blockId, runs: r.runs }],
          {
            bundleHash: bundleHash(ms),
          }
        );
        expect(res.moduleSet.files[entry], `${entry} ${block.id}`).toBe(
          files[entry]
        );
      }
    }
    expect(blocks).toBeGreaterThan(500);
  });
});

describe("setInline and node ids (whether the canvas may re-map ids by path after one)", () => {
  // The canvas re-maps a held id by its index path only after ops that keep every block's path. A setInline
  // rewrites one block's children, so ids inside the block may change; this pins what happens to the others.

  /**
   * Applies `change` to one block per corpus template (the first it changes). Returns how many were checked, and
   * each id that was lost: one outside the block, or the block's own.
   */
  function idsKeptAfter(change: (runs: InlineRun[]) => InlineRun[] | null): {
    checked: number;
    lost: string[];
  } {
    const files = loadFiles(CORPUS);
    let checked = 0;
    const lost: string[] = [];
    for (const entry of corpusTemplates()) {
      const ms = { entry, files };
      const tree = parseEntry(ms);
      for (const block of textBlocks(tree)) {
        const r = parseInline(ms, block.id);
        const runs = r.ok ? change(structuredClone(r.runs)) : null;
        if (!runs) {
          continue;
        }
        const idsBefore = [...tree.nodes.keys()];
        const res = apply(ms, [{ op: "setInline", id: block.id, runs }], {
          bundleHash: bundleHash(ms),
        });
        const idsAfter = new Set(parseEntry(res.moduleSet).nodes.keys());
        const prefix = `${block.id.split("#")[0]}.`;
        const outside = idsBefore.filter(
          (id) => !id.split("#")[0]?.startsWith(prefix)
        );
        for (const id of [...outside, block.id]) {
          if (!idsAfter.has(id)) {
            lost.push(`${entry} ${block.id}: ${id}`);
          }
        }
        checked++;
        break; // one block per template keeps the run short
      }
    }
    return { checked, lost };
  }

  /** The first unmarked text run with a word in it, and that word. */
  function plainWord(runs: InlineRun[]) {
    const at = runs.findIndex(
      (x) => x.type === "text" && x.marks.length === 0 && /\w{3}/.test(x.text)
    );
    if (at === -1) {
      return null;
    }
    const run = runs[at] as Extract<InlineRun, { type: "text" }>;
    const word = /\w{3,}/.exec(run.text) as RegExpExecArray;
    const end = word.index + word[0].length;
    return {
      at,
      before: run.text.slice(0, word.index),
      word: word[0],
      after: run.text.slice(end),
    };
  }

  it("corpus: bolding a word keeps every id outside the edited block, and the block's own id", () => {
    const { checked, lost } = idsKeptAfter((runs) => {
      const w = plainWord(runs);
      if (!w) {
        return null;
      }
      runs.splice(
        w.at,
        1,
        { type: "text", text: w.before, marks: [] },
        { type: "text", text: w.word, marks: [{ type: "bold" }] },
        { type: "text", text: w.after, marks: [] }
      );
      return runs;
    });
    expect(lost).toEqual([]);
    expect(checked).toBeGreaterThan(30);
  });

  it("corpus: a line break after a word keeps every id outside the edited block, and the block's own id", () => {
    const { checked, lost } = idsKeptAfter((runs) => {
      const w = plainWord(runs);
      if (!w) {
        return null;
      }
      runs.splice(
        w.at,
        1,
        { type: "text", text: w.before + w.word, marks: [] },
        { type: "br", marks: [] },
        { type: "text", text: w.after || "x", marks: [] }
      );
      return runs;
    });
    expect(lost).toEqual([]);
    expect(checked).toBeGreaterThan(30);
  });

  it("corpus: removing a kept mark keeps every id outside the edited block, and the block's own id", () => {
    const { checked, lost } = idsKeptAfter((runs) => {
      const kept = runs
        .flatMap((r) => r.marks)
        .find((m) => m.key !== undefined);
      if (!kept) {
        return null;
      }
      return runs.map((r) => ({
        ...r,
        marks: r.marks.filter(
          (m) => !(m.type === kept.type && m.key === kept.key)
        ),
      }));
    });
    expect(lost).toEqual([]);
    expect(checked).toBeGreaterThan(10);
  });
});
