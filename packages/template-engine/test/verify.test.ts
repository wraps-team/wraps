// The post-render HTML verifier (087 review 2): it passes every corpus
// render, and refuses the HTML each review-2 output input produced before
// the prop allowlist existed. The hostile HTML is rendered here by calling
// React Email directly, bypassing the interpreter, so the verifier is tested
// as the backstop it is.
import * as RE from "@react-email/components";
import { render as renderEmail } from "@react-email/render";
import { createElement as h, type ReactElement } from "react";
import { describe, expect, it } from "vitest";
import { verifyHtml } from "../src/index";
import { CheckedTailwind } from "../src/interpreter";
import {
  CORPUS,
  corpusTemplates,
  esbuildReference,
  moduleSetFor,
} from "./helpers";

const doc = (body: ReactElement): ReactElement =>
  h(RE.Html, null, h(RE.Head, null), h(RE.Body, null, body));

const HOSTILE: [string, () => ReactElement][] = [
  [
    "Heading as script",
    () => doc(h(RE.Heading, { as: "script" } as never, "alert(1)")),
  ],
  [
    "Heading as script src",
    () =>
      doc(
        h(RE.Heading, {
          as: "script",
          src: "https://evil.example/x.js",
        } as never)
      ),
  ],
  [
    "Heading as iframe srcDoc",
    () =>
      doc(
        h(RE.Heading, {
          as: "iframe",
          srcDoc: "<script>alert(1)</script>",
        } as never)
      ),
  ],
  [
    "Heading as base",
    () =>
      doc(
        h(RE.Heading, { as: "base", href: "https://evil.example/" } as never)
      ),
  ],
  [
    "Heading as meta refresh",
    () =>
      doc(
        h(RE.Heading, {
          as: "meta",
          httpEquiv: "refresh",
          content: "0;url=https://evil.example",
        } as never)
      ),
  ],
  [
    "Heading as style",
    () => doc(h(RE.Heading, { as: "style" } as never, "*{display:none}")),
  ],
  [
    "a href array data:text/html",
    () =>
      doc(
        h(
          "a",
          { href: ["data:text/html,<script>alert(1)</script>"] } as never,
          "x"
        )
      ),
  ],
  [
    "Link target _self href data:",
    () =>
      doc(
        h(
          RE.Link,
          {
            target: "_self",
            href: ["data:text/html,<script>alert(1)</script>"],
          } as never,
          "x"
        )
      ),
  ],
  [
    "Img src data:image/svg",
    () =>
      doc(
        h(RE.Img, {
          src: ["data:image/svg+xml,<svg onload=alert(1)>"],
        } as never)
      ),
  ],
  [
    "Tailwind CSS-escape breakout",
    () =>
      h(
        RE.Tailwind,
        null,
        doc(
          h(
            RE.Text,
            {
              className: String.raw`hover:bg-[url('\00003c/style\00003e\00003cscript\00003ealert\0000601\000060\00003c/script\00003e')]`,
            },
            "x"
          )
        )
      ),
  ],
  [
    "Tailwind content breakout",
    () =>
      h(
        RE.Tailwind,
        null,
        doc(
          h(
            RE.Text,
            {
              className: String.raw`hover:content-['\00003c/style\00003e\00003cscript\00003ex\00003c/script\00003e']`,
            },
            "x"
          )
        )
      ),
  ],
];

describe("verifyHtml", () => {
  it.each(HOSTILE)("refuses the HTML of %s", async (_name, el) => {
    const html = await renderEmail(el());
    expect(verifyHtml(html).length).toBeGreaterThan(0);
  });

  it.each(corpusTemplates())(
    "accepts the esbuild reference render of %s",
    async (entry) => {
      const ref = await esbuildReference(moduleSetFor(CORPUS, entry), CORPUS);
      // The reference render is before transformVariablesForSes.
      expect(verifyHtml(ref.html, { stage: "source" })).toEqual([]);
    },
    30_000
  );

  const SHELL = (head: string, body: string) =>
    `<!DOCTYPE html PUBLIC "-//W3C//DTD XHTML 1.0 Transitional//EN" "http://www.w3.org/TR/xhtml1/DTD/xhtml1-transitional.dtd"><html dir="ltr" lang="en"><head>${head}</head><body>${body}</body></html>`;

  it("accepts a minimal document with Tailwind's head <style>", () => {
    expect(
      verifyHtml(
        SHELL("<style>.a:hover{color:red!important}</style>", "<p>x</p>")
      )
    ).toEqual([]);
  });

  const META =
    '<meta content="text/html; charset=UTF-8" http-equiv="Content-Type"/>';

  // Each case asserts the message it expects, so a case refused for an
  // unrelated reason (a parse error, a cap) fails (087 review 3, finding 9).
  it.each([
    [
      "an onclick attribute",
      SHELL("", `<a href="#" onclick="alert(1)">x</a>`),
      "attribute onclick is not allowed on <a>",
    ],
    [
      "a javascript: href",
      SHELL("", `<a href=" java\tscript:alert(1)">x</a>`),
      "href URL scheme is not allowed on <a>",
    ],
    [
      "a srcset attribute",
      SHELL("", `<img srcset="data:image/svg+xml,x 1x">`),
      "attribute srcset is not allowed on <img>",
    ],
    [
      "a <style> in the body",
      SHELL("", "<style>*{display:none}</style>"),
      "<style> outside <head>",
    ],
    [
      // The text after the breakout ends <head> and opens an implied
      // <body>, so the shell's own <body> is a second one and stops the
      // parse before the stray </style> is counted.
      "a stray </style> after a breakout",
      SHELL("<style>a{b:url(</style>)}</style>", "<p>x</p>"),
      "HTML a second <html> or <body> start tag",
    ],
    [
      "a </style in an attribute value",
      SHELL("<style>a{}</style>", '<p title="</style>">x</p>'),
      "</style> without a matching <style>",
    ],
    [
      "an unknown comment",
      SHELL("", "<!--[if mso]><script>x</script><![endif]-->"),
      "HTML comment not allowed",
    ],
    [
      "a meta refresh",
      SHELL(
        `<meta http-equiv="refresh" content="0;url=https://evil.example">`,
        ""
      ),
      '<meta http-equiv> content must be "text/html; charset=UTF-8"',
    ],
    [
      "a meta with another charset",
      SHELL(
        `<meta content="text/html; charset=ISO-2022-JP" http-equiv="Content-Type"/>`,
        ""
      ),
      '<meta http-equiv> content must be "text/html; charset=UTF-8"',
    ],
    [
      "an svg element",
      SHELL("", "<svg><a href='#'>x</a></svg>"),
      "HTML <svg> is not allowed",
    ],
    [
      "an upper-case script",
      SHELL("", "<SCRIPT>alert(1)</SCRIPT>"),
      "HTML <script> is not allowed",
    ],
    [
      "a textarea hiding end tags",
      SHELL("", "<textarea></p></textarea>"),
      "HTML <textarea> is not allowed",
    ],
    [
      "the editor's data-node-id",
      SHELL("", `<p data-node-id="0.1#abc">x</p>`),
      "attribute data-node-id is reserved for the editor",
    ],
    [
      "a data-wraps-* attribute",
      SHELL("", `<p data-wraps-x="1">x</p>`),
      "attribute data-wraps-x is reserved for the editor",
    ],
    [
      "a character reference for a brace",
      SHELL("", `<p title="&#123;&#123;x">x</p>`),
      "a character reference for { or }",
    ],
  ])("refuses %s in raw HTML", (_name, html, message) => {
    expect(verifyHtml(html)[0]?.message).toBe(message);
  });

  it("accepts the meta Head writes", () => {
    expect(verifyHtml(SHELL(META, "<p>x</p>"))).toEqual([]);
  });
});

// The handlebars rule (087 review 3, finding 1): compiledHtml is evaluated
// as Handlebars, so no tag or block may cross an attribute value or an
// element boundary.
describe("verifyHtml: handlebars", () => {
  const SHELL = (head: string, body: string) =>
    `<!DOCTYPE html PUBLIC "-//W3C//DTD XHTML 1.0 Transitional//EN" "http://www.w3.org/TR/xhtml1/DTD/xhtml1-transitional.dtd"><html dir="ltr" lang="en"><head>${head}</head><body>${body}</body></html>`;
  // The message quotes the rest of the text run or value from the tag, up to
  // 24 characters.
  const notAllowed = (where: string, rest: string) =>
    `${where}: handlebars tag not in the allowlist: ${JSON.stringify(rest.slice(0, 24))}`;

  // The five forms only (Jarod's decision on 087 review 4); every other tag,
  // and every structural crossing, is refused with its message.
  it.each([
    ["a partial", "<p>{{> evil}}</p>", notAllowed("text", "{{> evil}}")],
    ["a raw block", "<p>{{{{raw}}}}</p>", notAllowed("text", "{{{{raw}}}}")],
    [
      "an inverse block",
      "<p>{{^a}}x{{/a}}</p>",
      notAllowed("text", "{{^a}}x{{/a}}"),
    ],
    [
      "a decorator",
      `<p>{{#*inline "x"}}y{{/inline}}</p>`,
      notAllowed("text", '{{#*inline "x"}}y{{/inline}}'),
    ],
    ["whitespace control", "<p>{{~a}}</p>", notAllowed("text", "{{~a}}")],
    ["a short comment", "<p>{{! x }}</p>", notAllowed("text", "{{! x }}")],
    [
      "a block comment",
      "<p>{{!-- x --}}</p>",
      notAllowed("text", "{{!-- x --}}"),
    ],
    [
      "a --~}} comment close (review 4 finding 1)",
      "<p>{{!-- --~}}</p>",
      notAllowed("text", "{{!-- --~}}"),
    ],
    ["a segment literal", "<p>{{[}}</p>", notAllowed("text", "{{[}}")],
    [
      "a string literal",
      `<p>{{lookup . "x"}}</p>`,
      notAllowed("text", '{{lookup . "x"}}'),
    ],
    [
      "an escape",
      "<p>\\{{a}}</p>",
      "text: \\{{ (an escaped handlebars tag) is not allowed",
    ],
    [
      "#each",
      "<p>{{#each a}}x{{/each}}</p>",
      notAllowed("text", "{{#each a}}x{{/each}}"),
    ],
    [
      "#unless",
      "<p>{{#unless a}}x{{/unless}}</p>",
      notAllowed("text", "{{#unless a}}x{{/unless}}"),
    ],
    [
      "a helper call",
      "<p>{{lookup a b}}</p>",
      notAllowed("text", "{{lookup a b}}"),
    ],
    ["inner whitespace", "<p>{{ a }}</p>", notAllowed("text", "{{ a }}")],
    [
      "two spaces after #if",
      "<p>{{#if  a}}x{{/if}}</p>",
      notAllowed("text", "{{#if  a}}x{{/if}}"),
    ],
    ["an unclosed tag", "<p>{{a</p>", notAllowed("text", "{{a")],
    [
      "a block across two parents",
      "<div>{{#if a}}</div><div>{{/if}}</div>",
      "a handlebars block spans an end tag of the element it opened in",
    ],
    [
      "an {{else}} in a child element",
      "<div>{{#if a}}<p>{{else}}</p>{{/if}}</div>",
      "text: a handlebars block that doesn't close under the parent it opened in",
    ],
    [
      "a block opened in an attribute and closed in text",
      `<p title="{{#if a}}">x</p>{{/if}}`,
      "attribute title: a handlebars block that doesn't close in the same value",
    ],
    [
      "an {{else}} outside a block",
      "<p>{{else}}</p>",
      "text: {{else}} outside a block",
    ],
    [
      "a stray {{/if}}",
      "<p>x{{/if}}</p>",
      "text: {{/if}} closes no open block here",
    ],
    [
      "a block never closed",
      "<div>{{#if a}}x</div>",
      "a handlebars block spans an end tag of the element it opened in",
    ],
    [
      "a close in a tag the tree builder ignores",
      `<p>{{#if a}}<tbody title="{{/if}}">x</p>`,
      "attribute title: {{/if}} closes no open block here",
    ],
    [
      "33 nested blocks",
      `<p>${"{{#if a}}".repeat(33)}x${"{{/if}}".repeat(33)}</p>`,
      "text: more than 32 open handlebars blocks",
    ],
    [
      "{ in an end tag name (review 4 finding 2)",
      "<p>x</p{>",
      "{ or } in an end tag name",
    ],
    [
      "an unscanned end tag and attribute name (review 4 finding 2)",
      `</b{{!--><head --}}x="><img src=x onerror=alert(1)>">`,
      "{ or } in an end tag name",
    ],
  ])("refuses %s", (_name, body, message) => {
    expect(verifyHtml(SHELL("", body))[0]?.message).toBe(message);
  });

  it("refuses } in an attribute name (as well as the name itself)", () => {
    expect(
      verifyHtml(SHELL("", `<p a}="x">y</p>`)).map((i) => i.message)
    ).toEqual([
      "attribute a} is not allowed on <p>",
      "{ or } in an attribute name",
    ]);
  });

  it("refuses { in the doctype", () => {
    expect(
      verifyHtml(
        "<!DOCTYPE ht{ml><html><head></head><body><p>y</p></body></html>"
      )[0]?.message
    ).toBe("{ or } in the doctype");
  });

  it("refuses {{ inside <style>", () => {
    expect(
      verifyHtml(SHELL(`<style>a{b:"{{x}}"}</style>`, ""))[0]?.message
    ).toBe("{{ inside <style>");
  });

  it("refuses {{ inside an HTML comment", () => {
    expect(
      verifyHtml(SHELL("", "<p>y</p><!--{{x}}-->")).map((i) => i.message)
    ).toContain("{{ inside an HTML comment");
  });

  it("refuses a string literal carrying }} across a tag (review 4 finding 2)", () => {
    expect(
      verifyHtml(
        SHELL(
          "",
          `<p>{{lookup . "}}<span title="}}<img src=x onerror=alert(1)>">y</span></p>`
        )
      )[0]?.message
    ).toBe(notAllowed("text", '{{lookup . "}}'));
  });

  it("refuses the source forms after the transform, and accepts them before", () => {
    for (const body of [
      "<p>{{ a }}</p>",
      "<p>{{a|there}}</p>",
      "<p>{{ a | there }}</p>",
    ]) {
      expect(verifyHtml(SHELL("", body)).length).toBe(1);
      expect(verifyHtml(SHELL("", body), { stage: "source" })).toEqual([]);
    }
    expect(
      verifyHtml(SHELL("", "<p>{{a|th{ere}}</p>"), { stage: "source" })[0]
        ?.message
    ).toBe(notAllowed("text", "{{a|th{ere}}"));
    expect(
      verifyHtml(SHELL("", "<p>{{a|there\\}}</p>"), { stage: "source" })[0]
        ?.message
    ).toBe(notAllowed("text", "{{a|there\\}}"));
  });

  it.each([
    [
      "a block across sibling text, around elements",
      `<div>{{#if a}}<p title="t">x</p>{{else}}<p>y</p>{{/if}}</div>`,
    ],
    [
      "a block inside one attribute value",
      `<p title="{{#if a}}{{a}}{{else}}fb{{/if}}">x</p>`,
    ],
    ["a triple-stash", "<ul>{{{items}}}</ul>"],
    [
      "the SES fallback form in text",
      "<p>Hi {{#if firstName}}{{firstName}}{{else}}there{{/if}}</p>",
    ],
    ["a URL placeholder", `<a href="{{unsubscribeUrl}}">x</a>`],
    [
      "a name with a keyword prefix",
      "<p>{{elsewhere}}{{else_x}}{{iffy}}{{thisOne}}</p>",
    ],
    ["a 64-character name", `<p>{{${"a".repeat(64)}}}</p>`],
    [
      "32 nested blocks",
      `<p>${"{{#if a}}".repeat(32)}x${"{{/if}}".repeat(32)}</p>`,
    ],
    ["a lone }} in text", "<p>a }} b</p>"],
  ])("accepts %s", (_name, body) => {
    expect(verifyHtml(SHELL("", body))).toEqual([]);
  });

  // 087 review 5, finding 1: handlebars.js lexes `{{else` followed by a
  // non-word character as an else branch, and transformVariablesForSes
  // turns `{{else.}}` into a real `{{else}}`.
  it.each([
    [
      "the review's input: {{else.}} as a branch inside a title",
      `<div>{{#if a}}<p title="{{else.}}">x</p>{{/if}}</div>`,
      notAllowed("attribute title", "{{else.}}"),
    ],
    ["{{else..}}", "<p>{{else..}}</p>", notAllowed("text", "{{else..}}")],
    ["{{else.x}}", "<p>{{else.x}}</p>", notAllowed("text", "{{else.x}}")],
    ["{{this}}", "<p>{{this}}</p>", notAllowed("text", "{{this}}")],
    ["{{{if}}}", "<p>{{{if}}}</p>", notAllowed("text", "{{{if}}}")],
    [
      "{{#if each.x}}",
      "<p>{{#if each.x}}y{{/if}}</p>",
      notAllowed("text", "{{#if each.x}}y{{/if}}"),
    ],
    ["an empty last segment", "<p>{{a.}}</p>", notAllowed("text", "{{a.}}")],
    [
      "an empty inner segment",
      "<p>{{a..b}}</p>",
      notAllowed("text", "{{a..b}}"),
    ],
    ["a digit-first segment", "<p>{{a.1}}</p>", notAllowed("text", "{{a.1}}")],
    [
      "a 65-character name",
      `<p>{{${"a.".repeat(32)}a}}</p>`,
      notAllowed("text", `{{${"a.".repeat(32)}a}}`),
    ],
  ])("refuses %s at both stages", (_name, body, message) => {
    expect(verifyHtml(SHELL("", body))[0]?.message).toBe(message);
    expect(verifyHtml(SHELL("", body), { stage: "source" })[0]?.message).toBe(
      message
    );
  });

  it.each([
    ["{{ else }}", "<p>{{ else }}</p>"],
    ["{{else.|x}}", "<p>{{else.|x}}</p>"],
    ["{{ this |x}}", "<p>{{ this |x}}</p>"],
  ])("refuses %s at the source stage", (_name, body) => {
    expect(
      verifyHtml(SHELL("", body), { stage: "source" })[0]?.message
    ).toMatch(/^text: handlebars tag not in the allowlist/);
  });

  // 087 review 6: no dots at the compiled stage. transformVariablesForSes
  // camel-cases a dotted {{NAME}} but leaves {{#if a.b}} alone, against
  // SES's flattened data keys.
  it.each([
    ["a dotted name", "<p>{{contact.firstName}}</p>", "{{contact.firstName}}"],
    ["a dotted #if", "<p>{{#if a.b}}x{{/if}}</p>", "{{#if a.b}}x{{/if}}"],
    ["a dotted triple-stash", "<p>{{{a.b}}}</p>", "{{{a.b}}}"],
  ])(
    "refuses %s at the compiled stage, and accepts it at the source stage",
    (_name, body, rest) => {
      expect(verifyHtml(SHELL("", body))).toEqual([
        { at: "html", message: notAllowed("text", rest) },
      ]);
      expect(verifyHtml(SHELL("", body), { stage: "source" })).toEqual([]);
    }
  );

  it("accepts the camel-cased form at the compiled stage", () => {
    expect(
      verifyHtml(
        SHELL("", "<p>{{#if contactFirstName}}{{contactFirstName}}{{/if}}</p>")
      )
    ).toEqual([]);
  });

  it("returns [] for empty HTML and never throws", () => {
    expect(verifyHtml("")).toEqual([]);
    expect(() => verifyHtml("<".repeat(100_000))).not.toThrow();
  });
});

describe("CheckedTailwind", () => {
  it("refuses generated CSS containing < before React writes it", async () => {
    const el = h(
      CheckedTailwind as never,
      null,
      doc(
        h(
          RE.Text,
          { className: String.raw`hover:content-['\00003c/style\00003e']` },
          "x"
        )
      )
    );
    await expect(renderEmail(el)).rejects.toThrow(
      /Tailwind generated CSS containing </
    );
  });

  it("renders the same HTML as Tailwind otherwise", async () => {
    const tree = () =>
      doc(h(RE.Text, { className: "hover:text-red-500 p-2" }, "x"));
    const plain = await renderEmail(h(RE.Tailwind, null, tree()));
    const checked = await renderEmail(
      h(CheckedTailwind as never, null, tree())
    );
    expect(checked).toBe(plain);
  });
});

describe("URLs with placeholders", () => {
  it.each([
    ["{{unsubscribeUrl}}", true],
    ["https://x.test/?u={{contact.id}}", true],
    ["{{ base }}/path", true],
    ["{{#if x}}{{x}}{{else}}data:text/html,x{{/if}}", false],
    ["{{x|data:text/html,x}}", false],
    ["javascript{{x}}:alert(1)", false],
    ["{{x}}:alert(1)", false],
    ["https://x.test/{{", false],
  ])("%s allowed: %s", async (url, allowed) => {
    const { isAllowedUrl } = await import("../src/props");
    expect(isAllowedUrl(url)).toBe(allowed);
  });
});
