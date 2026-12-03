/**
 * Bounds on the mustache regexes (087; found by 088). API publish runs
 * `transformVariablesForSes` and `extractCanonicalVars` in process on HTML
 * the caller sends. Both regexes were quadratic in whitespace: an unbounded
 * `\s*` overlapping `[^}]{0,256}` (and `\s+` overlapping the argument
 * list). They are hand-scans now, which must give byte-identical output to
 * the frozen regexes (and the corpus test in packages/template-engine checks
 * all 46 templates).
 */
import { describe, expect, it } from "vitest";
import {
  extractCanonicalVars,
  transformVariablesForSes,
} from "../mustache-case";
import {
  frozenExtractCanonicalVars,
  frozenTransformVariablesForSes,
} from "./frozen-mustache-case";

const BOUND_MS = 20_000;

/**
 * Times `run` at size n/4 and n, interleaved (quarter, full, quarter, full,
 * quarter), keeping the fastest of each: load only adds time. Requires the
 * full run under BOUND_MS and under 8x the quarter plus 100 ms. Linear work
 * grows about 4x; the old regexes grew about 16x.
 */
function scales(
  make: (n: number) => string,
  n: number,
  run: (s: string) => unknown
) {
  const small = make(n / 4);
  const big = make(n);
  let quarter = Number.POSITIVE_INFINITY;
  let full = Number.POSITIVE_INFINITY;
  for (let k = 0; k < 5; k++) {
    const isFull = k % 2 === 1;
    const t = performance.now();
    run(isFull ? big : small);
    const ms = performance.now() - t;
    if (isFull) {
      full = Math.min(full, ms);
    } else {
      quarter = Math.min(quarter, ms);
    }
  }
  return { quarter, full };
}

describe("mustache scans are linear", () => {
  it.each([
    [
      "transformVariablesForSes on {{a| and spaces",
      4000,
      (n: number) => `{{a|${" ".repeat(n)}`,
    ],
    [
      "transformVariablesForSes on {{a| and spaces",
      20_000,
      (n: number) => `{{a|${" ".repeat(n)}`,
    ],
    [
      "transformVariablesForSes on {{a and spaces before }",
      20_000,
      (n: number) => `{{a | x${" ".repeat(n)}}`,
    ],
    [
      "transformVariablesForSes on {{a|{{a|… then spaces and }}",
      20_000,
      (n: number) => `${"{{a|".repeat(n / 8)}${" ".repeat(n / 2)}}}`,
    ],
    [
      "transformVariablesForSes on repeated {{a| and 300 spaces",
      400_000,
      (n: number) => `{{a|${" ".repeat(300)}`.repeat(Math.ceil(n / 304)),
    ],
    [
      "extractCanonicalVars on {{#if and spaces",
      4000,
      (n: number) => `{{#if ${" ".repeat(n)}`,
    ],
    [
      "extractCanonicalVars on {{#if and spaces",
      20_000,
      (n: number) => `{{#if ${" ".repeat(n)}`,
    ],
    [
      "extractCanonicalVars on {{#if a and spaces",
      20_000,
      (n: number) => `{{#if a${" ".repeat(n)}}`,
    ],
    [
      "extractCanonicalVars on repeated {{#if and 300 spaces",
      400_000,
      (n: number) => `{{#if ${" ".repeat(300)}`.repeat(Math.ceil(n / 306)),
    ],
  ] as const)(
    "%s, n = %i",
    (_name, n, make) => {
      const run = _name.startsWith("extract")
        ? (s: string) => extractCanonicalVars(s)
        : (s: string) => transformVariablesForSes(s);
      const { quarter, full } = scales(make, n, run);
      expect(full).toBeLessThan(BOUND_MS);
      expect(full).toBeLessThan(8 * quarter + 100);
    },
    30_000
  );
});

describe("the scans match the frozen regexes", () => {
  // Hand-written edge cases: whitespace of every kind around each part,
  // fallbacks at and past 256, braces in odd places, nesting.
  const CASES = [
    "{{a}}",
    "{{ a }}",
    "{{\ta\n}}",
    "{{a.b.c}}",
    "{{a|}}",
    "{{a| }}",
    "{{a|there}}",
    "{{ a | there friend }}",
    "{{a |   x　 }}",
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
    expect(transformVariablesForSes(input)).toBe(
      frozenTransformVariablesForSes(input)
    );
    expect([...extractCanonicalVars(input)]).toEqual([
      ...frozenExtractCanonicalVars(input),
    ]);
  });

  it("on 20,000 random strings over the characters that matter", () => {
    // A seeded LCG, so a failure reproduces.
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
      " ",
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
      expect(transformVariablesForSes(s), JSON.stringify(s)).toBe(
        frozenTransformVariablesForSes(s)
      );
      expect([...extractCanonicalVars(s)], JSON.stringify(s)).toEqual([
        ...frozenExtractCanonicalVars(s),
      ]);
    }
  });
});
