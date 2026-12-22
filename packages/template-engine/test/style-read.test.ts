// Checks `readStyle` against the order `setStyle` writes in: inline entry, then class token.
import { describe, expect, it } from "vitest";
import {
  apply,
  bundleHash,
  type ElementNode,
  type ModuleSet,
  parse,
  readStyle,
  readStyles,
} from "../src/index";
import { MAX_CLASS_LENGTH } from "../src/props";
import { classTokenOf, TAILWIND_STYLE_KEYS } from "../src/tailwind-style";

const ENTRY = "templates/t.tsx";

/** A one-file template holding one <Text> with these attributes, under <Tailwind>. */
const tpl = (attrs: string): ModuleSet => ({
  entry: ENTRY,
  files: {
    [ENTRY]: `import { Html, Tailwind, Text } from "@react-email/components";
export default function T({ x, s }) {
  return <Html><Tailwind><Text ${attrs}>Hi</Text></Tailwind></Html>;
}
`,
  },
});

const textOf = (ms: ModuleSet): ElementNode => {
  const hit = [...parse(ms).nodes.values()].find(
    (n): n is ElementNode => n.kind === "element" && n.tag === "Text"
  );
  if (!hit) {
    throw new Error("no <Text>");
  }
  return hit;
};

const read = (ms: ModuleSet, key: string) => readStyle(textOf(ms).props, key);

/** The template after `setStyle {key, value}` on its <Text>. */
const write = (ms: ModuleSet, key: string, value: string): ModuleSet =>
  apply(ms, [{ op: "setStyle", id: textOf(ms).id, key, value }], {
    bundleHash: bundleHash(ms),
  }).moduleSet;

// key -> [a value to write, a class token that already sets the key]
const KEYS: Record<string, [string, string]> = {
  padding: ["24px", "p-4"],
  paddingTop: ["24px", "pt-2"],
  paddingRight: ["24px", "pr-2"],
  paddingBottom: ["24px", "pb-2"],
  paddingLeft: ["24px", "pl-2"],
  margin: ["24px", "m-0"],
  marginTop: ["24px", "mt-4"],
  marginRight: ["24px", "mr-auto"],
  marginBottom: ["24px", "mb-4"],
  marginLeft: ["24px", "ml-4"],
  fontSize: ["24px", "text-lg"],
  fontWeight: ["600", "font-bold"],
  lineHeight: ["1.5", "leading-relaxed"],
  borderWidth: ["24px", "border-2"],
  borderColor: ["#123456", "border-gray-200"],
  borderRadius: ["24px", "rounded-md"],
  width: ["24px", "w-1/2"],
  maxWidth: ["24px", "max-w-md"],
  textAlign: ["center", "text-left"],
  color: ["#123456", "text-gray-700"],
  backgroundColor: ["#123456", "bg-white"],
};

it("the read-after-write table covers every key setStyle can rewrite", () => {
  expect(Object.keys(KEYS).sort()).toEqual([...TAILWIND_STYLE_KEYS].sort());
});

describe("readStyle reads back what setStyle wrote", () => {
  const cases = Object.entries(KEYS).map(([key, [value, token]]) => ({
    key,
    value,
    token,
  }));

  it.each(cases)("$key: no style and no class", ({ key, value }) => {
    const ms = tpl("");
    expect(read(ms, key)).toEqual({ kind: "unset" });
    expect(read(write(ms, key, value), key)).toEqual({
      kind: "value",
      value,
      from: "inline",
    });
  });

  it.each(cases)("$key: an inline literal", ({ key, value }) => {
    const ms = tpl(`style={{ ${key}: "inherit" }}`);
    expect(read(ms, key)).toEqual({
      kind: "value",
      value: "inherit",
      from: "inline",
    });
    expect(read(write(ms, key, value), key)).toEqual({
      kind: "value",
      value,
      from: "inline",
    });
  });

  it.each(cases)("$key: a Tailwind token ($token)", ({ key, value }) => {
    const ms = tpl(`className="${KEYS[key]?.[1]}"`);
    expect(read(ms, key).kind).not.toBe("unset");
    expect(read(write(ms, key, value), key)).toEqual({
      kind: "value",
      value,
      from: "class",
    });
  });
});

describe("readStyle", () => {
  it.each([
    ["padding", "p-4", { kind: "token", token: "p-4" }],
    ["color", "text-red-500", { kind: "token", token: "text-red-500" }],
    ["fontWeight", "font-bold", { kind: "token", token: "font-bold" }],
    ["width", "w-1/2", { kind: "token", token: "w-1/2" }],
    ["borderWidth", "border", { kind: "token", token: "border" }],
    ["textAlign", "text-start", { kind: "value", value: "start" }],
    [
      "width",
      "w-[calc(100%_-_4px)]",
      { kind: "value", value: "calc(100% - 4px)" },
    ],
    ["maxWidth", "max-w-[600px]", { kind: "value", value: "600px" }],
  ])("%s of the class %o", (key, cls, expected) => {
    expect(read(tpl(`className="${cls}"`), key)).toEqual(
      expected.kind === "value" ? { ...expected, from: "class" } : expected
    );
  });

  it("reads the inline entry, not the class, when both set the key, as setStyle writes it", () => {
    const ms = tpl('className="p-[4px]" style={{ padding: 8 }}');
    expect(read(ms, "padding")).toEqual({
      kind: "value",
      value: "8",
      from: "inline",
    });
    const out = write(ms, "padding", "24px").files[ENTRY];
    expect(out).toContain('style={{ padding: "24px" }}');
    expect(out).toContain('className="p-[4px]"');
  });

  it("reads the last of two tokens for a key, both of which setStyle rewrites", () => {
    const ms = tpl('className="p-2 text-sm p-4"');
    expect(read(ms, "padding")).toEqual({ kind: "token", token: "p-4" });
    const out = write(ms, "padding", "12px");
    expect(out.files[ENTRY]).toContain('className="p-[12px] text-sm p-[12px]"');
    expect(read(out, "padding")).toMatchObject({ value: "12px" });
  });

  const notShowable = {
    kind: "code",
    reason: "style.padding isn't text or a number; edit it as code",
  };

  it.each([
    ["{}", notShowable],
    ["[{}]", notShowable],
    ["true", notShowable],
    ["{ toString: 1, valueOf: 1 }", notShowable],
    ["null", { kind: "unset" }],
    ["undefined", { kind: "unset" }],
  ])(
    "reads an entry of %s the same from parse's props and from their JSON",
    (literal, expected) => {
      const ms = tpl(`className="p-4" style={{ padding: ${literal} }}`);
      const { props } = textOf(ms);
      expect(readStyle(props, "padding")).toEqual(expected);
      expect(readStyle(JSON.parse(JSON.stringify(props)), "padding")).toEqual(
        expected
      );
    }
  );

  it("reads the first of two entries for a key, the one setStyle rewrites", () => {
    const ms = tpl('style={{ color: "#111111", color: "#222222" }}');
    expect(read(ms, "color")).toMatchObject({ value: "#111111" });
    expect(write(ms, "color", "#333333").files[ENTRY]).toContain(
      'color: "#333333", color: "#222222"'
    );
  });

  it.each([
    [
      "an entry that is not a literal",
      "style={{ padding: x }}",
      "style.padding is ref, not a literal; edit it as code",
    ],
    [
      "a style that is not an object literal",
      'style={s} className="p-4"',
      "style is not an object literal; edit it as code",
    ],
  ])("is code for %s, which setStyle refuses", (_name, attrs, reason) => {
    const ms = tpl(attrs);
    expect(read(ms, "padding")).toEqual({ kind: "code", reason });
    expect(() => write(ms, "padding", "8px")).toThrow(/; edit it as code/);
  });

  it("is unset for a className that is not a literal", () => {
    expect(read(tpl("className={x}"), "padding")).toEqual({ kind: "unset" });
  });

  it("is unset past the class cap, where setStyle writes inline", () => {
    const cls = `p-[8px] ${"x".repeat(MAX_CLASS_LENGTH)}`;
    const ms = tpl(`className="${cls}"`);
    expect(read(ms, "padding")).toEqual({ kind: "unset" });
    const out = write(ms, "padding", "12px");
    expect(out.files[ENTRY]).toContain('style={{ padding: "12px" }}');
    expect(out.files[ENTRY]).toContain(`className="${cls}"`);
  });

  it("readStyles answers for every key setStyle can rewrite", () => {
    const reads = readStyles(
      textOf(tpl('className="p-4" style={{ color: "#111111" }}')).props
    );
    expect(Object.keys(reads).sort()).toEqual([...TAILWIND_STYLE_KEYS].sort());
    expect(reads.padding).toEqual({ kind: "token", token: "p-4" });
    expect(reads.color).toMatchObject({ kind: "value", value: "#111111" });
    expect(reads.margin).toEqual({ kind: "unset" });
  });
});

describe("classTokenOf", () => {
  it.each([
    ["padding", "pt-2 p-4", "p-4"],
    ["padding", "p-2 text-sm p-4", "p-4"],
    ["color", "text-lg text-[#fff]", "text-[#fff]"],
  ])("%s of %o is %s, the last of that key's tokens", (key, cls, token) => {
    expect(classTokenOf(key, cls)).toBe(token);
  });

  it.each([
    ["paddingTop", "p-4"],
    ["fontSize", "text-[#fff]"],
    ["padding", "md:p-4"],
    ["marginTop", "-mt-4"],
    ["letterSpacing", "tracking-wide"],
    ["toString", "p-4"],
  ])("%s of %o is null", (key, cls) => {
    expect(classTokenOf(key, cls)).toBeNull();
  });

  it("reads a class list at the cap and not one past it, which setStyle doesn't rewrite", () => {
    const at = "p-4".padStart(MAX_CLASS_LENGTH, " ");
    expect(classTokenOf("padding", at)).toBe("p-4");
    expect(classTokenOf("padding", ` ${at}`)).toBeNull();
  });
});
