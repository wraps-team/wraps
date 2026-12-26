/**
 * A Tailwind variant class (`sm:`, `max-sm:`, `dark:`) applies only under its
 * condition: its declarations stay in `<style>` under the query and are never
 * inlined. `patches/@react-email__tailwind@2.0.7.patch` is what keeps this
 * true; a Tailwind upgrade that changes the shape of its CSS fails here.
 */
import { createRequire } from "node:module";
import { createElement as h } from "react";
import { describe, expect, it } from "vitest";
import { compile, render } from "../src/index";

const moduleSetOf = (body: string, head: "inside" | "outside" = "inside") => ({
  entry: "templates/t.tsx",
  files: {
    "templates/t.tsx": `import { Body, Head, Html, Section, Tailwind, Text } from "@react-email/components";
export default function T() {
  return (
    <Html>
      ${head === "outside" ? "<Head />" : ""}
      <Tailwind>
        ${head === "inside" ? "<Head />" : ""}
        <Body>${body}</Body>
      </Tailwind>
    </Html>
  );
}
`,
  },
});

/** The content of the one `<style>` element. */
const STYLE = /<style>(.*?)<\/style>/s;
const SECTION = /<table align="center"[^>]*>/;
const INLINE = / style="([^"]*)"/;

/** What `render` and `compile` each make of one `<Section className>`. */
async function outputs(classes: string) {
  const moduleSet = moduleSetOf(
    `<Section className="${classes}"><Text>a</Text></Section>`
  );
  const rendered = await render(moduleSet);
  const compiled = await compile(moduleSet);
  return [
    { issues: rendered.issues, html: rendered.html },
    { issues: compiled.issues, html: compiled.compiledHtml },
  ].map(({ issues, html }) => {
    const section = html.match(SECTION)?.[0] ?? "";
    return {
      issues,
      css: html.match(STYLE)?.[1],
      inline: section.match(INLINE)?.[1],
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
  ["print:hidden", "", "@media print{.print_hidden{display:none!important}}"],
  [
    "not-sm:pt-2",
    "",
    "@media not (min-width:40rem){.not-sm_pt-2{padding-top:0.5rem!important}}",
  ],
  [
    "supports-[display:grid]:pt-2",
    "",
    "@supports (display:grid){.supports-display_grid_pt-2{padding-top:0.5rem!important}}",
  ],
  // `border-style` comes from a variable that only has a default, so it is not
  // `!important`: an element's own `border-dashed` has to keep winning.
  [
    "border sm:border-2",
    "border-style:solid;border-width:1px",
    `${SM}{.sm_border-2{border-style:solid;border-width:2px!important}}`,
  ],
  [
    "border border-dashed sm:border-2",
    "border-style:dashed;border-width:1px",
    `${SM}{.sm_border-2{border-style:solid;border-width:2px!important}}`,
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
  // `rtl:` is not a query, and Tailwind puts it after `sm:`, so it has to stay
  // there to win.
  [
    "sm:text-left rtl:text-right",
    "",
    `${SM}{.sm_text-left{text-align:left!important}}.rtl_text-right:where(:dir(rtl),[dir="rtl"],[dir="rtl"] *){text-align:right!important}`,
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

  // The `<style>` order is Tailwind's, not the order the elements are in.
  it("keeps `sm:` before `md:` across elements", async () => {
    const out = await render(
      moduleSetOf(
        '<Section className="md:p-8" /><Section className="sm:p-0" />'
      )
    );

    expect(out.html.match(STYLE)?.[1]).toBe(
      `${SM}{.sm_p-0{padding:0px!important}}@media (min-width:48rem){.md_p-8{padding:2rem!important}}`
    );
  });

  // The selector is renamed in <style>, so the parent's class has to be too.
  it("renames a named group on the element that carries it", async () => {
    const out = await render(
      moduleSetOf(
        '<Section className="group/card"><Text className="sm:group-hover/card:underline">a</Text></Section>'
      )
    );

    expect(out.html).toContain('class="group_card"');
    expect(out.html.match(STYLE)?.[1]).toBe(
      `${SM}{.sm_group-hover_card_underline:is(:where(.group_card):hover *){text-decoration-line:underline!important}}`
    );
  });

  // There is nowhere to put the query, so nothing is rendered rather than a
  // message that hides or shows the wrong thing.
  it("refuses a variant class when <Head /> is outside <Tailwind>", async () => {
    const moduleSet = moduleSetOf(
      '<Section className="sm:hidden" />',
      "outside"
    );
    const rendered = await render(moduleSet);
    const compiled = await compile(moduleSet);

    expect([rendered.html, compiled.compiledHtml]).toEqual(["", ""]);
    for (const { issues } of [rendered, compiled]) {
      expect(issues).toHaveLength(1);
      expect(issues[0]?.message).toContain(
        "React render failed: You are trying to use the following Tailwind classes that cannot be inlined: sm:hidden."
      );
      expect(issues[0]?.message).toContain(
        "Make sure that you have a <head> element at some point inside of the <Tailwind> component"
      );
    }
  });
});

/** The package ships one build for `import` and one for `require`. */
const builds = [
  ["ESM", () => import("@react-email/components")],
  [
    "CommonJS",
    async () =>
      createRequire(import.meta.url)(
        "@react-email/components"
      ) as typeof import("@react-email/components"),
  ],
] as const;

// Class names the engine refuses can only be tried on the package itself.
describe.each(builds)("the %s build", (_name, load) => {
  async function css(className: string) {
    const C = await load();
    const html = await C.render(
      h(
        C.Html,
        null,
        h(
          C.Tailwind,
          null,
          h(C.Head),
          h(C.Body, null, h(C.Section, { className }))
        )
      )
    );
    return html.match(STYLE)?.[1];
  }

  it("applies the condition, in Tailwind's order", async () => {
    expect(await css("sm:text-left rtl:text-right")).toBe(
      `${SM}{.sm_text-left{text-align:left!important}}.rtl_text-right:where(:dir(rtl),[dir="rtl"],[dir="rtl"] *){text-align:right!important}`
    );
  });

  // Rewriting part of these would make them invalid.
  it.each(["(400px<width<700px)", "(device-width>=400px)"])(
    "leaves %s as written",
    async (query) => {
      expect(await css(`[@media${query}]:pt-2`)).toContain(`@media ${query}{`);
    }
  );
});
