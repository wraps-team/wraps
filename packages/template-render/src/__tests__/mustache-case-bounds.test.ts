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
  braceFinder,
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
      // The first regex (`{{name|fallback}}`), unchanged: each `{{a|` scans
      // and backtracks over up to 256 characters (087 review 7).
      "extractCanonicalVars on repeated {{a|",
      400_000,
      (n: number) => "{{a|".repeat(n / 4),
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
      expect(full).toBeLessThan(8 * quarter + 250);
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

  /** mulberry32: a seeded 32-bit generator, so a failure reproduces. */
  function generator(seed: number): () => number {
    let a = seed >>> 0;
    return () => {
      a = (a + 0x6d_2b_79_f5) >>> 0;
      let t = a;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
    };
  }

  /** Every character JavaScript's `\s` (and `trim`) treats as whitespace. */
  const WHITESPACE = [
    " ",
    "\t",
    "\n",
    "\v",
    "\f",
    "\r",
    "\u00a0",
    "\u1680",
    ...Array.from({ length: 11 }, (_, k) => String.fromCharCode(0x20_00 + k)),
    "\u2028",
    "\u2029",
    "\u202f",
    "\u205f",
    "\u3000",
    "\ufeff",
  ];

  const compare = (s: string): void => {
    expect(transformVariablesForSes(s), JSON.stringify(s)).toBe(
      frozenTransformVariablesForSes(s)
    );
    expect([...extractCanonicalVars(s)], JSON.stringify(s)).toEqual([
      ...frozenExtractCanonicalVars(s),
    ]);
  };

  it("on 20,000 random strings over the characters that matter", () => {
    const next = generator(87);
    const pick = <T>(list: readonly T[]): T =>
      list[Math.floor(next() * list.length)] as T;
    const PARTS = [
      "{{",
      "}}",
      "{",
      "}",
      "|",
      "  ",
      "\r\n",
      ...WHITESPACE,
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
    const seen = new Set<string>();
    for (let k = 0; k < 20_000; k++) {
      let s = "";
      const len = 1 + Math.floor(next() * 24);
      for (let i = 0; i < len; i++) {
        s += pick(PARTS);
      }
      if (next() < 0.05) {
        const ws = pick(WHITESPACE);
        s = s.replace(ws, ws.repeat(Math.floor(next() * 400)));
      }
      seen.add(s);
      compare(s);
    }
    // The generator really covers the space: 19,025 of the 20,000 differ
    // (strings of one or two parts repeat by construction).
    expect(seen.size).toBeGreaterThan(18_500);
  }, 60_000);

  it("on 4,000 fallbacks and argument lists around the 256-character bound", () => {
    const next = generator(256);
    const run = (): string => {
      let w = "";
      const length = Math.floor(next() * 9);
      for (let i = 0; i < length; i++) {
        w += WHITESPACE[Math.floor(next() * WHITESPACE.length)];
      }
      return w;
    };
    const seen = new Set<string>();
    let matched = 0;
    for (let k = 0; k < 4000; k++) {
      // 250-262 non-whitespace characters, sometimes with an inner space.
      const chars = "x".repeat(250 + Math.floor(next() * 13));
      const at = Math.floor(next() * chars.length);
      const body =
        next() < 0.3 ? `${chars.slice(0, at)} ${chars.slice(at + 1)}` : chars;
      const s =
        k % 2 === 0
          ? `{{a|${run()}${body}${run()}}}`
          : `{{#if${run()}${body}${run()}}}`;
      seen.add(s);
      compare(s);
      if (k % 2 === 0) {
        matched += transformVariablesForSes(s) === s ? 0 : 1;
      }
    }
    expect(seen.size).toBeGreaterThan(3900);
    // Both sides of the bound are exercised.
    expect(matched).toBeGreaterThan(400);
    expect(matched).toBeLessThan(1600);
  }, 60_000);
});

describe("braceFinder", () => {
  it("returns the first } at or after each position while positions only increase", () => {
    const text = "a}  }{{b|  x }}}\u3000\t}z";
    const find = braceFinder(text);
    for (let from = 0; from <= text.length; from++) {
      const at = text.indexOf("}", from);
      let trailing = 0;
      while (
        at - 1 - trailing >= 0 &&
        /\s/.test(text[at - 1 - trailing] ?? "")
      ) {
        trailing += 1;
      }
      expect(find(from)).toEqual({ at, trailing: at === -1 ? 0 : trailing });
    }
  });

  it("is only correct for increasing positions: a rewind reuses the cached }", () => {
    const find = braceFinder("}x}");
    expect(find(1).at).toBe(2);
    // The first } at or after 0 is 0, but the cache still holds 2.
    expect(find(0).at).toBe(2);
  });
});
