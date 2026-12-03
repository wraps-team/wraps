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

  it.each([
    ["an onclick attribute", SHELL("", `<a href="#" onclick="alert(1)">x</a>`)],
    ["a javascript: href", SHELL("", `<a href=" java	script:alert(1)">x</a>`)],
    ["a srcset attribute", SHELL("", `<img srcset="data:image/svg+xml,x 1x">`)],
    ["a <style> in the body", SHELL("", "<style>*{display:none}</style>")],
    [
      "a stray </style> after a breakout",
      SHELL("<style>a{b:url(</style>)}</style>", "<p>x</p>"),
    ],
    [
      "an unknown comment",
      SHELL("", "<!--[if mso]><script>x</script><![endif]-->"),
    ],
    [
      "a meta refresh",
      SHELL(
        `<meta http-equiv="refresh" content="0;url=https://evil.example">`,
        ""
      ),
    ],
    ["an svg element", SHELL("", "<svg><a href='#'>x</a></svg>")],
    ["an upper-case script", SHELL("", "<SCRIPT>alert(1)</SCRIPT>")],
    ["a textarea hiding end tags", SHELL("", "<textarea></p></textarea>")],
    ["misnested end tags", SHELL("", "<div><p>x</div></p>")],
  ])("refuses %s in raw HTML", (_name, html) => {
    expect(verifyHtml(html).length).toBeGreaterThan(0);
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
