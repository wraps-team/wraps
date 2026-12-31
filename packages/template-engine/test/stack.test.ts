// "Stack on phones": the two classes a Row's Columns carry, when a template can
// take them, and the writes that add, keep and remove them.
import { describe, expect, it } from "vitest";
import {
  apply,
  bundleHash,
  type DocNode,
  type ElementNode,
  type ModuleSet,
  parse,
  render,
} from "../src/index";
import {
  columnsCanStack,
  placeCanStack,
  STACK_CLASS_NAME,
  stackState,
  withoutStack,
  withStack,
} from "../src/stack";
import { CORPUS, corpusTemplates, loadFiles } from "./helpers";

const ENTRY = "templates/t.tsx";
const CARD = "templates/_components/card.tsx";
const PAIR = "max-[480px]:block max-[480px]:w-auto";

const LIBRARY = `import { Section } from "@react-email/components";
export function Card({ children }) {
  return <Section>{children}</Section>;
}
export function Layout({ children }) {
  return <>{children}</>;
}
`;

const IMPORTS = `import { Body, Column, Container, Head, Html, Row, Section, Tailwind, Text } from "@react-email/components";
import { Card, Layout } from "./_components/card";
`;

/** A template around `root`, the JSX inside `<Html>`. */
function page(root: string, imports = IMPORTS): ModuleSet {
  return {
    entry: ENTRY,
    files: {
      [ENTRY]: `${imports}export default function T() {\n  return (\n<Html>${root}</Html>\n  );\n}\n`,
      [CARD]: LIBRARY,
    },
  };
}

const body = (jsx: string) => `<Body><Container>\n${jsx}\n</Container></Body>`;
/** `<Head />` inside `<Tailwind>`: the shape that can stack. */
const stacking = (jsx: string) =>
  page(`<Tailwind><Head />${body(jsx)}</Tailwind>`);
const inlineOnly = (jsx: string) => page(`<Head />${body(jsx)}`);
const headOutside = (jsx: string) =>
  page(`<Head /><Tailwind>${body(jsx)}</Tailwind>`);

const src = (ms: ModuleSet) => ms.files[ENTRY] as string;
const lines = (ms: ModuleSet) =>
  src(ms)
    .split("\n")
    .map((l) => l.trim());

const elements = (ms: ModuleSet, tag: string) =>
  [...parse(ms).nodes.values()].filter(
    (n): n is ElementNode =>
      (n.kind === "element" || n.kind === "libraryComponent") && n.tag === tag
  );
const find = (ms: ModuleSet, tag: string, nth = 0): ElementNode => {
  const hit = elements(ms, tag)[nth];
  if (!hit) {
    throw new Error(`no <${tag}> #${nth}`);
  }
  return hit;
};

/** Apply, throw on a render issue or an inverse that doesn't restore the input. */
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

const insertColumns = (
  ms: ModuleSet,
  parent = "Container",
  count: 2 | 3 | 4 = 2
) =>
  roundTrip(ms, [
    {
      op: "insert",
      parentId: find(ms, parent).id,
      index: 0,
      node: { palette: "Columns", count },
    },
  ]);

const PLAIN = '<Column style={{ width: "50%" }}>';
const STACKED = `<Column className="${PAIR}" style={{ width: "50%" }}>`;

describe("the Columns insert", () => {
  it("writes the pair, each opening tag on one line, when the template can stack", async () => {
    const r = await insertColumns(stacking("<Text>x</Text>"));
    expect(lines(r.moduleSet).filter((l) => l === STACKED)).toHaveLength(2);
    expect(find(r.moduleSet, "Row").props).toEqual([]);
  });

  it("puts the pair after the width class in a class-width template", async () => {
    const ms = stacking(
      `<Row><Column className="w-1/2"><Text>a</Text></Column></Row>`
    );
    const r = await insertColumns(ms, "Container", 3);
    expect(
      lines(r.moduleSet).filter(
        (l) => l === `<Column className="w-[33.33%] ${PAIR}">`
      )
    ).toHaveLength(3);
  });

  it("renders both rules under 480px and only the width inline", async () => {
    const r = await insertColumns(stacking("<Text>x</Text>"));
    expect(r.html).toContain(
      "@media (max-width:480px){.max-480px_block{display:block!important}}"
    );
    expect(r.html).toContain(
      "@media (max-width:480px){.max-480px_w-auto{width:auto!important}}"
    );
    const cells = r.html.match(/<td[^>]*max-480px_block[^>]*>/g) ?? [];
    expect(cells).toHaveLength(2);
    for (const td of cells) {
      expect(td).toContain('style="width:50%"');
    }
  });

  const AS_TODAY: [string, ModuleSet, string][] = [
    ["an inline-only template", inlineOnly("<Text>x</Text>"), "Container"],
    ["<Head /> outside <Tailwind>", headOutside("<Text>x</Text>"), "Container"],
    [
      "an inner <Tailwind> without its own <Head />",
      stacking("<Tailwind><Section><Text>x</Text></Section></Tailwind>"),
      "Section",
    ],
    [
      "a renamed inner <Tailwind> without its own <Head />",
      page(
        `<Tailwind><Head />${body("<TW><Section><Text>x</Text></Section></TW>")}</Tailwind>`,
        `${IMPORTS.replace("Tailwind, Text", "Tailwind, Tailwind as TW, Text")}`
      ),
      "Section",
    ],
    [
      "a library component between it and <Tailwind>",
      stacking("<Card><Section><Text>x</Text></Section></Card>"),
      "Section",
    ],
    [
      "<Head /> inside a library component's children",
      page(
        `<Tailwind><Layout><Head /></Layout>${body("<Text>x</Text>")}</Tailwind>`
      ),
      "Container",
    ],
  ];

  it.each(AS_TODAY)("writes today's source under %s", async (_name, ms, at) => {
    const r = await insertColumns(ms, at);
    expect(lines(r.moduleSet).filter((l) => l === PLAIN)).toHaveLength(2);
    expect(src(r.moduleSet)).not.toContain("max-[480px]");
  });

  // Two `<head>`s don't render at all, so the pair only has to add no issue.
  it("adds no issue with one <Head /> outside <Tailwind> and one inside", async () => {
    const ms = page(
      `<Head /><Tailwind><Head />${body("<Text>x</Text>")}</Tailwind>`
    );
    const { moduleSet } = apply(
      ms,
      [
        {
          op: "insert",
          parentId: find(ms, "Container").id,
          index: 0,
          node: { palette: "Columns", count: 2 },
        },
      ],
      { bundleHash: bundleHash(ms) }
    );
    expect(lines(moduleSet).filter((l) => l === STACKED)).toHaveLength(2);
    expect((await render(moduleSet)).issues).toEqual((await render(ms)).issues);
  });

  it("keeps a later insert's widths inline beside a stacked Row", async () => {
    const first = await insertColumns(stacking("<Text>x</Text>"));
    const again = await insertColumns(first.moduleSet);
    expect(lines(again.moduleSet).filter((l) => l === STACKED)).toHaveLength(4);
    expect(src(again.moduleSet)).not.toContain("w-[50%]");
  });
});

const TAILWIND = corpusTemplates().filter((entry) =>
  loadFiles(CORPUS)[entry]?.includes("<Tailwind>")
);

describe("the Columns insert over the Tailwind corpus, <Head /> moved inside", () => {
  const files = loadFiles(CORPUS);

  it("has templates to run on", () => {
    expect(TAILWIND.length).toBeGreaterThan(20);
  });

  it.each(TAILWIND)("%s", async (entry) => {
    const source = files[entry] as string;
    const moved = source
      .replace(/[ \t]*<Head \/>\n/, "")
      .replace("<Tailwind>", "<Tailwind>\n<Head />");
    expect(moved).not.toBe(source);
    const ms: ModuleSet = { entry, files: { ...files, [entry]: moved } };
    for (const count of [2, 3, 4] as const) {
      const r = await insertColumns(ms, "Container", count);
      expect(r.moduleSet.files[entry]?.split(PAIR)).toHaveLength(count + 1);
    }
  });
});

describe("setColumns", () => {
  const column = (className?: string) =>
    `<Column${className ? ` className="${className}"` : ""} style={{ width: "50%" }}><Text>a</Text></Column>`;
  const row = (...columns: string[]) => `<Row>\n${columns.join("\n")}\n</Row>`;
  const setColumns = (ms: ModuleSet, widths: number[]) =>
    roundTrip(ms, [{ op: "setColumns", id: find(ms, "Row").id, widths }]);
  const classes = (ms: ModuleSet) =>
    elements(ms, "Column").map(
      (c) => c.props.find((p) => p.name === "className") ?? null
    );

  it.each([
    ["all", [PAIR, PAIR], 3],
    ["some", [PAIR, undefined], 1],
    ["none", [undefined, undefined], 0],
  ])(
    "from 2 to 3 with %s of the Columns stacked",
    async (_which, given, stacked) => {
      const ms = stacking(row(...given.map(column)));
      const r = await setColumns(ms, [34, 33, 33]);
      expect(classes(r.moduleSet).filter(Boolean)).toHaveLength(stacked);
      expect(src(r.moduleSet)).not.toContain("w-[3");
    }
  );

  it("stacks the Columns it adds to an empty Row in a template that can", async () => {
    const r = await setColumns(stacking("<Row></Row>"), [50, 50]);
    expect(lines(r.moduleSet).filter((l) => l === STACKED)).toHaveLength(2);
  });

  it("leaves them unstacked in an empty Row where it can't, and still renders", async () => {
    const r = await setColumns(headOutside("<Row></Row>"), [50, 50]);
    expect(lines(r.moduleSet).filter((l) => l === PLAIN)).toHaveLength(2);
  });

  it("rewrites widths without touching the pair", async () => {
    const ms = stacking(
      row(column(`w-1/2 ${PAIR}`), column(PAIR)).replace(
        ` style={{ width: "50%" }}`,
        ""
      )
    );
    const r = await setColumns(ms, [30, 70]);
    expect(src(r.moduleSet)).toContain(`className="w-[30%] ${PAIR}"`);
    expect(src(r.moduleSet)).toContain(
      `className="${PAIR}" style={{ width: "70%" }}`
    );
  });

  it("setStyle width leaves the pair alone", async () => {
    const ms = stacking(row(column(PAIR), column(PAIR)));
    const r = await roundTrip(ms, [
      { op: "setStyle", id: find(ms, "Column").id, key: "width", value: "40%" },
    ]);
    expect(src(r.moduleSet)).toContain(
      `className="${PAIR}" style={{ width: "40%" }}`
    );
  });
});

describe('setProp className "null"', () => {
  const classOps = (ms: ModuleSet, value: string | null) =>
    elements(ms, "Column").map((c) => ({
      op: "setProp",
      id: c.id,
      name: "className",
      value,
    }));
  const ids = (ms: ModuleSet) => [...parse(ms).nodes.keys()].sort();

  it("on then off leaves no className, the same ids and the same HTML", async () => {
    const ms = stacking(
      `<Row>\n<Column style={{ width: "50%" }}><Text>a</Text></Column>\n<Column style={{ width: "50%" }}><Text>b</Text></Column>\n</Row>`
    );
    const on = await roundTrip(ms, classOps(ms, PAIR));
    expect(src(on.moduleSet).split(PAIR)).toHaveLength(3);
    const off = await roundTrip(on.moduleSet, classOps(on.moduleSet, null));
    expect(src(off.moduleSet)).not.toContain("className");
    expect(ids(off.moduleSet)).toEqual(ids(ms));
    expect(off.html).toBe((await render(ms)).html);
  });

  it("removes the attribute and the whitespace before it", async () => {
    const ms = stacking(`<Text className="m-0" id="a">x</Text>`);
    const r = await roundTrip(ms, [
      {
        op: "setProp",
        id: find(ms, "Text").id,
        name: "className",
        value: null,
      },
    ]);
    expect(src(r.moduleSet)).toContain(`<Text id="a">x</Text>`);
  });

  it("does nothing when there is no className", async () => {
    const ms = stacking("<Text>x</Text>");
    const r = await roundTrip(ms, [
      {
        op: "setProp",
        id: find(ms, "Text").id,
        name: "className",
        value: null,
      },
    ]);
    expect(r.moduleSet.files).toEqual(ms.files);
    expect(r.diffs).toEqual([]);
  });

  it("keeps a line comment before the attribute from taking the tag's end", async () => {
    const ms = stacking(`<Text // note\n  className="m-0">x</Text>`);
    const r = await roundTrip(ms, [
      {
        op: "setProp",
        id: find(ms, "Text").id,
        name: "className",
        value: null,
      },
    ]);
    expect(src(r.moduleSet)).not.toContain("className");
  });

  const removeFrom = (ms: ModuleSet, tag: string) => ({
    op: "setProp",
    id: find(ms, tag).id,
    name: "className",
    value: null,
  });
  const inRow = (column: string) => `<Row>\n${column}\n</Row>`;

  it.each([
    [
      "a braced string",
      "Text",
      '<Text className={"m-0"}>x</Text>',
      "<Text>x</Text>",
    ],
    [
      "a template literal",
      "Text",
      "<Text className={`m-0`}>x</Text>",
      "<Text>x</Text>",
    ],
    [
      "the bare attribute",
      "Text",
      "<Text className>x</Text>",
      "<Text>x</Text>",
    ],
    [
      "a self-closing tag",
      "Column",
      inRow('<Column className="m-0" />'),
      "<Column />",
    ],
    [
      "one attribute per line",
      "Text",
      '<Text\n  id="a"\n  className="m-0"\n>x</Text>',
      '<Text\n  id="a"\n>x</Text>',
    ],
    [
      "a block comment before it",
      "Text",
      '<Text /* c */ className="m-0">x</Text>',
      "<Text /* c */>x</Text>",
    ],
    [
      "a URL earlier on the line",
      "Text",
      '<Text title="https://wraps.dev" className="m-0">x</Text>',
      '<Text title="https://wraps.dev">x</Text>',
    ],
    [
      "nothing after it but the next attribute",
      "Text",
      '<Text className="m-0"id="a">x</Text>',
      '<Text id="a">x</Text>',
    ],
    [
      "no space on either side",
      "Text",
      '<Text id="b"className="m-0"title="t">x</Text>',
      '<Text id="b" title="t">x</Text>',
    ],
    [
      "nothing between it and style",
      "Column",
      inRow('<Column className="m-0"style={{ width: "50%" }} />'),
      '<Column style={{ width: "50%" }} />',
    ],
  ])("removes a className written as %s", async (_name, tag, jsx, left) => {
    const ms = stacking(jsx);
    // roundTrip requires Undo to restore the exact bytes.
    const r = await roundTrip(ms, [removeFrom(ms, tag)]);
    expect(src(r.moduleSet)).toContain(left);
    expect(src(r.moduleSet)).not.toContain("className");
  });

  it("writes null over a className that is a reference, as for any prop", async () => {
    const ms = stacking("<Text className={x}>x</Text>");
    const r = await roundTrip(ms, [removeFrom(ms, "Text")]);
    expect(src(r.moduleSet)).toContain("<Text className={null}>");
  });

  it("refuses a computed className, as for any prop", () => {
    const ms = stacking('<Text className={"a" + "b"}>x</Text>');
    expect(() =>
      apply(ms, [removeFrom(ms, "Text")], { bundleHash: bundleHash(ms) })
    ).toThrow('prop "className" is code');
  });

  it("leaves other props as they were: null is written", async () => {
    const ms = stacking(`<Text id="a">x</Text>`);
    const r = await roundTrip(ms, [
      { op: "setProp", id: find(ms, "Text").id, name: "id", value: null },
    ]);
    expect(src(r.moduleSet)).toContain("<Text id={null}>");
  });
});

/** The Row's ancestors and its children, from the parsed tree. */
function around(ms: ModuleSet) {
  const doc = parse(ms);
  const childrenOf = (n: DocNode) => ("children" in n ? n.children : []);
  const path = (n: DocNode, above: DocNode[]): DocNode[] | null => {
    if (n.kind === "element" && n.tag === "Row") {
      return above;
    }
    for (const c of childrenOf(n)) {
      const hit = path(c, [n, ...above]);
      if (hit) {
        return hit;
      }
    }
    return null;
  };
  return {
    place: placeCanStack(path(doc.root as DocNode, []) ?? [], childrenOf),
    columns: columnsCanStack(childrenOf(find(ms, "Row"))),
  };
}

describe("placeCanStack", () => {
  const ROW = "<Row><Column><Text>a</Text></Column></Row>";

  it.each([
    ["can", stacking(ROW), { ok: true }],
    ["has no <Tailwind>", inlineOnly(ROW), "no-tailwind"],
    ["has <Head /> outside <Tailwind>", headOutside(ROW), "head-outside"],
    ["has no <Head />", page(`<Tailwind>${body(ROW)}</Tailwind>`), "no-head"],
    [
      "has the Row in a library component",
      stacking(`<Card>${ROW}</Card>`),
      "code",
    ],
    [
      "has <Head /> in a condition",
      page(`<Tailwind>{true && <Head />}${body(ROW)}</Tailwind>`),
      "code",
    ],
    [
      "has <Head /> in a library component",
      page(`<Tailwind><Layout><Head /></Layout>${body(ROW)}</Tailwind>`),
      "code",
    ],
    [
      "has <Tailwind> only inside a library component",
      page(`<Head /><Card>${body(ROW)}</Card>`),
      "code",
    ],
  ])("a template that %s", (_name, ms, answer) => {
    expect(around(ms).place).toEqual(
      typeof answer === "string" ? { ok: false, reason: answer } : answer
    );
  });
});

describe("columnsCanStack", () => {
  const answer = (columns: string) =>
    around(stacking(`<Row>${columns}</Row>`)).columns.ok;

  it.each([
    ["no Columns", ""],
    ["bare Columns", "<Column /><Column />"],
    ["a space between", `<Column />{" "}<Column />`],
    ["other classes", `<Column className="w-1/2 p-2 overflow-hidden" />`],
    ["the pair", `<Column className="${PAIR}" />`],
    ["a literal style", `<Column style={{ width: "50%", padding: 8 }} />`],
  ])("yes: %s", (_name, columns) => {
    expect(answer(columns)).toBe(true);
  });

  it.each([
    ["a child that isn't a Column", "<Column /><Text>x</Text>"],
    ["a condition", "<Column />{true && <Column />}"],
    ["a spread", "<Column {...{}} />"],
    ["a computed className", `<Column className={"a" + "b"} />`],
    ["a style that isn't a literal", "<Column style={{}.x} />"],
    ["a spread in style", "<Column style={{ ...{} }} />"],
    ["a computed style key", `<Column style={{ ["wid" + "th"]: 1 }} />`],
    ["an inline display", `<Column style={{ display: "none" }} />`],
    ["hidden", `<Column className="hidden" />`],
    [
      "a display class behind a variant",
      `<Column className="max-sm:hidden" />`,
    ],
    ["table-cell", `<Column className="sm:table-cell" />`],
    ["an important display", `<Column className="!block" />`],
    ["a display property", `<Column className="sm:[display:none]" />`],
    [
      "the pair's class, important",
      `<Column className="max-[480px]:!block" />`,
    ],
  ])("no: %s", (_name, columns) => {
    expect(answer(columns)).toBe(false);
  });
});

describe("the classes", () => {
  const columns = (...names: (string | undefined)[]) =>
    names.map((value) => ({
      kind: "element",
      props:
        value === undefined
          ? []
          : [{ name: "className", kind: "literal", value }],
    }));

  it.each([
    ["on", columns(PAIR, `p-2 ${PAIR}`)],
    ["off", columns(undefined, "p-2")],
    ["off", columns()],
    ["mixed", columns(PAIR, "p-2")],
    ["mixed", columns("max-[480px]:block", "max-[480px]:block")],
  ])("reads %s", (state, given) => {
    expect(stackState(given)).toBe(state);
  });

  it("adds what is missing and keeps every other class in order", () => {
    expect(STACK_CLASS_NAME).toBe(PAIR);
    expect(withStack("")).toBe(PAIR);
    expect(withStack("w-1/2 max-[480px]:w-auto p-2")).toBe(
      "w-1/2 max-[480px]:w-auto p-2 max-[480px]:block"
    );
  });

  it("removes exact tokens only", () => {
    expect(withoutStack("p-2 max-[480px]:block w-1/2 max-[480px]:w-auto")).toBe(
      "p-2 w-1/2"
    );
    expect(withoutStack("max-[480px]:w-full dark:max-[480px]:block")).toBe(
      "max-[480px]:w-full dark:max-[480px]:block"
    );
    expect(withoutStack(PAIR)).toBe("");
  });
});
