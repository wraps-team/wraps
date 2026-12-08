// @vitest-environment jsdom
/**
 * Which code editor an org gets is decided in one place, from the layout's
 * `template-editor` rollout flag in the products store. These tests render the
 * real TemplateEditor wrapper and read which editor shows up.
 */

import { act, cleanup, render, screen } from "@testing-library/react";
import type { Template } from "@wraps/db";
import { useEffect, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const template = vi.hoisted(() => ({
  current: { id: "t1", organizationId: "org1", channel: "email" } as Record<
    string,
    unknown
  >,
}));
vi.mock("@/hooks/use-template-queries", () => ({
  useTemplate: () => ({
    data: template.current as unknown as Template,
    isLoading: false,
    isError: false,
    error: null,
  }),
}));
vi.mock("next/dynamic", () => ({
  default: (loader: () => Promise<React.ComponentType<never>>) =>
    function Dynamic(props: Record<string, unknown>) {
      const [Component, setComponent] = useState<React.ComponentType<
        Record<string, unknown>
      > | null>(null);
      useEffect(() => {
        loader().then((c) =>
          setComponent(() => c as React.ComponentType<Record<string, unknown>>)
        );
      }, []);
      return Component ? <Component {...props} /> : null;
    },
}));
vi.mock("../code-template-editor", () => ({
  CodeTemplateEditor: () => <div>new code editor</div>,
}));
vi.mock("../legacy-code-template-editor", () => ({
  LegacyCodeTemplateEditor: () => <div>legacy code editor</div>,
}));
vi.mock("../sms-template-editor", () => ({
  SmsTemplateEditor: () => <div>sms editor</div>,
}));

import { type ProductsStatus, useProductsStore } from "@/stores/products-store";
import { TemplateEditor } from "../template-editor";

const statusWith = (hasTemplateEditor: boolean) =>
  ({ hasTemplateEditor }) as unknown as ProductsStatus;

beforeEach(() => {
  template.current = { id: "t1", organizationId: "org1", channel: "email" };
  useProductsStore.getState().clear();
});
afterEach(cleanup);

function mount() {
  render(<TemplateEditor orgSlug="acme" templateId="t1" />);
}

describe("TemplateEditor picks the code editor from the template-editor rollout", () => {
  it("an org outside the rollout gets the legacy editor", async () => {
    useProductsStore.getState().setStatus("org1", statusWith(false));
    mount();

    expect(await screen.findByText("legacy code editor")).toBeTruthy();
    expect(screen.queryByText("new code editor")).toBeNull();
  });

  it("an org in the rollout gets the new editor", async () => {
    useProductsStore.getState().setStatus("org1", statusWith(true));
    mount();

    expect(await screen.findByText("new code editor")).toBeTruthy();
    expect(screen.queryByText("legacy code editor")).toBeNull();
  });

  it("before the layout has set the flag, neither editor mounts, then the right one does", async () => {
    mount();
    await act(async () => {
      await vi.dynamicImportSettled();
    });
    expect(screen.queryByText("legacy code editor")).toBeNull();
    expect(screen.queryByText("new code editor")).toBeNull();

    act(() => {
      useProductsStore.getState().setStatus("org1", statusWith(false));
    });

    expect(await screen.findByText("legacy code editor")).toBeTruthy();
  });

  it("another org's flag in the store does not pick the editor for this template", async () => {
    useProductsStore.getState().setStatus("org2", statusWith(true));
    mount();
    await act(async () => {
      await vi.dynamicImportSettled();
    });
    expect(screen.queryByText("legacy code editor")).toBeNull();
    expect(screen.queryByText("new code editor")).toBeNull();

    act(() => {
      useProductsStore.getState().setStatus("org1", statusWith(false));
    });

    expect(await screen.findByText("legacy code editor")).toBeTruthy();
    expect(screen.queryByText("new code editor")).toBeNull();
  });

  it("an SMS template is unaffected by the flag", async () => {
    template.current = { id: "t1", organizationId: "org1", channel: "sms" };
    useProductsStore.getState().setStatus("org1", statusWith(false));
    mount();

    expect(await screen.findByText("sms editor")).toBeTruthy();
  });
});
