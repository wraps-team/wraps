// Layout ops (plan 091c): Tailwind-aware setStyle, the Section and Columns
// palette inserts, and setColumns. Every case round-trips through its inverse.
import { describe, expect, it } from "vitest";
import {
  apply,
  bundleHash,
  type ElementNode,
  type ModuleSet,
  OpError,
  opSchema,
  parse,
  render,
} from "../src/index";

const ENTRY = "templates/t.tsx";

const HEAD = `import { Body, Button, Column, Container, Head, Html, Row, Section, Tailwind, Text } from "@react-email/components";
export default function T() {
`;

/** A one-file template whose body is `jsx`, with or without <Tailwind>. */
function tpl(jsx: string, tailwind = true): ModuleSet {
  const inner = `<Body><Container>\n${jsx}\n</Container></Body>`;
  const body = tailwind
    ? `<Tailwind><Head />${inner}</Tailwind>`
    : `<Head />${inner}`;
  return {
    entry: ENTRY,
    files: {
      [ENTRY]: `${HEAD}  return (\n<Html>${body}</Html>\n  );\n}\n`,
    },
  };
}

const find = (ms: ModuleSet, tag: string, nth = 0): ElementNode => {
  const hits = [...parse(ms).nodes.values()].filter(
    (n): n is ElementNode =>
      (n.kind === "element" || n.kind === "libraryComponent") && n.tag === tag
  );
  const hit = hits[nth];
  if (!hit) {
    throw new Error(`no <${tag}> #${nth}`);
  }
  return hit;
};

const src = (ms: ModuleSet) => ms.files[ENTRY] as string;

/** Apply, require the result to render cleanly, require the inverse to restore exact bytes. */
async function roundTrip(ms: ModuleSet, ops: unknown[]) {
  const result = apply(ms, ops, { bundleHash: bundleHash(ms) });
  const rendered = await render(result.moduleSet);
  if (rendered.issues.length > 0) {
    throw new Error(`renders with issues: ${JSON.stringify(rendered.issues)}`);
  }
  const back = apply(result.moduleSet, result.inverse, {
    bundleHash: bundleHash(result.moduleSet),
    allowInternal: true,
  });
  if (JSON.stringify(back.moduleSet.files) !== JSON.stringify(ms.files)) {
    throw new Error("the inverse did not restore the input");
  }
  return { ...result, html: rendered.html };
}

const classOf = (ms: ModuleSet, tag = "Text") => {
  const p = find(ms, tag).props.find((x) => x.name === "className");
  return p?.kind === "literal" ? p.value : undefined;
};

const setStyle = (
  ms: ModuleSet,
  key: string,
  value: string | number,
  tag = "Text"
) => roundTrip(ms, [{ op: "setStyle", id: find(ms, tag).id, key, value }]);

describe("setStyle on a Tailwind token", () => {
  // [key, value, className before, className after]
  const rows: [string, string | number, string, string][] = [
    ["padding", "16px", "p-4 text-sm", "p-[16px] text-sm"],
    ["paddingTop", "8px", "pt-2", "pt-[8px]"],
    ["paddingRight", "8px", "pr-2", "pr-[8px]"],
    ["paddingBottom", "8px", "pb-2", "pb-[8px]"],
    ["paddingLeft", "8px", "pl-2", "pl-[8px]"],
    ["margin", "4px", "m-0", "m-[4px]"],
    ["marginTop", "8px", "mt-4", "mt-[8px]"],
    ["marginRight", "8px", "mr-auto", "mr-[8px]"],
    ["marginBottom", "8px", "mb-4", "mb-[8px]"],
    ["marginLeft", "8px", "ml-4", "ml-[8px]"],
    ["fontSize", "18px", "text-lg", "text-[18px]"],
    ["fontWeight", 600, "font-bold", "font-[600]"],
    ["lineHeight", "24px", "leading-relaxed", "leading-[24px]"],
    ["borderWidth", "2px", "border", "border-[2px]"],
    ["borderWidth", "3px", "border-2", "border-[3px]"],
    ["borderColor", "#ff0000", "border-gray-200", "border-[#ff0000]"],
    ["borderRadius", "6px", "rounded-md", "rounded-[6px]"],
    ["borderRadius", "6px", "rounded", "rounded-[6px]"],
    ["width", "320px", "w-1/2", "w-[320px]"],
    ["width", "50%", "w-full", "w-[50%]"],
    ["maxWidth", "600px", "max-w-md", "max-w-[600px]"],
    ["textAlign", "center", "text-left", "text-center"],
    ["color", "#112233", "text-gray-700", "text-[#112233]"],
    ["backgroundColor", "#112233", "bg-white", "bg-[#112233]"],
  ];

  it.each(rows)(
    "%s %s: token present is rewritten in place (%s)",
    async (key, value, before, after) => {
      const ms = tpl(`<Text className="${before}">Hi</Text>`);
      const r = await setStyle(ms, key, value);
      expect(classOf(r.moduleSet)).toBe(after);
      expect(src(r.moduleSet)).not.toContain("style=");
    }
  );

  it.each(rows)("%s %s: token absent goes inline (%s)", async (key, value) => {
    const ms = tpl(`<Text className="underline">Hi</Text>`);
    const r = await setStyle(ms, key, value);
    expect(classOf(r.moduleSet)).toBe("underline");
    expect(src(r.moduleSet)).toContain(`${key}: ${JSON.stringify(value)}`);
  });

  it.each(rows)(
    "%s %s: no Tailwind on the node goes inline (%s)",
    async (key, value) => {
      const ms = tpl("<Text>Hi</Text>", false);
      const r = await setStyle(ms, key, value);
      expect(src(r.moduleSet)).not.toMatch(/className/);
      expect(src(r.moduleSet)).toContain(`${key}: ${JSON.stringify(value)}`);
    }
  );

  it.each(rows)(
    "%s %s: a className that is not a literal goes inline (%s)",
    async (key, value) => {
      const ms = tpl('<Text className={"p-4" + " x"}>Hi</Text>');
      const r = await setStyle(ms, key, value);
      expect(src(r.moduleSet)).toContain('className={"p-4" + " x"}');
      expect(src(r.moduleSet)).toContain(`${key}: ${JSON.stringify(value)}`);
    }
  );

  it("writes a number the way Tailwind needs it", async () => {
    const r = await setStyle(
      tpl(`<Text className="p-4 leading-6">Hi</Text>`),
      "padding",
      12
    );
    expect(classOf(r.moduleSet)).toBe("p-[12px] leading-6");
    const l = await setStyle(
      tpl(`<Text className="leading-6">Hi</Text>`),
      "lineHeight",
      1.5
    );
    expect(classOf(l.moduleSet)).toBe("leading-[1.5]");
  });

  it("joins a value with spaces by underscores", async () => {
    const r = await setStyle(
      tpl(`<Text className="p-4">Hi</Text>`),
      "padding",
      "8px 16px"
    );
    expect(classOf(r.moduleSet)).toBe("p-[8px_16px]");
    expect(r.html).toContain("padding:8px 16px");
  });

  it("falls back to inline when the value has no token form", async () => {
    const ms = tpl(`<Text className="text-gray-700 font-bold">Hi</Text>`);
    const c = await setStyle(ms, "color", "rebeccapurple");
    expect(classOf(c.moduleSet)).toBe("text-gray-700 font-bold");
    expect(src(c.moduleSet)).toContain('color: "rebeccapurple"');
    const w = await setStyle(ms, "fontWeight", "heavy");
    expect(src(w.moduleSet)).toContain('fontWeight: "heavy"');
  });

  it("never rewrites a variant token", async () => {
    const ms = tpl(
      `<Text className="md:p-4 hover:text-lg sm:text-center">Hi</Text>`
    );
    for (const [key, value] of [
      ["padding", "9px"],
      ["fontSize", "9px"],
      ["textAlign", "right"],
    ] as const) {
      const r = await setStyle(ms, key, value);
      expect(classOf(r.moduleSet)).toBe("md:p-4 hover:text-lg sm:text-center");
    }
  });

  it("does not take max-w for w, nor border-collapse for a border width", async () => {
    const a = await setStyle(
      tpl(`<Text className="max-w-md">Hi</Text>`),
      "width",
      "10px"
    );
    expect(classOf(a.moduleSet)).toBe("max-w-md");
    const b = await setStyle(
      tpl(`<Text className="border-collapse">Hi</Text>`),
      "borderWidth",
      "2px"
    );
    expect(classOf(b.moduleSet)).toBe("border-collapse");
  });

  describe("tokens that share a prefix", () => {
    const text = "text-gray-700 text-lg text-center";
    it("text-: size, colour and align leave each other alone", async () => {
      const ms = tpl(`<Text className="${text}">Hi</Text>`);
      expect(classOf((await setStyle(ms, "fontSize", "20px")).moduleSet)).toBe(
        "text-gray-700 text-[20px] text-center"
      );
      expect(classOf((await setStyle(ms, "color", "#abcdef")).moduleSet)).toBe(
        "text-[#abcdef] text-lg text-center"
      );
      expect(
        classOf((await setStyle(ms, "textAlign", "right")).moduleSet)
      ).toBe("text-gray-700 text-lg text-right");
    });
    it("text-: an arbitrary size and an arbitrary colour are told apart", async () => {
      const ms = tpl(`<Text className="text-[#ff0000] text-[18px]">Hi</Text>`);
      expect(classOf((await setStyle(ms, "fontSize", "20px")).moduleSet)).toBe(
        "text-[#ff0000] text-[20px]"
      );
      expect(classOf((await setStyle(ms, "color", "#00ff00")).moduleSet)).toBe(
        "text-[#00ff00] text-[18px]"
      );
    });
    it("border-: width and colour leave each other alone", async () => {
      const ms = tpl(`<Text className="border-2 border-gray-200">Hi</Text>`);
      expect(
        classOf((await setStyle(ms, "borderWidth", "5px")).moduleSet)
      ).toBe("border-[5px] border-gray-200");
      expect(
        classOf((await setStyle(ms, "borderColor", "#123456")).moduleSet)
      ).toBe("border-2 border-[#123456]");
      const hex = tpl(
        `<Text className="border-[#111111] border-[3px]">Hi</Text>`
      );
      expect(
        classOf((await setStyle(hex, "borderWidth", "1px")).moduleSet)
      ).toBe("border-[#111111] border-[1px]");
      expect(
        classOf((await setStyle(hex, "borderColor", "#222222")).moduleSet)
      ).toBe("border-[#222222] border-[3px]");
    });
    it("font-: weight leaves the family alone", async () => {
      const ms = tpl(`<Text className="font-sans font-bold">Hi</Text>`);
      expect(classOf((await setStyle(ms, "fontWeight", 300)).moduleSet)).toBe(
        "font-sans font-[300]"
      );
      const fam = tpl(`<Text className="font-sans">Hi</Text>`);
      const r = await setStyle(fam, "fontWeight", 300);
      expect(classOf(r.moduleSet)).toBe("font-sans");
    });
  });

  describe("a value of another property's type goes inline", () => {
    it.each([
      ["fontSize", "#ff0000", "text-lg"],
      ["fontSize", "inherit", "text-lg"],
      ["borderWidth", "red", "border-2"],
      ["borderWidth", "#123456", "border-2"],
      ["color", "16px", "text-gray-700"],
      ["backgroundColor", "16px", "bg-white"],
      ["borderColor", "2px", "border-gray-200"],
      ["textAlign", "18px", "text-center"],
    ])("%s %s on %s", async (key, value, cls) => {
      const ms = tpl(`<Text className="${cls}">Hi</Text>`);
      const r = await setStyle(ms, key, value);
      expect(classOf(r.moduleSet)).toBe(cls);
      expect(src(r.moduleSet)).toContain(`${key}: ${JSON.stringify(value)}`);
    });
  });

  it("keeps opacity and spacing utilities, which are not colours", async () => {
    const bg = await setStyle(
      tpl(`<Text className="bg-white bg-opacity-50">Hi</Text>`),
      "backgroundColor",
      "#112233"
    );
    expect(classOf(bg.moduleSet)).toBe("bg-[#112233] bg-opacity-50");
    const tx = await setStyle(
      tpl(`<Text className="text-gray-700 text-opacity-75">Hi</Text>`),
      "color",
      "#112233"
    );
    expect(classOf(tx.moduleSet)).toBe("text-[#112233] text-opacity-75");
    const bd = await setStyle(
      tpl(
        `<Text className="border-gray-200 border-opacity-50 border-spacing-10">Hi</Text>`
      ),
      "borderColor",
      "#112233"
    );
    expect(classOf(bd.moduleSet)).toBe(
      "border-[#112233] border-opacity-50 border-spacing-10"
    );
    const only = await setStyle(
      tpl(`<Text className="border-spacing-10">Hi</Text>`),
      "borderColor",
      "#112233"
    );
    expect(classOf(only.moduleSet)).toBe("border-spacing-10");
  });

  it("leaves a className over the class cap to the inline path", () => {
    const long = `text-lg ${"x ".repeat(1100)}`;
    const ms = tpl(`<Text className="${long}">Hi</Text>`);
    const r = apply(
      ms,
      [
        {
          op: "setStyle",
          id: find(ms, "Text").id,
          key: "fontSize",
          value: "20px",
        },
      ],
      { bundleHash: bundleHash(ms) }
    );
    expect(classOf(r.moduleSet)).toBe(long);
    expect(src(r.moduleSet)).toContain('fontSize: "20px"');
  });

  it("refuses a rewrite that breaks the Button padding cap", () => {
    const ms = tpl(
      `<Button className="p-4" href="https://example.com">Go</Button>`
    );
    expect(() =>
      apply(
        ms,
        [
          {
            op: "setStyle",
            id: find(ms, "Button").id,
            key: "padding",
            value: "2000px",
          },
        ],
        {
          bundleHash: bundleHash(ms),
        }
      )
    ).toThrow(OpError);
  });

  it("lets inline style win when only a related token covers the side", async () => {
    const ms = tpl(`<Text className="px-4">Hi</Text>`);
    const r = await setStyle(ms, "paddingLeft", "40px");
    expect(classOf(r.moduleSet)).toBe("px-4");
    expect(src(r.moduleSet)).toContain('paddingLeft: "40px"');
    const tag = /<p [^>]*>/.exec(r.html)?.[0] ?? "";
    expect(tag).toMatch(/padding-left:\s*40px/);
    expect(tag).not.toMatch(/padding-left:\s*16px/);
  });
});

describe("Section and Columns palette inserts", () => {
  const container = (ms: ModuleSet) => find(ms, "Container").id;

  it("inserts a Section holding a Text, with its imports", async () => {
    const ms: ModuleSet = {
      entry: ENTRY,
      files: {
        [ENTRY]: `import { Body, Container, Html } from "@react-email/components";
export default function T() {
  return (
    <Html>
      <Body>
        <Container />
      </Body>
    </Html>
  );
}
`,
      },
    };
    const withKid = tpl("<Text>x</Text>");
    const r = await roundTrip(withKid, [
      {
        op: "insert",
        parentId: container(withKid),
        index: 1,
        node: { palette: "Section" },
      },
    ]);
    expect(src(r.moduleSet)).toContain("<Section>\n");
    expect(r.html).toContain("New paragraph");
    // A template that imports neither Section nor Text gains both, in one specifier edit.
    const spec = ms.files[ENTRY] as string;
    const empty = {
      entry: ENTRY,
      files: {
        [ENTRY]: spec.replace("<Container />", "<Container>\n</Container>"),
      },
    };
    const r2 = await roundTrip(empty, [
      {
        op: "insert",
        parentId: find(empty, "Container").id,
        index: 0,
        node: { palette: "Section" },
      },
    ]);
    expect(src(r2.moduleSet)).toContain(
      "import { Body, Container, Html, Section, Text }"
    );
  });

  it.each([2, 3, 4] as const)(
    "inserts %i Columns that render as one table row of equal widths",
    async (count) => {
      const ms = tpl("<Text>x</Text>");
      const r = await roundTrip(ms, [
        {
          op: "insert",
          parentId: container(ms),
          index: 1,
          node: { palette: "Columns", count },
        },
      ]);
      const s = src(r.moduleSet);
      expect(s.match(/<Column /g)).toHaveLength(count);
      expect(s.match(/<Text>New paragraph<\/Text>/g)).toHaveLength(count);
      const width = `${Math.round(10_000 / count) / 100}%`;
      const tds = r.html.match(
        new RegExp(`<td[^>]*width:${width.replace(".", "\\.")}[^>]*>`, "g")
      );
      expect(tds).toHaveLength(count);
    }
  );

  it("writes widths as classes when the template's Columns already do", async () => {
    const ms = tpl(
      `<Row><Column className="w-1/2"><Text>a</Text></Column><Column className="w-1/2"><Text>b</Text></Column></Row>`
    );
    const r = await roundTrip(ms, [
      {
        op: "insert",
        parentId: container(ms),
        index: 1,
        node: { palette: "Columns", count: 3 },
      },
    ]);
    expect(src(r.moduleSet)).toContain(
      '<Column className="w-[33.33%] max-[480px]:block max-[480px]:w-auto">'
    );
    expect(src(r.moduleSet)).not.toContain("style={{ width");
  });

  it("copies a sibling Text's className into the new Text", async () => {
    const ms = tpl(`<Text className="m-0 text-sm">x</Text>`);
    const r = await roundTrip(ms, [
      {
        op: "insert",
        parentId: container(ms),
        index: 1,
        node: { palette: "Columns", count: 2 },
      },
    ]);
    expect(
      src(r.moduleSet).match(
        /<Text className="m-0 text-sm">New paragraph<\/Text>/g
      )
    ).toHaveLength(2);
  });

  it("the schema takes Columns with 2, 3 or 4 and nothing else", () => {
    const op = (node: unknown) =>
      opSchema.safeParse({ op: "insert", parentId: "0#aaaaaa", index: 0, node })
        .success;
    expect(op({ palette: "Columns", count: 2 })).toBe(true);
    expect(op({ palette: "Columns", count: 4 })).toBe(true);
    expect(op({ palette: "Columns", count: 1 })).toBe(false);
    expect(op({ palette: "Columns", count: 5 })).toBe(false);
    expect(op({ palette: "Columns" })).toBe(false);
    expect(op({ palette: "Section" })).toBe(true);
  });
});

describe("setColumns", () => {
  const twoCols = () =>
    tpl(
      `<Row><Column style={{ width: "50%" }}><Text className="m-0">a</Text></Column><Column style={{ width: "50%" }}><Text>b</Text></Column></Row>`
    );
  const cols = (ms: ModuleSet) => (src(ms).match(/<Column /g) ?? []).length;
  const setCols = (ms: ModuleSet, widths: number[]) =>
    roundTrip(ms, [{ op: "setColumns", id: find(ms, "Row").id, widths }]);

  it("sets each existing Column's width", async () => {
    const r = await setCols(twoCols(), [30, 70]);
    expect(src(r.moduleSet)).toContain('<Column style={{ width: "30%" }}>');
    expect(src(r.moduleSet)).toContain('<Column style={{ width: "70%" }}>');
    expect(r.html).toMatch(/width:30%/);
  });

  it("rewrites a width class in place", async () => {
    const ms = tpl(
      `<Row><Column className="w-1/3 px-2"><Text>a</Text></Column><Column className="w-2/3"><Text>b</Text></Column></Row>`
    );
    const r = await setCols(ms, [25, 75]);
    expect(src(r.moduleSet)).toContain('<Column className="w-[25%] px-2">');
    expect(src(r.moduleSet)).toContain('<Column className="w-[75%]">');
  });

  it("grows: appends Columns built like the palette's", async () => {
    const r = await setCols(twoCols(), [40, 30, 30]);
    expect(cols(r.moduleSet)).toBe(3);
    expect(src(r.moduleSet)).toMatch(
      /<Column style=\{\{ width: "30%" \}\}>\s*<Text>New paragraph<\/Text>\s*<\/Column>\s*<\/Row>/
    );
  });

  it("grows a Row from the template's own class convention", async () => {
    const ms = tpl(
      `<Row><Column className="w-1/2"><Text>a</Text></Column></Row>`
    );
    const r = await setCols(ms, [50, 50]);
    expect(src(r.moduleSet)).toContain('<Column className="w-[50%]">');
  });

  it("shrinks over empty trailing Columns", async () => {
    const ms = tpl(
      `<Row><Column style={{ width: "50%" }}><Text>a</Text></Column><Column style={{ width: "25%" }}><Text>New paragraph</Text></Column><Column style={{ width: "25%" }}></Column></Row>`
    );
    const r = await setCols(ms, [100]);
    expect(cols(r.moduleSet)).toBe(1);
    expect(src(r.moduleSet)).toContain('width: "100%"');
  });

  it("insert 3 columns, then setColumns to 2, then undo both", async () => {
    const ms = tpl("<Text>x</Text>");
    const a = await roundTrip(ms, [
      {
        op: "insert",
        parentId: find(ms, "Container").id,
        index: 1,
        node: { palette: "Columns", count: 3 },
      },
    ]);
    const b = await setCols(a.moduleSet, [50, 50]);
    expect(cols(b.moduleSet)).toBe(2);
    expect(b.html.match(/width:50%/g)).toHaveLength(2);
    // Undo the setColumns, then the insert: the original bytes come back.
    const undoB = apply(b.moduleSet, b.inverse, {
      bundleHash: bundleHash(b.moduleSet),
      allowInternal: true,
    });
    expect(undoB.moduleSet.files).toEqual(a.moduleSet.files);
    const undoA = apply(undoB.moduleSet, a.inverse, {
      bundleHash: bundleHash(undoB.moduleSet),
      allowInternal: true,
    });
    expect(undoA.moduleSet.files).toEqual(ms.files);
  });

  describe("a Row and Columns imported under other names", () => {
    const aliased = (row: string): ModuleSet => ({
      entry: ENTRY,
      files: {
        [ENTRY]: `import { Body, Container, Html, Row as R, Column as C, Text } from "@react-email/components";
export default function T() {
  return (
<Html><Body><Container>
${row}
</Container></Body></Html>
  );
}
`,
      },
    });
    const setAliased = (ms: ModuleSet, widths: number[]) =>
      roundTrip(ms, [{ op: "setColumns", id: find(ms, "R").id, widths }]);

    it("grows, adding a Column import for the new Column", async () => {
      const ms = aliased(
        `<R><C style={{ width: "50%" }}><Text>a</Text></C><C style={{ width: "50%" }}><Text>b</Text></C></R>`
      );
      const r = await setAliased(ms, [40, 30, 30]);
      const out = src(r.moduleSet);
      expect(out).toContain('<C style={{ width: "40%" }}>');
      expect(out).toContain('<Column style={{ width: "30%" }}>');
      const names = out
        .match(/import \{([^}]*)\} from "@react-email\/components"/)?.[1]
        ?.split(",")
        .map((x) => x.trim());
      expect(names).toContain("Column");
      expect(names).toContain("Column as C");
      expect(r.html.match(/width:30%/g)).toHaveLength(2);
    });

    it("shrinks over an empty trailing Column", async () => {
      const ms = aliased(
        `<R><C style={{ width: "50%" }}><Text>a</Text></C><C style={{ width: "50%" }}></C></R>`
      );
      const r = await setAliased(ms, [100]);
      const out = src(r.moduleSet);
      expect(out.match(/<C /g)).toHaveLength(1);
      expect(out).toContain('<C style={{ width: "100%" }}>');
    });
  });

  describe("refusals", () => {
    const refused =
      (ms: ModuleSet, widths: number[], id = find(ms, "Row").id) =>
      () =>
        apply(ms, [{ op: "setColumns", id, widths }], {
          bundleHash: bundleHash(ms),
        });

    it("refuses to remove a Column with content, naming the way out", () => {
      const ms = twoCols();
      expect(refused(ms, [100])).toThrow(/move or remove its blocks first/);
    });
    it("refuses a placeholder Text that was edited", () => {
      const ms = tpl(
        `<Row><Column style={{ width: "50%" }}><Text>a</Text></Column><Column style={{ width: "50%" }}><Text>New paragraph!</Text></Column></Row>`
      );
      expect(refused(ms, [100])).toThrow(OpError);
      const styled = tpl(
        `<Row><Column style={{ width: "50%" }}><Text>a</Text></Column><Column style={{ width: "50%" }}><Text style={{ color: "red" }}>New paragraph</Text></Column></Row>`
      );
      expect(refused(styled, [100])).toThrow(OpError);
      const two = tpl(
        `<Row><Column style={{ width: "50%" }}><Text>a</Text></Column><Column style={{ width: "50%" }}><Text>New paragraph</Text><Text>New paragraph</Text></Column></Row>`
      );
      expect(refused(two, [100])).toThrow(OpError);
    });
    it.each([
      [[50, 40]],
      [[60, 50]],
      [[]],
      [[20, 20, 20, 20, 20]],
      [[50.5, 49.5]],
      [[0, 100]],
    ])("refuses widths %j", (widths) => {
      const ms = twoCols();
      expect(refused(ms, widths as number[])).toThrow(OpError);
    });
    // A trailing Column must hold nothing, or the palette placeholder exactly
    // as written, to be removed: NBSP, JSX spaces and comments are content.
    const trailing = (inner: string, beside = "") =>
      tpl(
        `${beside}<Row><Column style={{ width: "50%" }}><Text>a</Text></Column><Column style={{ width: "50%" }}>${inner}</Column></Row>`
      );
    it.each([
      ["&nbsp;", "&nbsp;"],
      ['{" "}', '{" "}'],
      ["{/* c */}", "{/* c */}"],
      ["a literal U+00A0", "\u00a0"],
    ])("refuses to remove a Column holding %s", (_, inner) => {
      const ms = trailing(inner);
      expect(refused(ms, [100])).toThrow(/move or remove its blocks first/);
    });
    it("refuses a placeholder restyled after insert, and removes one still in its sibling's class", async () => {
      const beside = '<Text className="m-0">intro</Text>';
      const restyled = trailing(
        '<Text className="text-center">New paragraph</Text>',
        beside
      );
      expect(refused(restyled, [100])).toThrow(
        /move or remove its blocks first/
      );
      const asInserted = trailing(
        '<Text className="m-0">New paragraph</Text>',
        beside
      );
      const r = await setCols(asInserted, [100]);
      expect(cols(r.moduleSet)).toBe(1);
    });
    it("refuses a node that is not a Row", () => {
      const ms = twoCols();
      expect(refused(ms, [100], find(ms, "Container").id)).toThrow(
        /needs a <Row>/
      );
    });
    it("refuses a locally defined Row", () => {
      const ms: ModuleSet = {
        entry: ENTRY,
        files: {
          [ENTRY]: `import { Body, Column, Container, Html, Text } from "@react-email/components";
function Row({ children }: { children: unknown }) {
  return <table>{children}</table>;
}
export default function T() {
  return (
<Html><Body><Container>
<Row><Column style={{ width: "50%" }}><Text>a</Text></Column><Column style={{ width: "50%" }}></Column></Row>
</Container></Body></Html>
  );
}
`,
        },
      };
      expect(refused(ms, [100])).toThrow(/needs a <Row>/);
    });
    it("leaves the input untouched when it refuses", () => {
      const ms = twoCols();
      const before = src(ms);
      expect(refused(ms, [100])).toThrow();
      expect(src(ms)).toBe(before);
    });
  });
});
