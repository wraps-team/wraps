/**
 * Shared Handlebars Helper Tests
 *
 * The renderForPreview behaviour is covered in compile-template.test.ts
 * (it's re-exported from there). This file pins the keyword set so any
 * future change has to go through code review — those keywords are used
 * as a defensive filter in extractTemplateVariables to keep stale
 * `template.variables` jsonb rows from leaking `{{else}}` etc. into the
 * broadcast variable mapper UI.
 */

import Handlebars from "handlebars";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  extractHandlebarsVariables,
  HANDLEBARS_KEYWORDS,
  nestKeys,
  renderForPreview,
} from "../handlebars";

// CPU time (user + system, ms) of one call, the least of a few. These tests
// check that the work grows linearly with the input, not how fast a machine is:
// wall time also counts the time the process waited for a core, and a single
// sample of a ~10 ms call moves by a GC pause or a scheduler stall, which made
// the 8x ratio flake under load (95.6 against 91.3 in a full run). The minimum
// of several CPU samples is what the code costs, whatever else is running.
function cpuMs(run: () => void, samples = 5): number {
  let best = Number.POSITIVE_INFINITY;
  for (let i = 0; i < samples; i++) {
    const before = process.cpuUsage();
    run();
    const d = process.cpuUsage(before);
    best = Math.min(best, (d.user + d.system) / 1000);
    if (best > 2000) {
      break; // already over the absolute bound; do not repeat a runaway
    }
  }
  return best;
}

describe("HANDLEBARS_KEYWORDS", () => {
  it("contains the Handlebars block-helper keyword `else`", () => {
    // The literal regression: `{{else}}` was surfacing in the variable
    // mapper as a user variable to map. Stale rows with name === "else"
    // must be filtered.
    expect(HANDLEBARS_KEYWORDS.has("else")).toBe(true);
  });

  it("contains `this` (the other bare-word that slips through)", () => {
    // `{{this}}` matches the regex but is a Handlebars context reference,
    // not a user variable.
    expect(HANDLEBARS_KEYWORDS.has("this")).toBe(true);
  });

  it("does NOT include block helpers like `if`, `unless`, `each`, `with`", () => {
    // These can never appear bare in the regex output because the regex
    // already skips `{{#X}}` (because of `#`) and `{{/X}}` (because of `/`).
    // Including them in the filter set would be misleading and over-broad.
    for (const blockHelper of [
      "if",
      "unless",
      "each",
      "with",
      "lookup",
      "log",
    ]) {
      expect(HANDLEBARS_KEYWORDS.has(blockHelper)).toBe(false);
    }
  });

  it("does not accidentally filter common user variable names", () => {
    for (const userVar of ["firstName", "email", "name", "company"]) {
      expect(HANDLEBARS_KEYWORDS.has(userVar)).toBe(false);
    }
  });

  it("filters a stored variables array as expected", () => {
    // Mirrors the defensive filter in extractTemplateVariables
    const stored = [
      { name: "firstName" },
      { name: "else" },
      { name: "unsubscribeUrl" },
      { name: "this" },
    ];
    const filtered = stored.filter((v) => !HANDLEBARS_KEYWORDS.has(v.name));
    expect(filtered.map((v) => v.name)).toEqual([
      "firstName",
      "unsubscribeUrl",
    ]);
  });
});

describe("extractHandlebarsVariables", () => {
  it("stays linear on 100k unclosed `{{a|` (bounded fallback)", () => {
    const time = (n: number) => {
      const input = "{{a|".repeat(n);
      return cpuMs(() => {
        expect(extractHandlebarsVariables(input)).toEqual([]);
      });
    };
    time(1000); // warm up the regex
    const small = time(25_000);
    const large = time(100_000);
    // Unbounded, 20k took ~5 s and 100k minutes. The ratio catches a
    // quadratic step on any machine; the absolute bound is generous for CI.
    expect(large).toBeLessThan(2000);
    expect(large).toBeLessThan(Math.max(small, 5) * 8);
  });

  it("stays linear on one `{{a|` before a long run of whitespace", () => {
    const time = (n: number) => {
      const input = `{{a|${" ".repeat(n)}`;
      return cpuMs(() => {
        expect(extractHandlebarsVariables(input)).toEqual([]);
      });
    };
    time(1000);
    const small = time(25_000);
    const large = time(100_000);
    // With `\s*` on both sides of the pipe, 4,000 spaces took 2.5 s.
    expect(large).toBeLessThan(2000);
    expect(large).toBeLessThan(Math.max(small, 5) * 8);
  });

  it("keeps whitespace tolerance around the name and pipe", () => {
    expect(
      extractHandlebarsVariables(
        "{{ first }} {{second|there}} {{third | friend }} {{a.b|x y}}"
      )
    ).toEqual([
      { name: "first" },
      { name: "second", fallback: "there" },
      { name: "third", fallback: "friend" },
      { name: "a.b", fallback: "x y" },
    ]);
  });

  it("has no whitespace bound of its own: what publish substitutes, it sees (review 3 #11)", () => {
    // Both missed under the 16-space bound; transformVariablesForSes
    // rewrites both.
    expect(extractHandlebarsVariables(`{{${" ".repeat(17)}name}}`)).toEqual([
      { name: "name" },
    ]);
    const fallback = "x".repeat(256);
    expect(extractHandlebarsVariables(`{{name | ${fallback}}}`)).toEqual([
      { name: "name", fallback },
    ]);
    expect(extractHandlebarsVariables(`{{name | ${"x".repeat(257)}}}`)).toEqual(
      []
    );
  });

  it.each([
    ["{{a | x and spaces before }", (n: number) => `{{a | x${" ".repeat(n)}}`],
    [
      "{{a|{{a|… then spaces and }}",
      (n: number) => `${"{{a|".repeat(n / 8)}${" ".repeat(n / 2)}}}`,
    ],
    [
      "repeated {{a| and 300 spaces",
      (n: number) => `{{a|${" ".repeat(300)}`.repeat(Math.ceil(n / 304)),
    ],
    ["{{ and spaces before a name", (n: number) => `{{${" ".repeat(n)}a`],
  ] as const)("stays linear on %s", (_name, make) => {
    const time = (n: number) => {
      const input = make(n);
      return cpuMs(() => {
        extractHandlebarsVariables(input);
      });
    };
    time(1000);
    const small = time(100_000);
    const large = time(400_000);
    expect(large).toBeLessThan(2000);
    expect(large).toBeLessThan(Math.max(small, 5) * 8);
  });

  it("still reads a fallback up to 256 characters", () => {
    const fallback = "x".repeat(256);
    expect(extractHandlebarsVariables(`{{name|${fallback}}}`)).toEqual([
      { name: "name", fallback },
    ]);
  });

  it("never extracts block helper tags as variables", () => {
    // The literal regression: the broadcast pre-flight check parsed the
    // subject line with a loose regex and reported "#if firstName" and
    // "/if" as missing contact attributes.
    const subject =
      "The setup just got easier{{#if firstName}}, {{firstName}}{{/if}}.";
    const vars = extractHandlebarsVariables(subject);
    expect(vars).toEqual([{ name: "firstName" }]);
  });

  it("skips {{else}}, {{this}}, and block open/close tags", () => {
    const vars = extractHandlebarsVariables(
      "{{#if plan}}{{plan}}{{else}}free{{/if}} {{#each items}}{{this}}{{/each}}"
    );
    expect(vars).toEqual([{ name: "plan" }]);
  });

  it("extracts plain variables, fallbacks, and dotted paths", () => {
    const vars = extractHandlebarsVariables(
      "Hi {{firstName|there}}, from {{contact.company}}"
    );
    expect(vars).toEqual([
      { name: "firstName", fallback: "there" },
      { name: "contact.company" },
    ]);
  });

  it("dedupes repeated variables", () => {
    const vars = extractHandlebarsVariables("{{name}} and {{name}} again");
    expect(vars).toEqual([{ name: "name" }]);
  });

  it("tolerates whitespace, matching transformVariablesForSes", () => {
    // {{ firstName }} publishes and renders fine (the SES transform accepts
    // it), so the extraction layer must see it too — otherwise it silently
    // skips the coverage check and variable mapper.
    const vars = extractHandlebarsVariables(
      "Hi {{ firstName }}, from {{ company | Acme }}"
    );
    expect(vars).toEqual([
      { name: "firstName" },
      { name: "company", fallback: "Acme" },
    ]);
  });

  it("still skips block tags when they contain whitespace", () => {
    const vars = extractHandlebarsVariables(
      "{{ #if firstName }}{{ firstName }}{{ /if }}"
    );
    expect(vars).toEqual([{ name: "firstName" }]);
  });
});

describe("nestKeys", () => {
  it("returns a flat object unchanged when no dotted keys are present", () => {
    const out = nestKeys({ firstName: "Jane", email: "j@example.com" });
    expect(out).toEqual({ firstName: "Jane", email: "j@example.com" });
  });

  it("converts dotted keys into a nested object", () => {
    const out = nestKeys({ "contact.firstName": "Jane" });
    expect(out.contact).toEqual({ firstName: "Jane" });
  });

  it("preserves the original dotted key alongside the nested form", () => {
    // Templates may use either style; both should resolve.
    const out = nestKeys({ "contact.firstName": "Jane" });
    expect(out["contact.firstName"]).toBe("Jane");
    expect((out.contact as Record<string, unknown>).firstName).toBe("Jane");
  });

  it("merges multiple keys under the same nested object", () => {
    const out = nestKeys({
      "contact.firstName": "Jane",
      "contact.lastName": "Doe",
      "contact.email": "j@example.com",
    });
    expect(out.contact).toEqual({
      firstName: "Jane",
      lastName: "Doe",
      email: "j@example.com",
    });
  });

  it("handles deeply nested paths", () => {
    const out = nestKeys({ "a.b.c": "deep" });
    expect(
      ((out.a as Record<string, unknown>).b as Record<string, unknown>).c
    ).toBe("deep");
  });

  it("does not crash when a flat key collides with a nested namespace", () => {
    // If a caller passes both `contact` and `contact.firstName`, we keep
    // the dotted-derived nested object and the flat alias coexists.
    const out = nestKeys({
      contact: "raw",
      "contact.firstName": "Jane",
    });
    expect(out["contact.firstName"]).toBe("Jane");
    // The nested form wins for the bare `contact` key — that's acceptable
    // because templates referencing `{{contact}}` directly (not `{{contact.X}}`)
    // are unusual and our caller doesn't generate that shape.
    expect((out.contact as Record<string, unknown>).firstName).toBe("Jane");
  });

  it("returns an empty object for an empty input", () => {
    expect(nestKeys({})).toEqual({});
  });
});

describe("renderForPreview memoization", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("only compiles a given html string once across multiple calls", () => {
    const compileSpy = vi.spyOn(Handlebars, "compile");
    const html = `unique-template-${Date.now()}-${Math.random()} {{name}}`;

    renderForPreview(html, { name: "Alice" });
    renderForPreview(html, { name: "Bob" });
    renderForPreview(html, { name: "Carol" });

    expect(compileSpy).toHaveBeenCalledTimes(1);
  });

  it("recompiles for distinct html strings", () => {
    const compileSpy = vi.spyOn(Handlebars, "compile");
    const tag = `${Date.now()}-${Math.random()}`;

    renderForPreview(`a-${tag} {{x}}`, { x: "1" });
    renderForPreview(`b-${tag} {{x}}`, { x: "2" });

    expect(compileSpy).toHaveBeenCalledTimes(2);
  });

  it("returns the substituted output from the cached template", () => {
    // Cached lookups must not return stale rendered output — the cache
    // should hold the compiled function, not the rendered string.
    const html = `cache-${Date.now()}-${Math.random()} Hello {{name}}`;
    expect(renderForPreview(html, { name: "Alice" })).toContain("Hello Alice");
    expect(renderForPreview(html, { name: "Bob" })).toContain("Hello Bob");
  });
});

/**
 * The scan must find exactly the tags transformVariablesForSes rewrites. This
 * is a frozen copy of that function's regex as of 087's ca6e0e7a (before
 * both became hand-scans), with this function's dedupe and keyword filter.
 * Never edit it; it is the reference.
 */
function frozenExtract(
  source: string
): Array<{ name: string; fallback?: string }> {
  const vars: Array<{ name: string; fallback?: string }> = [];
  const seen = new Set<string>();
  for (const m of source.matchAll(
    /\{\{\s*([a-zA-Z0-9_.]+)(?:\s*\|\s*([^}]{0,256}))?\s*\}\}/g
  )) {
    const name = m[1] as string;
    if (!(seen.has(name) || HANDLEBARS_KEYWORDS.has(name))) {
      seen.add(name);
      const fallback = m[2]?.trim();
      vars.push(fallback ? { name, fallback } : { name });
    }
  }
  return vars;
}

describe("extractHandlebarsVariables matches the frozen transformVariablesForSes regex", () => {
  // 087's cases (packages/template-render/src/__tests__/mustache-case-bounds.test.ts).
  const CASES = [
    "{{a}}",
    "{{ a }}",
    "{{\ta\n}}",
    "{{a.b.c}}",
    "{{a|}}",
    "{{a| }}",
    "{{a|there}}",
    "{{ a | there friend }}",
    "{{a |   x\u3000 }}",
    `{{a|${"x".repeat(256)}}}`,
    `{{a|${"x".repeat(257)}}}`,
    `{{a|  ${"x".repeat(256)}  }}`,
    `{{a|${" ".repeat(1000)}}}`,
    `{{a|${" ".repeat(500)}x${" ".repeat(500)}}}`,
    "{{a|b}c}}",
    "{{a|b}}}",
    "{{{a}}}",
    "{{{a|b}}}",
    "{{{{a}}}}",
    "{{a|{{b}}}}",
    "{{a|{{b|c}}",
    "{{a|x{{b|y}}",
    "{{a b}}",
    "{{a||b}}",
    "{{|a}}",
    "{{}}",
    "{{ }}",
    "{{a",
    "{{a|",
    "x{{a}}y{{b|c}}z{{ d }}",
    "{{#if a}}{{a}}{{else}}x{{/if}}",
    "{{#if a b}}",
    "{{#if  a  }}",
    "{{#each items}}{{/each}}",
    "{{#if}}",
    "{{#if }}",
    "{{#if  }}",
    "{{# if a}}",
    "{{#if\ta\n}}",
    `{{#if ${"a ".repeat(130)}}}`,
    `{{#if ${"a".repeat(256)}}}`,
    `{{#if ${"a".repeat(257)}}}`,
    `{{#if  ${"a".repeat(256)}  }}`,
    "{{#if a}b}}",
    "{{/if}}",
    "{{/if a}}",
    "{{#IF FIRSTNAME}}",
    "{{#if a.b c_d}}",
    "{{#if a-b}}",
  ];
  it.each(CASES)("%j", (input) => {
    expect(extractHandlebarsVariables(input)).toEqual(frozenExtract(input));
  });

  it("on 20,000 random strings over the characters that matter", () => {
    // 087's seeded LCG and parts, so a failure reproduces.
    let seed = 87;
    const next = () => {
      seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
      return seed / 2_147_483_648;
    };
    const PARTS = [
      "{{",
      "}}",
      "{",
      "}",
      "|",
      " ",
      "  ",
      "\t",
      "\n",
      "\u3000",
      "a",
      "B",
      "x.y",
      ".",
      "_",
      "1",
      "#if ",
      "/if",
      "#",
      "/",
      "else",
      "-",
    ];
    for (let k = 0; k < 20_000; k++) {
      let s = "";
      const len = 1 + Math.floor(next() * 24);
      for (let i = 0; i < len; i++) {
        s += PARTS[Math.floor(next() * PARTS.length)];
      }
      if (next() < 0.05) {
        s = s.replace(" ", " ".repeat(Math.floor(next() * 400)));
      }
      expect(extractHandlebarsVariables(s), JSON.stringify(s)).toEqual(
        frozenExtract(s)
      );
    }
  });
});
