import { globSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { GLOSSARY } from "@/lib/glossary";
import { inlineLinkHrefs, malformedLinkFragment } from "@/lib/inline-links";
import { pageRoutes } from "./page-routes";

const sesDir = resolve(__dirname, "..", "app", "ses");

/** The prose fields that render through renderInlineLinks. */
const glossaryProse = GLOSSARY.flatMap((term) => [
  ...term.body.map((section) => ({
    where: `glossary/${term.slug} body "${section.heading}"`,
    text: section.content,
  })),
  { where: `glossary/${term.slug} whyItMatters`, text: term.whyItMatters },
]);

// SES topics are module-private consts inside their page.tsx (a page may not
// export extras), so check every string literal in the source. One alternation
// scans left to right, so an apostrophe inside a double-quoted string never
// opens a single-quoted match. Limit: the scan cannot tell fields apart, so
// the fields that do not render links (FAQ answers, description, lede,
// triage) are caught by the `UNRENDERED_FIELD` check below, which keys on the
// property name. Moving topics into src/lib/ses-topics/*.ts would make this
// exact.
const STRING_LITERAL = /"((?:[^"\\\n]|\\.)*)"|'((?:[^'\\\n]|\\.)*)'/g;
const sesFiles = globSync("*/page.tsx", { cwd: sesDir }).map((file) => ({
  file,
  source: readFileSync(resolve(sesDir, file), "utf8"),
}));
const sesSources = sesFiles.flatMap(({ file, source }) =>
  [...source.matchAll(STRING_LITERAL)].map((match) => ({
    where: `ses/${file}`,
    text: (match[1] ?? match[2]) as string,
  }))
);

/** Properties whose strings feed JSON-LD, meta, or render as plain text. */
const UNRENDERED_FIELD =
  /\b(?:answer|question|description|lede|symptom|meaning|blurb|sourceLabel|caption)\s*:\s*(?:"((?:[^"\\\n]|\\.)*)"|'((?:[^'\\\n]|\\.)*)')/g;

const all = [...glossaryProse, ...sesSources];
const routes = pageRoutes();

describe("inline links in glossary and SES topic text", () => {
  it("finds the links it is meant to guard", () => {
    const hrefs = all.flatMap((entry) => inlineLinkHrefs(entry.text));
    expect(hrefs).toContain("/tools/dkim-checker");
    expect(hrefs).toContain("/tools/bounce-rate-calculator");
  });

  it("every inline href resolves to a real page.tsx route", () => {
    const missing = all.flatMap((entry) =>
      inlineLinkHrefs(entry.text)
        .filter((href) => !routes.has(href))
        .map((href) => `${entry.where}: ${href}`)
    );
    expect(missing).toEqual([]);
  });

  it("no string carries a malformed link (unclosed bracket, external URL)", () => {
    const bad = all.flatMap((entry) => {
      const fragment = malformedLinkFragment(entry.text);
      return fragment ? [`${entry.where}: ${fragment}`] : [];
    });
    expect(bad).toEqual([]);
  });

  it("rejects the malformed shapes it claims to catch", () => {
    expect(malformedLinkFragment("see [text(/tools/x)")).not.toBeNull();
    expect(malformedLinkFragment("see [text](https://x.com)")).not.toBeNull();
    expect(malformedLinkFragment("see [text](/tools/x) ok")).toBeNull();
  });

  it("glossary fields that do not render links never carry the syntax", () => {
    const leaks = GLOSSARY.flatMap((term) =>
      [
        { field: "shortDefinition", text: term.shortDefinition },
        { field: "howToCheck", text: term.howToCheck ?? "" },
        ...term.faqs.flatMap((faq, i) => [
          { field: `faqs[${i}].question`, text: faq.question },
          { field: `faqs[${i}].answer`, text: faq.answer },
        ]),
      ]
        .filter(({ text }) => text.includes("]("))
        .map(({ field }) => `glossary/${term.slug} ${field}`)
    );
    expect(leaks).toEqual([]);
  });

  it("SES fields that do not render links never carry the syntax", () => {
    const leaks = sesFiles.flatMap(({ file, source }) =>
      [...source.matchAll(UNRENDERED_FIELD)]
        .filter((match) => (match[1] ?? match[2] ?? "").includes("]("))
        .map((match) => `ses/${file}: ${match[0].slice(0, 60)}`)
    );
    expect(leaks).toEqual([]);
  });

  it("the SES field check does catch a link in an FAQ answer", () => {
    const source = 'answer: "See [x](/tools/dkim-checker) now.",';
    const hit = [...source.matchAll(UNRENDERED_FIELD)].some((match) =>
      (match[1] ?? "").includes("](")
    );
    expect(hit).toBe(true);
  });
});
