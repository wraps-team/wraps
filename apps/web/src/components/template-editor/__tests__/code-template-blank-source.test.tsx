// @vitest-environment jsdom
/**
 * The source each code view opens a template without one on. A variant class
 * goes to `<style>`, which needs `<Head />` inside `<Tailwind>`.
 */

import { cleanup, render, screen } from "@testing-library/react";
import type { Template } from "@wraps/db";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@monaco-editor/react", () => ({
  default: ({ value }: { value: string }) => (
    <textarea aria-label="source" readOnly value={value} />
  ),
}));
vi.mock("../monaco-react-email", () => ({
  configureMonacoForReactEmail: () => undefined,
}));
vi.mock("@wraps/ui/components/ui/tooltip", () => ({
  Tooltip: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  TooltipTrigger: ({ render }: { render?: React.ReactNode }) => <>{render}</>,
  TooltipContent: () => null,
}));

import { compileTemplate } from "@/lib/compile-template";
import { CodeTemplateCodeView } from "../code-template-code-view";
import { LegacyCodeTemplateCodeView } from "../legacy-code-template-code-view";

const template = {
  id: "t1",
  source: null,
  sourceHash: null,
  compiledHtml: null,
  cliProjectPath: null,
} as unknown as Template;

const views = [
  [
    "the code view",
    <CodeTemplateCodeView
      base={{ source: null, hash: null }}
      key="current"
      onLoadLatest={vi.fn()}
      onPreviewUpdate={vi.fn()}
      orgSlug="acme"
      template={template}
      templateId="t1"
    />,
  ],
  [
    "the legacy code view",
    <LegacyCodeTemplateCodeView
      key="legacy"
      onPreviewUpdate={vi.fn()}
      orgSlug="acme"
      template={template}
      templateId="t1"
    />,
  ],
] as const;

afterEach(cleanup);

describe("blank source", () => {
  it.each(views)("%s: compiles with a variant class", async (_name, view) => {
    render(view);
    const source = screen.getByLabelText<HTMLTextAreaElement>("source").value;

    const { compiledHtml } = await compileTemplate(
      source.replace('className="', 'className="sm:hidden ')
    );

    expect(compiledHtml).toContain(
      "@media (min-width:40rem){.sm_hidden{display:none!important}}"
    );
  });
});
