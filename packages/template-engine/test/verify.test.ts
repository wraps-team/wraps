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
      expect(verifyHtml(ref.html)).toEqual([]);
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

  it.each([
    ["a partial", "<p>{{> evil}}</p>", "text: partials ({{>) are not allowed"],
    [
      "a raw block",
      "<p>{{{{raw}}}}</p>",
      "text: raw blocks ({{{{) are not allowed",
    ],
    [
      "an inverse block",
      "<p>{{^a}}x{{/a}}</p>",
      "text: inverse blocks ({{^) are not allowed",
    ],
    [
      "a decorator",
      `<p>{{#*inline "x"}}y{{/inline}}</p>`,
      "text: decorators and partial blocks are not allowed",
    ],
    [
      "whitespace control",
      "<p>{{~a}}</p>",
      "text: whitespace control ({{~ or ~}}) is not allowed",
    ],
    [
      "an unclosed short comment",
      "<p>{{! never</p>",
      "text: {{ with no }} in the same text or attribute value",
    ],
    [
      "an unclosed block comment",
      "<p>{{!-- never</p>",
      "a handlebars block or comment spans an end tag of the element it opened in",
    ],
    [
      "a --}} that closes nothing",
      "<p>x--}}</p>",
      "text: --}} that closes no {{!--",
    ],
    [
      "a block across two parents",
      "<div>{{#if a}}</div><div>{{/if}}</div>",
      "a handlebars block or comment spans an end tag of the element it opened in",
    ],
    [
      "an {{else}} in a child element",
      "<div>{{#if a}}<p>{{else}}</p>{{/if}}</div>",
      "text: a handlebars block or comment that doesn't close under the parent it opened in",
    ],
    [
      "a block opened in an attribute and closed in text",
      `<p title="{{#if a}}">x</p>{{/if}}`,
      "attribute title: a handlebars block or comment that doesn't close in the same value",
    ],
    [
      "a sibling comment closed inside an attribute",
      `<div>{{!-- <p title="--}}">x</p></div>`,
      "attribute title: --}} that closes no {{!--",
    ],
    [
      "a mismatched close",
      "<p>{{#if a}}x{{/each}}</p>",
      "text: {{/each}} closes no open block here",
    ],
    [
      "a close in a tag the tree builder ignores",
      `<p>{{#if a}}<tbody title="{{/if}}">x</p>`,
      "attribute title: {{/if}} closes no open block here",
    ],
  ])("refuses %s", (_name, body, message) => {
    expect(verifyHtml(SHELL("", body))[0]?.message).toBe(message);
  });

  it("refuses {{ in an attribute name (as well as the name itself)", () => {
    expect(
      verifyHtml(SHELL("", `<p {{a}}="x">y</p>`)).map((i) => i.message)
    ).toEqual([
      "attribute {{a}} is not allowed on <p>",
      "{{ in an attribute name",
    ]);
  });

  it("refuses {{ inside <style>", () => {
    expect(
      verifyHtml(SHELL(`<style>a{b:"{{x}}"}</style>`, ""))[0]?.message
    ).toBe("{{ inside <style>");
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
    ["a block comment across siblings", "<div>{{!-- <p>x</p> --}}</div>"],
    [
      "the SES fallback form in text",
      "<p>Hi {{#if firstName}}{{firstName}}{{else}}there{{/if}}</p>",
    ],
    ["a URL placeholder", `<a href="{{unsubscribeUrl}}">x</a>`],
  ])("accepts %s", (_name, body) => {
    expect(verifyHtml(SHELL("", body))).toEqual([]);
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
