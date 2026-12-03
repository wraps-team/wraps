import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { bundleHash, type ModuleSet, sourceHash } from "../src/index";

const nodeSha = (s: string) =>
  createHash("sha256").update(s, "utf8").digest("hex");

describe("sourceHash", () => {
  it.each([
    "",
    "abc",
    "a".repeat(55),
    "a".repeat(56),
    "a".repeat(64),
    "a".repeat(1000),
    "héllo — ünïcode 🎉 {{firstName}}",
  ])("matches node:crypto sha256 for %#", (text) => {
    expect(sourceHash(text)).toBe(nodeSha(text));
  });

  it("matches the Postgres backfill expression's known vector", () => {
    // encode(sha256(convert_to('abc','UTF8')),'hex')
    expect(sourceHash("abc")).toBe(
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
    );
  });
});

describe("bundleHash", () => {
  const ms: ModuleSet = {
    entry: "templates/t.tsx",
    files: {
      "templates/t.tsx": `import { Footer } from "./_components/footer";\nimport { A } from "./a";\nexport default function T() { return <Footer><A /></Footer>; }\n`,
      "templates/_components/footer.tsx":
        "export function Footer({ children }: { children: unknown }) { return children; }\n",
      "templates/a.tsx": `import { Footer } from "./_components/footer";\nexport function A() { return <Footer />; }\n`,
      "templates/unrelated.tsx": "export const x = 1;\n",
    },
  };

  it("is sha256 over the entry hash and the sorted path:hash lines of its closure (pinned format)", () => {
    const f = ms.files;
    const expected = nodeSha(
      [
        nodeSha(f["templates/t.tsx"] as string),
        `templates/_components/footer.tsx:${nodeSha(f["templates/_components/footer.tsx"] as string)}`,
        `templates/a.tsx:${nodeSha(f["templates/a.tsx"] as string)}`,
      ].join("\n")
    );
    expect(bundleHash(ms)).toBe(expected);
  });

  it("is a fixed test vector", () => {
    expect(bundleHash(ms)).toBe(
      "a37bfe9f2e44c06dc7c859e9511a39868a317ba6d1a318c1069159cec4727d28"
    );
  });

  it("ignores files outside the import closure", () => {
    const changed = {
      ...ms,
      files: {
        ...ms.files,
        "templates/unrelated.tsx": "export const x = 2;\n",
      },
    };
    expect(bundleHash(changed)).toBe(bundleHash(ms));
  });

  it("changes when a library file in the closure changes", () => {
    const changed = {
      ...ms,
      files: {
        ...ms.files,
        "templates/_components/footer.tsx": `${ms.files["templates/_components/footer.tsx"]}\n`,
      },
    };
    expect(bundleHash(changed)).not.toBe(bundleHash(ms));
  });

  it("with no imports is sha256 of the entry hash alone", () => {
    const solo: ModuleSet = {
      entry: "templates/s.tsx",
      files: { "templates/s.tsx": "export default 1;\n" },
    };
    expect(bundleHash(solo)).toBe(nodeSha(nodeSha("export default 1;\n")));
  });
});
