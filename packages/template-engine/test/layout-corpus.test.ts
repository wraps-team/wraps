// Plan 091c over the 46-template corpus: each layout op runs on a suitable
// node of every template, the result must render with no issues, and the
// inverse must restore every file byte for byte.
import { describe, expect, it } from "vitest";
import {
  apply,
  bundleHash,
  type ElementNode,
  type ModuleSet,
  parse,
  render,
} from "../src/index";
import { TAILWIND_STYLE_KEYS, tailwindRewrite } from "../src/tailwind-style";
import { CORPUS, corpusTemplates, loadFiles, writeReport } from "./helpers";

const files = loadFiles(CORPUS);
const templates = corpusTemplates();
const OP_PREFIX = /^op \d+ \(\w+\): /;
const tallies: Record<string, { applied: number; refused: number }> = {};
const refusalMessages: string[] = [];

const isEl = (n: { kind: string }): n is ElementNode =>
  n.kind === "element" || n.kind === "libraryComponent";

/** Apply one op to `ms`; an OpError is a refusal. Otherwise it must render clean and invert exactly. */
async function check(
  label: string,
  ms: ModuleSet,
  op: Record<string, unknown>
) {
  tallies[label] ??= { applied: 0, refused: 0 };
  const t = tallies[label] as { applied: number; refused: number };
  let result: ReturnType<typeof apply>;
  try {
    result = apply(ms, [op], { bundleHash: bundleHash(ms) });
  } catch (err) {
    if (err instanceof Error && err.name === "OpError") {
      t.refused += 1;
      const message = err.message.replace(OP_PREFIX, "");
      if (label.startsWith("setColumns")) {
        refusalMessages.push(message);
      }
      return message;
    }
    throw err;
  }
  const rendered = await render(result.moduleSet);
  if (rendered.issues.length > 0) {
    throw new Error(
      `${label} on ${ms.entry} renders with issues: ${JSON.stringify(rendered.issues)}`
    );
  }
  const back = apply(result.moduleSet, result.inverse, {
    bundleHash: bundleHash(result.moduleSet),
    allowInternal: true,
  });
  if (JSON.stringify(back.moduleSet.files) !== JSON.stringify(ms.files)) {
    throw new Error(
      `inverse of ${label} on ${ms.entry} did not restore the input`
    );
  }
  t.applied += 1;
  return null;
}

const classOf = (n: ElementNode) => {
  const p = n.props.find((x) => x.name === "className");
  return p?.kind === "literal" && typeof p.value === "string" ? p.value : null;
};

describe("layout ops over the corpus", () => {
  it.each(templates)(
    "%s",
    async (entry) => {
      const ms: ModuleSet = { entry, files };
      const els = [...parse(ms).nodes.values()].filter(
        (n): n is ElementNode =>
          isEl(n) && n.kind === "element" && n.origin !== "fragment"
      );
      // setStyle: per key, a node whose className already holds that token, else the first element.
      const probe: Record<string, string | number> = {
        padding: "9px",
        paddingTop: "9px",
        paddingRight: "9px",
        paddingBottom: "9px",
        paddingLeft: "9px",
        margin: "3px",
        marginTop: "3px",
        marginRight: "3px",
        marginBottom: "3px",
        marginLeft: "3px",
        fontSize: "17px",
        fontWeight: 600,
        lineHeight: "23px",
        borderWidth: "2px",
        borderColor: "#123456",
        borderRadius: "5px",
        width: "321px",
        maxWidth: "599px",
        textAlign: "center",
        color: "#234567",
        backgroundColor: "#345678",
      };
      for (const key of TAILWIND_STYLE_KEYS) {
        const re = tailwindRewrite(
          key,
          probe[key] as string | number
        )?.existing;
        const withToken = els.find((n) => {
          const c = classOf(n);
          return c !== null && re !== undefined && c.search(re) !== -1;
        });
        const target = withToken ?? els[0];
        if (target) {
          await check(
            `setStyle ${key}${withToken ? " (token)" : " (inline)"}`,
            ms,
            {
              op: "setStyle",
              id: target.id,
              key,
              value: probe[key],
            }
          );
        }
      }
      // Palette inserts into the first Container, else the first element that takes children.
      const slot =
        els.find((n) => n.tag === "Container") ??
        els.find((n) => n.tag === "Body") ??
        els.find((n) => !n.selfClosing && n.children.length > 0);
      if (slot) {
        for (const node of [
          { palette: "Section" },
          { palette: "Columns", count: 2 },
          { palette: "Columns", count: 3 },
          { palette: "Columns", count: 4 },
        ]) {
          await check(
            `insert ${node.palette}${"count" in node ? ` ${node.count}` : ""}`,
            ms,
            { op: "insert", parentId: slot.id, index: 0, node }
          );
        }
      }
      // setColumns on every Row.
      for (const row of els.filter((n) => n.tag === "Row")) {
        for (const widths of [
          [100],
          [50, 50],
          [34, 33, 33],
          [25, 25, 25, 25],
        ]) {
          await check(`setColumns ${widths.length}`, ms, {
            op: "setColumns",
            id: row.id,
            widths,
          });
        }
      }
    },
    60_000
  );

  it("reports what ran", () => {
    writeReport("layout-ops", tallies);
    // Nothing but setColumns may be refused on a corpus node, and its only
    // refusal is the one for a Column that has content.
    for (const [label, t] of Object.entries(tallies)) {
      if (label.startsWith("setStyle") || label.startsWith("insert")) {
        expect(t.refused, label).toBe(0);
        expect(t.applied, label).toBeGreaterThan(0);
      }
    }
    expect(refusalMessages.length).toBeGreaterThan(0);
    for (const m of refusalMessages) {
      expect(m).toMatch(/has content/);
    }
    for (const k of ["fontSize", "textAlign", "color", "backgroundColor"]) {
      expect(tallies[`setStyle ${k} (token)`]?.applied, k).toBeGreaterThan(0);
    }
    expect(Object.keys(tallies)).toContain("insert Columns 3");
    expect(tallies["insert Columns 3"]?.applied).toBeGreaterThan(0);
    expect(tallies["setColumns 2"]?.applied).toBeGreaterThan(0);
  });
});
