/**
 * Every source the template gallery creates must open in the Visual view: the
 * engine parses it into a tree with no code-only part and no issue. A starter
 * that doesn't would land the person on "can only be edited as code".
 */

import { parse } from "@wraps/template-engine";
import { describe, expect, it } from "vitest";
import { compileTemplate } from "../compile-template";
import { BLANK_EMAIL_SOURCE, STARTER_TEMPLATES } from "../starter-templates";

const gallerySources = [
  { id: "blank", source: BLANK_EMAIL_SOURCE },
  ...STARTER_TEMPLATES,
];

describe("gallery template sources", () => {
  it.each(gallerySources)(
    "$id is editable in the Visual view",
    ({ source }) => {
      const doc = parse({
        entry: "templates/t.tsx",
        files: { "templates/t.tsx": source },
      });

      expect(doc.codeOnly).toBe(false);
      expect(doc.root).toBeTruthy();
      expect(doc.codeNodes).toEqual([]);
      expect(doc.issues).toEqual([]);
    }
  );

  it("the blank email compiles in the browser to a headline and a line of text, with no variables", async () => {
    const compiled = await compileTemplate(BLANK_EMAIL_SOURCE);

    expect(compiled.compiledHtml).toContain("Your headline");
    expect(compiled.compiledHtml).toContain("Write your message here.");
    expect(compiled.variables).toEqual([]);
    expect(compiled.emailType).toBe("marketing");
  });

  // A variant class goes to <style>, which needs <Head /> inside <Tailwind>.
  it.each(gallerySources)(
    "$id compiles with a variant class added",
    async ({ source }) => {
      const { compiledHtml } = await compileTemplate(
        source.replace('className="', 'className="sm:hidden ')
      );

      expect(compiledHtml).toContain(
        "@media (min-width:40rem){.sm_hidden{display:none!important}}"
      );
    }
  );

  // Preview text doesn't show on the canvas, so a placeholder there could be
  // sent unnoticed. Without the element the inbox shows the headline.
  it("the blank email has no Preview element", () => {
    const doc = parse({
      entry: "templates/t.tsx",
      files: { "templates/t.tsx": BLANK_EMAIL_SOURCE },
    });
    const tags: string[] = [];
    const walk = (node: NonNullable<typeof doc.root>) => {
      if ("tag" in node) {
        tags.push(node.tag);
      }
      if ("children" in node) {
        node.children.forEach(walk);
      }
    };
    if (doc.root) {
      walk(doc.root);
    }

    expect(tags).toContain("Head");
    expect(tags).not.toContain("Preview");
    expect(BLANK_EMAIL_SOURCE).not.toContain("Preview");
  });

  it("the blank email is not a gallery card", () => {
    expect(STARTER_TEMPLATES.some((s) => s.source === BLANK_EMAIL_SOURCE)).toBe(
      false
    );
  });
});
