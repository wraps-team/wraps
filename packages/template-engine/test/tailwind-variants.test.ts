/**
 * A Tailwind variant class (`sm:`, `max-sm:`, `dark:`) applies only under its
 * condition: its declarations stay in `<style>` under the query and are never
 * inlined. `patches/@react-email__tailwind@2.0.7.patch` is what keeps this
 * true; a Tailwind upgrade that changes the shape of its CSS fails here.
 */
import { describe, expect, it } from "vitest";
import { compile, render } from "../src/index";

const source = (
  classes: string
) => `import { Body, Head, Html, Section, Tailwind, Text } from "@react-email/components";
export default function T() {
  return (
    <Html>
      <Tailwind>
        <Head />
        <Body>
          <Section className="${classes}">
            <Text>a</Text>
          </Section>
        </Body>
      </Tailwind>
    </Html>
  );
}
`;

/** What `render` and `compile` each make of one `<Section className>`. */
async function outputs(classes: string) {
  const moduleSet = {
    entry: "templates/t.tsx",
    files: { "templates/t.tsx": source(classes) },
  };
  const rendered = await render(moduleSet);
  const compiled = await compile(moduleSet);
  return [
    { issues: rendered.issues, html: rendered.html },
    { issues: compiled.issues, html: compiled.compiledHtml },
  ].map(({ issues, html }) => {
    const section = html.match(/<table align="center"[^>]*>/)?.[0] ?? "";
    return {
      issues,
      css: html.match(/<style>(.*?)<\/style>/s)?.[1],
      inline: section.match(/ style="([^"]*)"/)?.[1],
    };
  });
}

/** Tailwind's `sm` breakpoint. */
const SM = "@media (min-width:40rem)";
const DARK = "@media (prefers-color-scheme:dark)";
const BELOW_SM = "@media (max-width:40rem)";

/** A block inside a style rule: Gmail drops the whole <style> for one. */
const NESTED = /(^|[{}])[^@{}][^{}]*\{[^{}]*\{/;

/** [classes, the Section's inline style, the whole <style>] */
const cases: [string, string, string][] = [
  ["pt-4", "padding-top:1rem", ""],
  ["sm:pt-2", "", `${SM}{.sm_pt-2{padding-top:0.5rem!important}}`],
  [
    "max-sm:pt-2",
    "",
    `${BELOW_SM}{.max-sm_pt-2{padding-top:0.5rem!important}}`,
  ],
  ["dark:pt-2", "", `${DARK}{.dark_pt-2{padding-top:0.5rem!important}}`],
  ["sm:hidden", "", `${SM}{.sm_hidden{display:none!important}}`],
  [
    "hidden sm:block",
    "display:none",
    `${SM}{.sm_block{display:block!important}}`,
  ],
  [
    "pt-4 sm:pt-2",
    "padding-top:1rem",
    `${SM}{.sm_pt-2{padding-top:0.5rem!important}}`,
  ],
  // `md` has to come after `sm` to win, whatever order the classes are in.
  [
    "md:p-8 p-4 sm:p-0",
    "padding:1rem",
    `${SM}{.sm_p-0{padding:0px!important}}@media (min-width:48rem){.md_p-8{padding:2rem!important}}`,
  ],
  // Both match at exactly 40rem, so `sm` has to come second to win there.
  [
    "sm:pt-4 max-sm:pt-2",
    "",
    `${BELOW_SM}{.max-sm_pt-2{padding-top:0.5rem!important}}${SM}{.sm_pt-4{padding-top:1rem!important}}`,
  ],
  // Tailwind writes `sm:container` as several rules that share a selector: all
  // of them have to survive.
  [
    "sm:container",
    "",
    `${SM}{.sm_container{width:100%!important}}${[40, 48, 64, 80, 96]
      .map(
        (rem) =>
          `${SM}{@media (min-width:${rem}rem){.sm_container{max-width:${rem}rem!important}}}`
      )
      .join("")}`,
  ],
  [
    "starting:pt-2",
    "",
    "@starting-style{.starting_pt-2{padding-top:0.5rem!important}}",
  ],
  [
    "sm:starting:pt-2",
    "",
    `${SM}{@starting-style{.sm_starting_pt-2{padding-top:0.5rem!important}}}`,
  ],
  // Stacked variants: the values have to resolve two queries deep too.
  [
    "sm:dark:pt-2",
    "",
    `${SM}{${DARK}{.sm_dark_pt-2{padding-top:0.5rem!important}}}`,
  ],
  [
    "dark:hover:text-red-500",
    "",
    `${DARK}{.dark_hover_text-red-500:hover{color:rgb(251,44,54)!important}}`,
  ],
  [
    "sm:hover:underline",
    "",
    `${SM}{.sm_hover_underline:hover{text-decoration-line:underline!important}}`,
  ],
  // `border-style` comes from a variable that only has a default.
  [
    "border sm:border-2",
    "border-style:solid;border-width:1px",
    `${SM}{.sm_border-2{border-style:solid!important;border-width:2px!important}}`,
  ],
  // `hover:` alone renders as unpatched 2.0.7 renders it: no query, and its
  // variables left as they are.
  [
    "hover:underline",
    "",
    ".hover_underline:hover{text-decoration-line:underline!important}",
  ],
  [
    "border hover:border-2",
    "border-style:solid;border-width:1px",
    ".hover_border-2:hover{border-style:var(--tw-border-style)!important;border-width:2px!important}",
  ],
  [
    "hover:underline sm:pt-2",
    "",
    `.hover_underline:hover{text-decoration-line:underline!important}${SM}{.sm_pt-2{padding-top:0.5rem!important}}`,
  ],
];

describe("tailwind variants", () => {
  it.each(cases)("%s", async (classes, inline, css) => {
    for (const out of await outputs(classes)) {
      expect(out).toEqual({ issues: [], css, inline: inline || undefined });
      expect(out.css).not.toMatch(NESTED);
    }
  });
});
