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

/** [classes, the Section's inline style, the whole <style>] */
const cases: [string, string, string][] = [
  ["pt-4", "padding-top:1rem", ""],
  ["sm:pt-2", "", `.sm_pt-2{${SM}{padding-top:0.5rem!important}}`],
  [
    "max-sm:pt-2",
    "",
    ".max-sm_pt-2{@media (max-width:40rem){padding-top:0.5rem!important}}",
  ],
  ["dark:pt-2", "", `.dark_pt-2{${DARK}{padding-top:0.5rem!important}}`],
  ["sm:hidden", "", `.sm_hidden{${SM}{display:none!important}}`],
  [
    "hidden sm:block",
    "display:none",
    `.sm_block{${SM}{display:block!important}}`,
  ],
  [
    "pt-4 sm:pt-2",
    "padding-top:1rem",
    `.sm_pt-2{${SM}{padding-top:0.5rem!important}}`,
  ],
  [
    "sm:p-0 p-4 md:p-8",
    "padding:1rem",
    `.sm_p-0{${SM}{padding:0px!important}}.md_p-8{@media (min-width:48rem){padding:2rem!important}}`,
  ],
  // Both match at exactly 40rem, so `sm` has to come second to win there.
  [
    "sm:pt-4 max-sm:pt-2",
    "",
    `.max-sm_pt-2{@media (max-width:40rem){padding-top:0.5rem!important}}.sm_pt-4{${SM}{padding-top:1rem!important}}`,
  ],
  // Tailwind emits `sm:container` as one query around several rules that share
  // a selector: all of them have to survive.
  [
    "sm:container",
    "",
    `.sm_container{${SM}{width:100%!important;${SM}{max-width:40rem!important}@media (min-width:48rem){max-width:48rem!important}@media (min-width:64rem){max-width:64rem!important}@media (min-width:80rem){max-width:80rem!important}@media (min-width:96rem){max-width:96rem!important}}}`,
  ],
  [
    "starting:pt-2",
    "",
    ".starting_pt-2{@starting-style{padding-top:0.5rem!important}}",
  ],
  // A second at-rule inside a query stays inside it.
  [
    "sm:starting:pt-2",
    "",
    `.sm_starting_pt-2{${SM}{@starting-style{padding-top:0.5rem!important}}}`,
  ],
  // Stacked variants: the values have to resolve two queries deep too.
  [
    "sm:dark:pt-2",
    "",
    `.sm_dark_pt-2{${SM}{${DARK}{padding-top:0.5rem!important}}}`,
  ],
  [
    "dark:hover:text-red-500",
    "",
    `.dark_hover_text-red-500:hover{${DARK}{@media (hover:hover){color:rgb(251,44,54)!important}}}`,
  ],
  [
    "sm:hover:underline",
    "",
    `.sm_hover_underline:hover{${SM}{@media (hover:hover){text-decoration-line:underline!important}}}`,
  ],
  // `border-style` comes from a variable that only has a default.
  [
    "border sm:border-2",
    "border-style:solid;border-width:1px",
    `.sm_border-2{${SM}{border-style:solid!important;border-width:2px!important}}`,
  ],
];

describe("tailwind variants", () => {
  it.each(cases)("%s", async (classes, inline, css) => {
    for (const out of await outputs(classes)) {
      expect(out).toEqual({ issues: [], css, inline: inline || undefined });
    }
  });

});
