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
// export extras), so check every double-quoted string literal in the source.
const STRING_LITERAL = /"((?:[^"\\\n]|\\.)*)"/g;
const sesSources = globSync("*/page.tsx", { cwd: sesDir }).flatMap((file) =>
  [...readFileSync(resolve(sesDir, file), "utf8").matchAll(STRING_LITERAL)].map(
    (match) => ({ where: `ses/${file}`, text: match[1] as string })
  )
);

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
});
