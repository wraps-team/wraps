// biome-ignore-all lint/suspicious/noTemplateCurlyInString: the strings are template source.
// Symbolic mode (`compile(moduleSet, { symbolic: true })`): every prop read
// is a variable the engine emits itself, so a conditional on a prop compiles
// to a handlebars block instead of keeping one branch.
import { describe, expect, it } from "vitest";
import {
  type CompileOptions,
  compile,
  type ModuleSet,
  render,
} from "../src/index";
import { clearFileCache } from "../src/parse";
import { CORPUS, loadFiles } from "./helpers";
import { guardIntrinsics } from "./intrinsics";
import { SPIKE_CASES } from "./symbolic-spike-cases";

guardIntrinsics();

/** An entry whose component takes `props` and returns `<Html>{body}</Html>`. */
function entry(
  body: string,
  {
    props = "{ x, y }: { x: string; y: string }",
    preamble = "",
    top = "",
  }: { props?: string; preamble?: string; top?: string } = {}
): ModuleSet {
  return {
    entry: "templates/t.tsx",
    files: {
      "templates/t.tsx": `import { Button, Heading, Html, Img, Link, Preview, Section, Tailwind, Text } from "@react-email/components";
${top}
export default function T(${props}) {
  ${preamble}
  return <Html>${body}</Html>;
}
`,
    },
  };
}

describe("the symbolic option", () => {
  const ms = entry("<Text>Hi {x}</Text>");

  it("is off by default", async () => {
    const options: CompileOptions = {};
    const base = await compile(ms);
    expect(base.compiledHtml).toContain("{{x}}");
    expect(await compile(ms, options)).toEqual(base);
    expect(await compile(ms, { symbolic: false })).toEqual(base);
  });

  it("is ignored by render, with and without test data", async () => {
    const conditional = entry("<Text>{x ? 'set' : 'unset'}</Text>");
    const options = { symbolic: true } as object;
    expect(await render(conditional, options)).toEqual(
      await render(conditional)
    );
    const out = await render(conditional, { ...options, props: { x: "" } });
    expect(out.issues).toEqual([]);
    expect(out.html).toContain("unset");
    expect(out.html).not.toContain("{{");
  });
});

const symbolic = (ms: ModuleSet) => compile(ms, { symbolic: true });

/** What `<Html>`'s children compiled to; throws on any issue. */
async function emitted(ms: ModuleSet): Promise<string> {
  const out = await symbolic(ms);
  if (out.issues.length > 0) {
    throw new Error(`issues: ${JSON.stringify(out.issues)}`);
  }
  const body = /<!--html-->(.*?)<\/html>/s.exec(out.compiledHtml);
  return (body?.[1] ?? out.compiledHtml).replace("<!--/$-->", "");
}

describe("a variable on its own", () => {
  // Default mode already writes the placeholder at these sites, so the two
  // modes agree byte for byte.
  it.each([
    ["a child", "<Text>Hi {x}, {y}.</Text>"],
    ["an attribute", "<Img alt={x} src={y} />"],
    ["a URL attribute", "<Link href={x}>go</Link>"],
    ["a style value", "<p style={{ color: x, margin: 0 }}>a</p>"],
    ["a style value of a component", "<Text style={{ color: x }}>a</Text>"],
    ["a template literal", "<Text title={`Hi ${x}`}>{`${x}-${y}`}</Text>"],
    ["string concatenation", '<Text>{"Hi " + x + "!"}</Text>'],
    ["an array of children", "<Text>{[x, ' ', y]}</Text>"],
    ["a joined array", '<Text>{[x, y].join(" ")}</Text>'],
    ["String()", "<Text>{String(x)}</Text>"],
  ])("compiles as in default mode: %s", async (_name, body) => {
    const ms = entry(body);
    const base = await compile(ms);
    expect(base.issues).toEqual([]);
    expect(await symbolic(ms)).toEqual(base);
  });

  it("reaches a library component as a value it can place", async () => {
    const ms = entry("<Card title={x}>{y}</Card>", {
      top: `function Card({ title, children }: { title: string; children: string }) {
  return <Section><Heading as="h2">{title}</Heading><Text>{children}</Text></Section>;
}`,
    });
    const base = await compile(ms);
    expect(base.issues).toEqual([]);
    expect(await symbolic(ms)).toEqual(base);
  });

  it("never takes a destructuring default, as in default mode", async () => {
    const ms = entry("<Text>Hi {name}</Text>", {
      props: '{ name = "there" }: { name?: string }',
    });
    expect(await emitted(ms)).toContain("Hi <!-- -->{{name}}");
    expect(await symbolic(ms)).toEqual(await compile(ms));
  });

  it("leaves the shared style record it came from alone", async () => {
    const ms = entry("<p style={base(x)}>a</p><p style={base(x)}>b</p>", {
      top: "const cache = { margin: 0 };\nconst base = (c: string) => ({ ...cache, color: c });",
    });
    expect(await symbolic(ms)).toEqual(await compile(ms));
  });
});

describe("a dotted read", () => {
  const contact = {
    props: "{ contact }: { contact: { firstName: string } }",
  };

  it.each([
    ["a member", "<Text>{contact.firstName}</Text>", ""],
    ["an optional member", "<Text>{contact?.firstName}</Text>", ""],
    [
      "a destructured member",
      "<Text>{f}</Text>",
      "const { firstName: f } = contact;",
    ],
    [
      "a destructured member with a default",
      "<Text>{firstName}</Text>",
      'const { firstName = "x" } = contact;',
    ],
  ])("emits the dotted name: %s", async (_name, body, preamble) => {
    const out = await symbolic(entry(body, { ...contact, preamble }));
    expect(out.issues).toEqual([]);
    // The SES transform flattens a dotted name into its data key.
    expect(out.compiledHtml).toContain("{{contactFirstName}}");
  });
});

/** The issue messages of a symbolic compile, which must hold no other output rule. */
async function issues(ms: ModuleSet): Promise<string[]> {
  return (await symbolic(ms)).issues.map((i) => i.message);
}

describe("a conditional whose branches are text", () => {
  it.each([
    ["x ? 'a' : 'b'", "{{#if x}}a{{else}}b{{/if}}"],
    ["x ? 'a' : ''", "{{#if x}}a{{/if}}"],
    ["x ? 'a' : null", "{{#if x}}a{{/if}}"],
    ["x ? undefined : 'b'", "{{#if x}}{{else}}b{{/if}}"],
    ["x ? 1 : 2.5", "{{#if x}}1{{else}}2.5{{/if}}"],
    ["!x ? 'a' : 'b'", "{{#if x}}b{{else}}a{{/if}}"],
    ["x && 'a'", "{{#if x}}a{{/if}}"],
    ["!x && 'a'", "{{#if x}}{{else}}a{{/if}}"],
    ["x || 'fb'", "{{#if x}}{{x}}{{else}}fb{{/if}}"],
    ["x ?? 'fb'", "{{#if x}}{{x}}{{else}}fb{{/if}}"],
    ["x || y", "{{#if x}}{{x}}{{else}}{{y}}{{/if}}"],
    ["x ? y : 'b'", "{{#if x}}{{y}}{{else}}b{{/if}}"],
    [
      "x ? (y ? 'a' : 'b') : 'c'",
      "{{#if x}}{{#if y}}a{{else}}b{{/if}}{{else}}c{{/if}}",
    ],
    ["`Hi ${x ? 'a' : 'b'}!`", "Hi {{#if x}}a{{else}}b{{/if}}!"],
    ["'Hi ' + (x || 'you') + '!'", "Hi {{#if x}}{{x}}{{else}}you{{/if}}!"],
    ["x ? `Hi ${x}, we` : 'We'", "{{#if x}}Hi {{x}}, we{{else}}We{{/if}}"],
    // A condition on a constant keeps the one branch, as before.
    ["true && x", "{{x}}"],
    ["(x as string) ? 'a' : 'b'", "{{#if x}}a{{else}}b{{/if}}"],
  ])("emits one string for %s", async (expression, text) => {
    // One string: a second text node would put `<!-- -->` in the block.
    expect(await emitted(entry(`<b>{${expression}}</b>`))).toBe(
      `<b>${text}</b>`
    );
    expect(await emitted(entry(`<b title={${expression}}>t</b>`))).toBe(
      `<b title="${text}">t</b>`
    );
  });

  it("shows nothing for a true or false branch of a child", async () => {
    expect(await emitted(entry("<b>{x ? true : 'b'}</b>"))).toBe(
      "<b>{{#if x}}{{else}}b{{/if}}</b>"
    );
  });

  it("is a style value of an HTML tag", async () => {
    expect(
      await emitted(
        entry("<b style={{ color: x ? 'red' : 'blue', margin: 0 }}>t</b>")
      )
    ).toBe('<b style="color:{{#if x}}red{{else}}blue{{/if}};margin:0">t</b>');
  });

  it("escapes the branches like any text", async () => {
    expect(await emitted(entry("<b>{x ? '<i>' : \"it's\"}</b>"))).toBe(
      "<b>{{#if x}}&lt;i&gt;{{else}}it&#x27;s{{/if}}</b>"
    );
  });
});

describe("a conditional whose branches hold elements", () => {
  it.each([
    ["x ? <i>a</i> : <u>b</u>", "{{#if x}}<i>a</i>{{else}}<u>b</u>{{/if}}"],
    ["!x ? <i>a</i> : <u>b</u>", "{{#if x}}<u>b</u>{{else}}<i>a</i>{{/if}}"],
    ["x && <i>a</i>", "{{#if x}}<i>a</i>{{/if}}"],
    ["!x && <i>a</i>", "{{#if x}}<!-- -->{{else}}<i>a</i>{{/if}}"],
    ["x ? <i>a</i> : null", "{{#if x}}<i>a</i>{{/if}}"],
    ["x || <i>a</i>", "{{#if x}}<!-- -->{{x}}<!-- -->{{else}}<i>a</i>{{/if}}"],
    [
      "x ? <><i>a</i><u>{y}</u></> : 'b'",
      "{{#if x}}<i>a</i><u>{{y}}</u>{{else}}<!-- -->b<!-- -->{{/if}}",
    ],
    [
      "x ? (y ? <i>a</i> : <u>b</u>) : <b>c</b>",
      "{{#if x}}<!-- -->{{#if y}}<i>a</i>{{else}}<u>b</u>{{/if}}<!-- -->{{else}}<b>c</b>{{/if}}",
    ],
    [
      "x && (y && <i>a</i>)",
      "{{#if x}}<!-- -->{{#if y}}<i>a</i>{{/if}}<!-- -->{{/if}}",
    ],
    [
      "x ? [1, 2].map((n) => <i key={n}>{n}</i>) : null",
      "{{#if x}}<i>1</i><i>2</i>{{/if}}",
    ],
    [
      "[1, 2].map((n) => x && <i key={n}>{n}</i>)",
      "{{#if x}}<i>1</i>{{/if}}<!-- -->{{#if x}}<i>2</i>{{/if}}",
    ],
  ])("emits both branches for %s", async (expression, html) => {
    expect(await emitted(entry(`<b>{${expression}}</b>`))).toBe(
      `<b>${html}</b>`
    );
  });

  it("stays whole when a library component picks its children apart", async () => {
    const ms = entry("<Rest><i>first</i>{x && <u>second</u>}</Rest>", {
      top: "const Rest = ({ children }: { children: string[] }) => <b>{children.slice(1)}</b>;",
    });
    expect(await emitted(ms)).toBe("<b>{{#if x}}<u>second</u>{{/if}}</b>");
  });

  it("shows or hides a table cell", async () => {
    const ms = entry(
      "<table><tbody><tr><td>a</td>{x && <td>{x}</td>}</tr></tbody></table>"
    );
    expect(await emitted(ms)).toBe(
      "<table><tbody><tr><td>a</td>{{#if x}}<td>{{x}}</td>{{/if}}</tr></tbody></table>"
    );
  });

  it("reaches a library component as a prop it can place", async () => {
    const ms = entry("<Card icon={x && <i>i</i>} title={x || 'none'} />", {
      top: "const Card = ({ icon, title }: { icon: string; title: string }) => <b>{icon}<u>{title}</u></b>;",
    });
    expect(await emitted(ms)).toBe(
      "<b>{{#if x}}<i>i</i>{{/if}}<u>{{#if x}}{{x}}{{else}}none{{/if}}</u></b>"
    );
  });

  it("counts a branch's elements against the caps under <Tailwind>", async () => {
    const many = `x && <div>{Array.isArray([]) && ${JSON.stringify(
      Array.from({ length: 45 }, (_, i) => i)
    )}.map((a) => <p key={a}>{${JSON.stringify(
      Array.from({ length: 45 }, (_, i) => i)
    )}.map((b) => <i key={b} />)}</p>)}</div>`;
    expect(await issues(entry(`<Tailwind>{${many}}</Tailwind>`))).toEqual([
      "more than 2000 elements under <Tailwind>",
    ]);
  });
});

describe("what a condition may test", () => {
  const VALUE = "`!` on a variable works only as the whole test";

  it.each([
    ["{!x}", ""],
    ["{f(!x)}", "const f = (v: boolean) => (v ? 'a' : 'b');"],
    ["{!!x ? <i>a</i> : null}", ""],
    ["{!x === false ? 'a' : 'b'}", ""],
    ["{hidden ? <i>a</i> : <u>b</u>}", "const hidden = !x;"],
    ["{!x ?? 'a'}", ""],
    ["{y && !x}", ""],
  ])("refuses `!` as a value: %s %s", async (body, preamble) => {
    expect((await issues(entry(`<b>${body}</b>`, { preamble })))[0]).toContain(
      VALUE
    );
  });

  it("refuses `!x || a`", async () => {
    expect(await issues(entry("<b>{!x || 'a'}</b>"))).toEqual([
      "`!x || a` on a variable isn't supported",
    ]);
  });

  it.each([
    "contact.vip ? 'a' : 'b'",
    "contact.vip && 'a'",
    "contact.vip || 'a'",
    "contact.vip ?? 'a'",
    "!contact.vip ? 'a' : 'b'",
  ])("refuses a dotted variable: %s", async (expression) => {
    expect(
      await issues(
        entry(`<b>{${expression}}</b>`, {
          props: "{ contact }: { contact: { vip: string } }",
        })
      )
    ).toEqual(["conditions on a dotted variable aren't supported"]);
  });

  // [the refused form, the rewrite its issue names]
  it.each([
    ["a && b ? X : Y", "a ? (b ? X : Y) : Y"],
    ["a || b ? X : Y", "a ? X : (b ? X : Y)"],
    ["a && b && X", "a && (b && X)"],
    ["(a || b) && X", "a ? X : (b && X)"],
    ["a || b || X", "a || (b || X)"],
    ["(a && b) || X", "a ? (b || X) : X"],
    ["a ?? b ?? X", "a ?? (b ?? X)"],
  ])("refuses the compound test %s and names %s", async (form, rewrite) => {
    const options = { props: "{ a, b }: { a: string; b: string }" };
    const fill = (s: string) =>
      `<b>{${s.replaceAll("X", "<i>1</i>").replaceAll("Y", "<u>2</u>")}}</b>`;
    expect(await issues(entry(fill(form), options))).toEqual([
      `a compound condition isn't supported: write \`${form}\` as \`${rewrite}\``,
    ]);

    // The rewrite the message names renders what the original would, for
    // every combination of set and unset values.
    const out = await symbolic(entry(fill(rewrite), options));
    expect(out.issues).toEqual([]);
    for (const a of ["", "A"]) {
      for (const b of ["", "B"]) {
        const want = await render(entry(fill(form), options), {
          props: form.includes("??")
            ? { a: a || undefined, b: b || undefined }
            : { a, b },
        });
        expect(want.issues).toEqual([]);
        expect(visible(substitute(out.compiledHtml, { a, b }))).toBe(
          visible(want.html)
        );
      }
    }
  });

  it("refuses to test a conditional value", async () => {
    expect(
      await issues(
        entry("<b>{both ? 'a' : 'b'}</b>", { preamble: "const both = x && y;" })
      )
    ).toEqual([
      "a conditional value can't be tested: only a variable itself can",
    ]);
  });
});

/** Fill the five handlebars forms, for branches without the same block twice inside. */
function substitute(html: string, data: Record<string, string>): string {
  let out = html;
  // Innermost blocks first: a match holds no `{{#if`.
  const block =
    /\{\{#if (\w+)\}\}((?:(?!\{\{#if |\{\{\/if\}\}).)*)\{\{\/if\}\}/s;
  for (let m = block.exec(out); m !== null; m = block.exec(out)) {
    const [whenSet, otherwise = ""] = (m[2] as string).split("{{else}}");
    out = out.replace(m[0], () =>
      data[m?.[1] as string] ? (whenSet as string) : otherwise
    );
  }
  return out.replace(/\{\{(\w+)\}\}/g, (_, name: string) => data[name] ?? "");
}

const visible = (html: string) => html.replaceAll("<!-- -->", "");

describe("what a branch may hold", () => {
  const TEXT = "a conditional value must be text or elements";

  it.each([
    ["a record", "<p style={x ? { color: 'red' } : {}}>a</p>"],
    ["a function", "<p>{x ? () => 'a' : 'b'}</p>"],
    ["an array holding a record", "<p>{x ? [{ a: 1 }] : null}</p>"],
    ["an array holding null", "<p>{x ? ['a', null] : 'b'}</p>"],
  ])("refuses %s", async (_name, body) => {
    expect(await issues(entry(body))).toEqual([TEXT]);
  });

  it.each([
    ["text", "x ? '{{/if}}{{#if y}}' : 'b'"],
    ["an array", "x ? ['{{/if}}', <i key='a' />, '{{#if y}}'] : 'b'"],
    ["a fragment", "x ? <>{'{{/if}}'}<i />{'{{#if y}}'}</> : 'b'"],
    ["joined text", "x ? '{{/if}}' + (y ? 'a' : 'c') + '{{#if y}}' : <i />"],
    [
      "a <Tailwind>",
      "x ? <Tailwind>{'{{/if}}'}<i />{'{{#if y}}'}</Tailwind> : <b />",
    ],
    [
      "variable names",
      "x ? [<i key='a' />, all['/if'], <u key='b' />, all['#if y']] : <b />",
    ],
  ])(
    "refuses a hand-written tag that closes the engine's block: %s",
    async (_n, expression) => {
      // Balanced overall, so verifyHtml alone would let it through with the
      // text in the wrong branch.
      const ms = entry(`<b>{${expression}}</b>`, {
        props: "all: Record<string, string>",
        preamble: "const { x, y } = all;",
      });
      expect(await issues(ms)).toEqual([
        "in a conditional branch: {{/if}} closes no open block here",
      ]);
    }
  );

  it("refuses a variable named else in a branch with elements", async () => {
    const ms = entry("<b>{x ? [<i key='a' />, e, <u key='b' />] : null}</b>", {
      props: "{ x, else: e }: { x: string; else: string }",
    });
    expect((await issues(ms))[0]).toContain("in a conditional branch: ");
  });

  it("keeps a whole hand-written block inside a branch", async () => {
    expect(
      await emitted(entry("<b>{x ? 'a{{#if y}}b{{/if}}' : 'c'}</b>"))
    ).toBe("<b>{{#if x}}a{{#if y}}b{{/if}}{{else}}c{{/if}}</b>");
  });

  it("refuses blocks nested past the handlebars cap, before building them", async () => {
    const nest = (inner: string) => {
      let e = inner;
      for (let i = 0; i < 33; i++) {
        e = `x ? (${e}) : null`;
      }
      return e;
    };
    for (const inner of ["'a'", "<i>a</i>"]) {
      expect(await issues(entry(`<b>{${nest(inner)}}</b>`))).toEqual([
        "more than 32 nested conditionals",
      ]);
    }
  });

  it("bounds a block that doubles at every step", async () => {
    const steps = Array.from(
      { length: 30 },
      (_, i) => `const v${i + 1} = x ? [v${i}, v${i}] : null;`
    ).join("\n");
    const text = Array.from(
      { length: 30 },
      (_, i) => `const v${i + 1} = x ? v${i} : v${i};`
    ).join("\n");
    const preamble = (s: string) => `const v0 = x && '0123456789';\n${s}`;
    for (const s of [steps, text]) {
      const out = await symbolic(
        entry("<b>{v30}</b>", { preamble: preamble(s) })
      );
      expect(out.issues.length).toBeGreaterThan(0);
      expect(out.compiledHtml).not.toContain("0123456789");
    }
  });
});

describe("both branches are evaluated, so neither may change the other", () => {
  it("refuses assigning an outer variable inside a branch", async () => {
    const ms = entry("<b>{x ? f() : g()}{state}</b>", {
      preamble: `let state = "none";
  const f = () => { state = "f"; return "f"; };
  const g = () => { state = "g"; return "g"; };`,
    });
    expect((await issues(ms))[0]).toBe(
      "assignment to state inside a conditional on a variable"
    );
  });

  it("refuses reversing an array inside a branch", async () => {
    const ms = entry("<b>{x ? list.reverse() : list}</b>", {
      preamble: "const list = ['a', 'b'];",
    });
    expect(await issues(ms)).toEqual([
      ".reverse() inside a conditional on a variable",
    ]);
  });

  it("lets a component in a branch assign its own variables", async () => {
    const ms = entry("<b>{x ? <Step n={1} /> : <Step n={2} />}</b>", {
      top: `function Step({ n }: { n: number }) {
  let label = "other";
  if (n === 1) { label = "first"; }
  return <i>{label}</i>;
}`,
    });
    expect(await emitted(ms)).toBe(
      "<b>{{#if x}}<i>first</i>{{else}}<i>other</i>{{/if}}</b>"
    );
  });
});

describe("a module value first read inside a branch", () => {
  it("still can't be changed by one", async () => {
    const top = `const c = (() => {
  let n = "a";
  return { set: () => { n = "b"; return "set"; }, get: () => n };
})();`;
    for (const preamble of ["", "const read = c.get();"]) {
      expect(
        await issues(
          entry("<b>{x ? c.set() : c.get()}</b>", { top, preamble })
        ),
        preamble
      ).toEqual(["assignment to n inside a conditional on a variable"]);
    }
  });

  it("may reverse its own array", async () => {
    const ms = entry("<b>{x ? ORDER.join() : 'none'}</b>", {
      top: 'const ORDER = ["a", "b"].reverse();',
    });
    expect(await emitted(ms)).toBe("<b>{{#if x}}b,a{{else}}none{{/if}}</b>");
  });
});

describe("a default for a value that may be undefined", () => {
  const badge = {
    top: `const Badge = ({ label = "New" }: { label?: string }) => <b>{label}</b>;
const Icon = ({ icon = <i>d</i> }: { icon?: string }) => <b>{icon}</b>;
const or = (v = "d") => v;`,
  };

  it.each([
    "<Badge label={x ? 'VIP' : undefined} />",
    "<Badge label={x ? undefined : 'VIP'} />",
    "<Badge label={x && 'VIP'} />",
    "<Badge label={x ? (y && 'VIP') : 'b'} />",
    "<Badge label={x || undefined} />",
    "<Icon icon={x ? <u>a</u> : undefined} />",
    "<Icon icon={x && <u>a</u>} />",
    "<Icon icon={x ? (y && <u>a</u>) : <u>b</u>} />",
    "{or(x ? 'a' : undefined)}",
    "{or(x && <u>a</u>)}",
  ])("is refused, not dropped: %s", async (body) => {
    // `x ? "VIP" : undefined` is one value here, never undefined itself.
    expect(await issues(entry(body, badge))).toEqual([
      "a default for a conditional value that may be undefined isn't supported: write the default in the conditional",
    ]);
  });

  it.each([
    [
      "<Badge label={x || 'none'} />",
      "<b>{{#if x}}{{x}}{{else}}none{{/if}}</b>",
    ],
    [
      "<Badge label={x ? 'VIP' : 'New'} />",
      "<b>{{#if x}}VIP{{else}}New{{/if}}</b>",
    ],
    // A default is for undefined only: null and text around a conditional keep it out.
    ["<Badge label={x ? 'VIP' : null} />", "<b>{{#if x}}VIP{{/if}}</b>"],
    ["<Badge label={`a${x && 'b'}`} />", "<b>a{{#if x}}b{{/if}}</b>"],
    [
      "<Icon icon={x ? <u>a</u> : <i>d</i>} />",
      "<b>{{#if x}}<u>a</u>{{else}}<i>d</i>{{/if}}</b>",
    ],
    ["{or(x ? 'a' : 'd')}", "{{#if x}}a{{else}}d{{/if}}"],
  ])("isn't in the way of %s", async (body, html) => {
    expect(await emitted(entry(body, badge))).toBe(html);
  });
});

describe("a conditional in <Preview>", () => {
  // <Preview> joins its children into one string.
  it.each([
    "{x ? <>Hi {x}</> : <>Hello</>}",
    "Hi {x && <i>a</i>}",
    "{[['a', x && <i key='a'>a</i>]]}",
    "{x ? ['a', 'b'] : 'c'}",
  ])("is refused when it holds elements: %s", async (children) => {
    expect(await issues(entry(`<Preview>${children}</Preview>`))).toEqual([
      "a conditional in <Preview> must hold text",
    ]);
  });

  it("compiles when it holds text", async () => {
    expect(
      await emitted(entry("<Preview>Hi {x ? 'a' : 'b'}, {y}</Preview>"))
    ).toContain(">Hi {{#if x}}a{{else}}b{{/if}}, {{y}}<");
  });
});

describe("a conditional attribute", () => {
  it.each([
    [
      "a URL",
      "<Link href={x ? 'https://a.co' : 'https://b.co'}>a</Link>",
      "href URL scheme is not allowed",
    ],
    [
      "part of a URL",
      "<Link href={`https://a.co/${x ? 'a' : 'b'}`}>a</Link>",
      "href URL scheme is not allowed",
    ],
    ["elements", "<b title={x && <i />}>a</b>", "title can't hold elements"],
    [
      "elements in a style",
      "<b style={{ color: x && <i /> }}>a</b>",
      "style can't hold elements",
    ],
    [
      "true or false",
      "<b aria-hidden={x ? true : false}>a</b>",
      "aria-hidden can't be true or false in a conditional: write the text",
    ],
    [
      "a number in a style",
      "<b style={{ padding: x ? 8 : 16 }}>a</b>",
      'a conditional number in style loses its unit: write it as text, like "8px"',
    ],
    [
      "a component's style",
      '<Button style={{ padding: x ? "2000px" : "1px" }}>a</Button>',
      "a conditional style value isn't supported on <Button>",
    ],
    [
      "a class name",
      "<b className={x ? 'a' : 'b'}>a</b>",
      "className may hold only letters, digits, spaces and _:./#%!()[],+*-",
    ],
  ])("refuses %s", async (_name, body, message) => {
    expect(await issues(entry(body))).toEqual([message]);
  });

  it("keeps a unit the text supplies", async () => {
    expect(
      await emitted(entry("<b style={{ padding: `${x ? 8 : 16}px` }}>a</b>"))
    ).toBe('<b style="padding:{{#if x}}8{{else}}16{{/if}}px">a</b>');
  });
});

const ADDS =
  "`+` on a variable that may be a number isn't supported: to join text, write a template literal";

describe("`+` on variables", () => {
  const ORDER =
    "{ order }: { order: { subtotal: number; tax: number; id: string } }";

  it.each([
    ["order.subtotal + order.tax", ORDER],
    ["order.id + order.tax", ORDER],
    ["a + b", "{ a, b }"],
    ["a + b", "{ a, b }: { a: Money; b: Money }"],
    ["a + b", "{ a, b }: { a: number; b: number }"],
    // Added first, joined second.
    ["a + b + ' in total'", "{ a, b }"],
    ["[a, b].reduce((sum, v) => sum + v)", "{ a, b }"],
    ["(a || b) + b", "{ a, b }"],
    ["(a ? b : 'none') + b", "{ a, b }"],
    ["(a ? 1 : 'none') + b", "{ a, b }"],
    // With `a` unset, null + 100 is a sum.
    ["(a ? 'x' : null) + b", "{ a, b }"],
    ["(a ? 'x' : null) + b", "{ a, b }: { a: string; b: number }"],
    ["(a && 'x') + b", "{ a, b }"],
    ["(a && 'x') + b", "{ a, b }: { a: string; b: number }"],
  ])("is refused unless it surely joins text: %s, %s", async (sum, props) => {
    const ms = entry(`<b>{${sum}}</b>`, { props, top: "type Money = number;" });
    expect(await issues(ms)).toEqual([ADDS]);
  });

  it.each([
    ['"Total " + a + b', "{ a, b }", "Total {{a}}{{b}}"],
    ["`${a}${b}`", "{ a, b }", "{{a}}{{b}}"],
    ["`${a}${b}`", "{ a, b }: { a: number; b: number }", "{{a}}{{b}}"],
    ["a + ' ' + b", "{ a, b }", "{{a}} {{b}}"],
    ["a + b", "{ a, b }: { a: string; b: string }", "{{a}}{{b}}"],
    ["a + b", "{ a, b }: { a: number; b?: string }", "{{a}}{{b}}"],
    ["(a ? 'x' : 'y') + b", "{ a, b }", "{{#if a}}x{{else}}y{{/if}}{{b}}"],
    ["(a ? 'x' : '') + b", "{ a, b }", "{{#if a}}x{{/if}}{{b}}"],
    [
      "(a || 'y') + b",
      "{ a, b }: { a: string; b: number }",
      "{{#if a}}{{a}}{{else}}y{{/if}}{{b}}",
    ],
    ["`${a || b}` + b", "{ a, b }", "{{#if a}}{{a}}{{else}}{{b}}{{/if}}{{b}}"],
  ])("joins text: %s, %s", async (sum, props, text) => {
    expect(await emitted(entry(`<b>{${sum}}</b>`, { props }))).toBe(
      `<b>${text}</b>`
    );
  });

  it("joins dotted reads in a template literal", async () => {
    expect(
      await emitted(
        entry("<b>{`${order.subtotal}${order.tax}`}</b>", { props: ORDER })
      )
    ).toBe("<b>{{orderSubtotal}}{{orderTax}}</b>");
  });
});

describe("a conditional joined with something else", () => {
  it.each([
    ["{(x ? 1 : 2) + 3}", ADDS],
    ["{x + 1}", ADDS],
    ["{(x ? 1 : 2) + (y ? 3 : 4)}", ADDS],
    ["{'a' + (x && <i />)}", "a conditional element can't be joined with text"],
    ["{`a${x && <i />}`}", "a conditional element can't be joined with text"],
    [
      "{`a${x ? true : 'b'}`}",
      "a conditional joined with text can't be true or false: write the text",
    ],
  ])("refuses %s", async (body, message) => {
    expect(await issues(entry(`<b>${body}</b>`))).toEqual([message]);
  });
});

describe("a conditional at the template root", () => {
  const root = (expression: string): ModuleSet => ({
    entry: "templates/t.tsx",
    files: {
      "templates/t.tsx": `import { Html } from "@react-email/components";
const Pick = ({ x }: { x: string }) => ${expression};
export default function T({ x }: { x: string }) { return <Pick x={x} />; }
`,
    },
  });

  it.each(["x ? <Html>a</Html> : <Html>b</Html>", "x ? 'a' : 'b'", "x"])(
    "is refused: %s",
    async (expression) => {
      const out = await symbolic(root(expression));
      expect(out.issues.map((i) => i.message)).toEqual([
        "a conditional at the template root",
      ]);
      expect(out.compiledHtml).toBe("");
    }
  );
});

describe("a prop typed number or boolean", () => {
  const typed = (type: string) => ({ props: `{ n }: { n: ${type} }` });
  const AND =
    "`&&` on the number n isn't supported: React shows 0 where a send shows nothing, so write `n ? … : null`";
  const NULLISH =
    "`??` on n isn't supported: it keeps 0 and false, and a send takes the fallback";

  it.each([
    ["number", "n && 'a'", AND],
    ["number", "!n && 'a'", AND],
    ["number | null", "n && 'a'", AND],
    ["0 | 1", "n && 'a'", AND],
    ["number", "n ?? 'a'", NULLISH],
    ["boolean", "n ?? 'a'", NULLISH],
    ["(boolean) | undefined", "n ?? 'a'", NULLISH],
    ["true | null", "n ?? 'a'", NULLISH],
    [
      "number",
      "<i style={{ width: n || '1px' }} />",
      'a conditional number in style loses its unit: write it as text, like "8px"',
    ],
  ])("refuses %s: %s", async (type, expression, message) => {
    expect(await issues(entry(`<b>{${expression}}</b>`, typed(type)))).toEqual([
      message,
    ]);
  });

  it.each([
    ["number", "n ? n : null", "{{#if n}}{{n}}{{/if}}"],
    ["number", "n || 'none'", "{{#if n}}{{n}}{{else}}none{{/if}}"],
    ["boolean", "n && 'a'", "{{#if n}}a{{/if}}"],
    ["string", "n ?? 'a'", "{{#if n}}{{n}}{{else}}a{{/if}}"],
    ["string", "n && 'a'", "{{#if n}}a{{/if}}"],
    ["number", "'n: ' + n", "n: {{n}}"],
  ])("compiles %s: %s", async (type, expression, text) => {
    expect(await emitted(entry(`<b>{${expression}}</b>`, typed(type)))).toBe(
      `<b>${text}</b>`
    );
  });

  it("reads the type from the entry's Props, not from a component's own", async () => {
    const count = (own: string, entryType: string) =>
      entry("<Count n={n} />", {
        props: `{ n }: { n: ${entryType} }`,
        top: `const Count = ({ n }: { n: ${own} }) => <b>{n && 'a'}</b>;`,
      });
    expect(await issues(count("string", "number"))).toEqual([AND]);
    expect(await issues(count("number", "string"))).toEqual([]);
  });
});

describe("the length of a dotted name", () => {
  const read = (member: string) =>
    entry(`<b>{x.${member}}</b>`, { props: "{ x }" });

  it("is capped like a prop's", async () => {
    expect(await emitted(read("a".repeat(62)))).toBe(
      `<b>{{xA${"a".repeat(61)}}}</b>`
    );
    expect(await issues(read("a".repeat(63)))).toEqual([
      "a variable's name is longer than 64 characters",
    ]);
  });

  it("doesn't grow over a loop", async () => {
    const ms = entry("<b>{[x, ...list].reduce((v) => v.member)}</b>", {
      top: `const list = [${"0,".repeat(1000)}0];`,
      props: "{ x }",
    });
    expect(await issues(ms)).toEqual([
      "a variable's name is longer than 64 characters",
    ]);
  });
});

describe("the variables a symbolic compile lists", () => {
  const names = async (ms: ModuleSet) => {
    const out = await symbolic(ms);
    const listed = out.variables.map((v) => v.name);
    if (
      out.issues.length > 0 ||
      out.variableSchema.map((v) => v.name).join() !== listed.join()
    ) {
      throw new Error(JSON.stringify([out.issues, out.variableSchema]));
    }
    return listed;
  };
  const contact = "{ contact }: { contact: { firstName: string } }";

  it("lists a variable read only in a condition", async () => {
    expect(await names(entry("<b>{x ? 'a' : 'b'}</b>"))).toEqual(["x", "y"]);
  });

  it("doesn't list the else of a block", async () => {
    const ms = entry("<b>{'{{#if x}}a{{else}}b{{/if}}'}</b>");
    expect((await compile(ms)).variables.map((v) => v.name)).toEqual([
      "else",
      "x",
      "y",
    ]);
    expect(await names(ms)).toEqual(["x", "y"]);
  });

  it.each([
    ["a member", "<b>{contact.firstName}</b>", ""],
    [
      "a destructured member",
      "<b>{f}</b>",
      "const { firstName: f } = contact;",
    ],
    ["a member read by a component", "<Hi contact={contact} />", ""],
  ])(
    "lists a dotted name without its parent: %s",
    async (_n, body, preamble) => {
      const ms = entry(body, {
        props: contact,
        preamble,
        top: "const Hi = ({ contact: c }: { contact: { firstName: string } }) => <b>{c.firstName}</b>;",
      });
      expect(await names(ms)).toEqual(["contact.firstName"]);
    }
  );

  it.each([
    ["shown", "<b>{contact.firstName}{contact}</b>"],
    ["in text", "<b>{contact.firstName}{`${contact}`}</b>"],
    ["tested", "<b>{contact.firstName}{contact ? 'a' : 'b'}</b>"],
    ["tested, with elements", "<b>{contact.firstName}{contact && <i />}</b>"],
  ])("lists the parent too when it is %s itself", async (_name, body) => {
    expect((await names(entry(body, { props: contact }))).sort()).toEqual([
      "contact",
      "contact.firstName",
    ]);
  });
});

describe("a warm renderer", () => {
  // Parsed files and the marker sets outlive a call, and one environment
  // serves calls in both modes.
  it.each([
    ["conditionals", entry("<Text>{x ? <b>a</b> : (y || 'b')}</Text>")],
    [
      "a corpus template whose modes differ",
      { entry: "templates/welcome-series-tips.tsx", files: loadFiles(CORPUS) },
    ],
  ])(
    "compiles %s the same as a cold one, in any order of modes",
    async (_n, ms) => {
      clearFileCache();
      const coldSymbolic = await compile(ms, { symbolic: true });
      clearFileCache();
      const coldDefault = await compile(ms);
      expect(coldSymbolic.compiledHtml).not.toBe(coldDefault.compiledHtml);

      clearFileCache();
      expect(await compile(ms, { symbolic: true })).toEqual(coldSymbolic);
      expect(await compile(ms)).toEqual(coldDefault);
      expect(await compile(ms, { symbolic: true })).toEqual(coldSymbolic);
      // And at the same time.
      expect(
        await Promise.all([compile(ms), compile(ms, { symbolic: true })])
      ).toEqual([coldDefault, coldSymbolic]);
    }
  );
});

describe("a corpus template rewritten with conditionals on props", () => {
  const files = loadFiles(CORPUS);

  it.each(SPIKE_CASES)(
    "$entry compiles as its original",
    async ({ entry: path, edits }) => {
      const original = files[path] as string;
      let source = original;
      for (const [find, replace] of edits) {
        expect(source.split(find), find).toHaveLength(2);
        source = source.replace(find, () => replace);
      }
      const want = await symbolic({ entry: path, files });
      const got = await symbolic({
        entry: path,
        files: { ...files, [path]: source },
      });
      expect(got.issues).toEqual([]);
      expect(got.compiledHtml).toBe(want.compiledHtml);
      expect(got.compiledText).toBe(want.compiledText);
      // The same variables. Their order follows the first read, which moved.
      const names = (r: typeof got) => r.variables.map((v) => v.name).sort();
      expect(names(got)).toEqual(names(want));
    }
  );
});
