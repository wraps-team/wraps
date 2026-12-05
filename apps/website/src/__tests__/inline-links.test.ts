import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { inlineLinkText, renderInlineLinks } from "@/lib/inline-links";

const html = (text: string) =>
  renderToStaticMarkup(createElement("p", null, renderInlineLinks(text)));

describe("renderInlineLinks", () => {
  it("renders a string without brackets exactly as plain text", () => {
    expect(html("No links here.")).toBe("<p>No links here.</p>");
  });

  it("renders one link with its text and href", () => {
    const out = html("Run the [DKIM checker](/tools/dkim-checker) first.");
    expect(out).toContain('href="/tools/dkim-checker"');
    expect(out).toContain(">DKIM checker</a>");
    expect(out).toContain("Run the ");
    expect(out).toContain(" first.");
  });

  it("renders two links", () => {
    const out = html("[One](/a) and [two](/b).");
    expect(out.match(/<a /g)).toHaveLength(2);
    expect(out).toContain('href="/b"');
  });

  it("renders a link at the start and at the end", () => {
    expect(html("[Start](/a) middle")).toMatch(
      /^<p><a [^>]*>Start<\/a> middle<\/p>$/
    );
    expect(html("middle [End](/z)")).toMatch(
      /^<p>middle <a [^>]*>End<\/a><\/p>$/
    );
  });

  it.each([
    "An [unclosed bracket(/tools/x) here",
    "[text](/missing-close",
    "An [external](https://example.com) link",
    "[](/empty)",
    "[proto-relative](//example.com)",
    "[backslash](/\\example.com)",
  ])("leaves malformed input as plain text: %s", (input) => {
    const out = html(input);
    expect(out).not.toContain("<a ");
    expect(out).toContain("(");
  });
});

describe("inlineLinkText", () => {
  it("reduces each link to its text", () => {
    expect(inlineLinkText("Run the [DKIM checker](/tools/dkim-checker).")).toBe(
      "Run the DKIM checker."
    );
  });
});
