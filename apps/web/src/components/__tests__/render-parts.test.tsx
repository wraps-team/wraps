/**
 * Parts that used to wrap a child now take `render`. A link target must stay a real
 * link: no `type`, no `disabled`, no wrong `role` in the server HTML.
 *
 * @vitest-environment jsdom
 */

import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { Badge } from "@wraps/ui/components/ui/badge";
import {
  Breadcrumb,
  BreadcrumbItem,
  BreadcrumbLink,
  BreadcrumbList,
} from "@wraps/ui/components/ui/breadcrumb";
import { ButtonGroupText } from "@wraps/ui/components/ui/button-group";
import { CardTitle } from "@wraps/ui/components/ui/card";
import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
} from "@wraps/ui/components/ui/input-group";
import {
  SidebarGroupAction as PkgSidebarGroupAction,
  SidebarGroupLabel as PkgSidebarGroupLabel,
  SidebarMenu as PkgSidebarMenu,
  SidebarMenuAction as PkgSidebarMenuAction,
  SidebarMenuButton as PkgSidebarMenuButton,
  SidebarMenuItem as PkgSidebarMenuItem,
  SidebarMenuSub as PkgSidebarMenuSub,
  SidebarMenuSubButton as PkgSidebarMenuSubButton,
  SidebarProvider as PkgSidebarProvider,
  SidebarTrigger as PkgSidebarTrigger,
} from "@wraps/ui/components/ui/sidebar";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@wraps/ui/components/ui/tooltip";
import Link from "next/link";
import type { ReactElement } from "react";
import { renderToString } from "react-dom/server";
import { afterEach, describe, expect, it } from "vitest";
import { Bubble, BubbleContent } from "@/components/ui/bubble";
import { Item } from "@/components/ui/item";
import { Marker } from "@/components/ui/marker";
import { RainbowButton } from "@/components/ui/rainbow-button";
import {
  SidebarGroupAction,
  SidebarGroupLabel,
  SidebarMenu,
  SidebarMenuAction,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarMenuSub,
  SidebarMenuSubButton,
  SidebarProvider,
  SidebarTrigger,
} from "@/components/ui/sidebar";
import { Stepper, StepperItem, StepperTrigger } from "@/components/ui/stepper";

globalThis.matchMedia ??= ((query: string) => ({
  matches: false,
  media: query,
  addEventListener() {
    // no viewport changes in jsdom
  },
  removeEventListener() {
    // no-op
  },
})) as unknown as typeof matchMedia;

afterEach(cleanup);

const TYPE_ATTR = /\stype=/;
const DISABLED_ATTR = /\sdisabled(=|\s|>)/;
const ROLE_BUTTON = /role="button"/;

function tagOf(html: string, tag: string) {
  return html.match(new RegExp(`<${tag}\\b[^>]*id="t"[^>]*>`))?.[0] ?? "";
}

function expectPlainLink(html: string, tag: string) {
  const open = tagOf(html, tag);
  expect(open).not.toBe("");
  expect(open).not.toMatch(TYPE_ATTR);
  expect(open).not.toMatch(DISABLED_ATTR);
  expect(open).not.toMatch(ROLE_BUTTON);
}

const targets: Array<[string, string, ReactElement]> = [
  ["a", "a", <a href="/x" id="t" key="a" />],
  ["next/link", "a", <Link href="/x" id="t" key="l" />],
  ["span", "span", <span id="t" key="s" />],
];

describe("parts with a render prop keep a link a link in server HTML", () => {
  describe.each(targets)("%s target", (_name, tag, target) => {
    it("app sidebar parts", () => {
      const html = renderToString(
        <SidebarProvider>
          <SidebarMenu>
            <SidebarMenuItem>
              <SidebarMenuButton render={target}>Home</SidebarMenuButton>
              <SidebarMenuAction render={target}>x</SidebarMenuAction>
              <SidebarMenuSub>
                <SidebarMenuSubButton render={target}>Sub</SidebarMenuSubButton>
              </SidebarMenuSub>
            </SidebarMenuItem>
          </SidebarMenu>
          <SidebarGroupLabel render={target}>Label</SidebarGroupLabel>
          <SidebarGroupAction render={target}>x</SidebarGroupAction>
        </SidebarProvider>
      );
      for (const open of html.match(
        new RegExp(`<${tag}\\b[^>]*id="t"[^>]*>`, "g")
      ) ?? []) {
        expect(open).not.toMatch(TYPE_ATTR);
        expect(open).not.toMatch(DISABLED_ATTR);
        expect(open).not.toMatch(ROLE_BUTTON);
      }
      expect(html.match(new RegExp(`<${tag}\\b[^>]*id="t"`, "g"))).toHaveLength(
        5
      );
    });

    it("package sidebar parts", () => {
      const html = renderToString(
        <PkgSidebarProvider>
          <PkgSidebarMenu>
            <PkgSidebarMenuItem>
              <PkgSidebarMenuButton render={target}>Home</PkgSidebarMenuButton>
              <PkgSidebarMenuAction render={target}>x</PkgSidebarMenuAction>
              <PkgSidebarMenuSub>
                <PkgSidebarMenuSubButton render={target}>
                  Sub
                </PkgSidebarMenuSubButton>
              </PkgSidebarMenuSub>
            </PkgSidebarMenuItem>
          </PkgSidebarMenu>
          <PkgSidebarGroupLabel render={target}>Label</PkgSidebarGroupLabel>
          <PkgSidebarGroupAction render={target}>x</PkgSidebarGroupAction>
        </PkgSidebarProvider>
      );
      for (const open of html.match(
        new RegExp(`<${tag}\\b[^>]*id="t"[^>]*>`, "g")
      ) ?? []) {
        expect(open).not.toMatch(TYPE_ATTR);
        expect(open).not.toMatch(DISABLED_ATTR);
        expect(open).not.toMatch(ROLE_BUTTON);
      }
      expect(html.match(new RegExp(`<${tag}\\b[^>]*id="t"`, "g"))).toHaveLength(
        5
      );
    });

    it("a menu button with a tooltip", () => {
      const html = renderToString(
        <SidebarProvider>
          <SidebarMenuButton render={target} tooltip="Home">
            Home
          </SidebarMenuButton>
        </SidebarProvider>
      );
      expectPlainLink(html, tag);
    });

    it("badge, breadcrumb, card title, button group text, item, stepper", () => {
      const cases: Array<[string, ReactElement]> = [
        ["badge", <Badge render={target}>x</Badge>],
        [
          "breadcrumb",
          <Breadcrumb>
            <BreadcrumbList>
              <BreadcrumbItem>
                <BreadcrumbLink render={target}>x</BreadcrumbLink>
              </BreadcrumbItem>
            </BreadcrumbList>
          </Breadcrumb>,
        ],
        ["card", <CardTitle render={target}>x</CardTitle>],
        ["button group", <ButtonGroupText render={target}>x</ButtonGroupText>],
        ["item", <Item render={target}>x</Item>],
        [
          "stepper",
          <Stepper>
            <StepperItem step={1}>
              <StepperTrigger render={target}>x</StepperTrigger>
            </StepperItem>
          </Stepper>,
        ],
        ["bubble", <BubbleContent render={target}>x</BubbleContent>],
        ["marker", <Marker render={target}>x</Marker>],
      ];
      for (const [name, element] of cases) {
        const html = renderToString(element);
        expect(tagOf(html, tag), name).not.toBe("");
        expectPlainLink(html, tag);
      }
    });
  });

  it("a stepper trigger that is a plain button keeps type=button", () => {
    const html = renderToString(
      <Stepper>
        <StepperItem step={1}>
          <StepperTrigger id="t">x</StepperTrigger>
        </StepperItem>
      </Stepper>
    );
    expect(tagOf(html, "button")).toMatch(/type="button"/);
  });

  it("a rainbow button defaults to a button and takes a link", () => {
    expect(renderToString(<RainbowButton>x</RainbowButton>)).toMatch(
      /^<button/
    );
    const html = renderToString(
      <RainbowButton render={<a href="/x" id="t" />}>x</RainbowButton>
    );
    expectPlainLink(html, "a");
  });
});

describe("a render target gets the part's props", () => {
  it("merges className, data-slot and the caller's own attributes", () => {
    render(
      <SidebarProvider>
        <SidebarMenuButton
          className="extra"
          isActive
          render={<a className="own" data-testid="link" href="/x" />}
        >
          <span>Home</span>
        </SidebarMenuButton>
      </SidebarProvider>
    );
    const link = screen.getByTestId("link");
    expect(link.tagName).toBe("A");
    expect(link).toHaveAttribute("href", "/x");
    expect(link).toHaveAttribute("data-slot", "sidebar-menu-button");
    expect(link).toHaveAttribute("data-active", "true");
    expect(link.className).toContain("own");
    expect(link.className).toContain("extra");
    expect(link).toHaveTextContent("Home");
  });

  it("a card title can be a heading", () => {
    render(<CardTitle render={<h2 />}>Plan</CardTitle>);
    expect(
      screen.getByRole("heading", { name: "Plan", level: 2 })
    ).toBeVisible();
  });

  it("a click on a sidebar action does not click the row's link", () => {
    let rowClicks = 0;
    let actionClicks = 0;
    render(
      <SidebarProvider>
        <SidebarMenuItem>
          {/* biome-ignore lint/a11y/useKeyWithClickEvents: a row-level click counter */}
          <div onClick={() => rowClicks++}>
            <SidebarMenuAction
              onClick={(event) => {
                event.stopPropagation();
                actionClicks++;
              }}
            >
              act
            </SidebarMenuAction>
          </div>
        </SidebarMenuItem>
      </SidebarProvider>
    );
    fireEvent.click(screen.getByText("act"));
    expect(actionClicks).toBe(1);
    expect(rowClicks).toBe(0);
  });
});

describe("Button wrappers inside a trigger keep type=button", () => {
  it.each([
    ["web SidebarTrigger", SidebarProvider, <SidebarTrigger id="t" key="a" />],
    [
      "package SidebarTrigger",
      PkgSidebarProvider,
      <PkgSidebarTrigger id="t" key="b" />,
    ],
  ])("%s", (_name, Provider, element) => {
    const html = renderToString(
      <Provider>
        <Tooltip>
          <TooltipTrigger render={element}>Open</TooltipTrigger>
          <TooltipContent>tip</TooltipContent>
        </Tooltip>
      </Provider>
    );
    expect(tagOf(html, "button")).toMatch(/type="button"/);
  });

  it("InputGroupButton", () => {
    const html = renderToString(
      <InputGroup>
        <InputGroupAddon>
          <Tooltip>
            <TooltipTrigger render={<InputGroupButton id="t" />}>
              Open
            </TooltipTrigger>
            <TooltipContent>tip</TooltipContent>
          </Tooltip>
        </InputGroupAddon>
      </InputGroup>
    );
    expect(tagOf(html, "button")).toMatch(/type="button"/);
  });
});

describe("Bubble", () => {
  it("still renders a bubble with its content", () => {
    render(
      <Bubble>
        <BubbleContent>hello</BubbleContent>
      </Bubble>
    );
    expect(screen.getByText("hello")).toHaveAttribute(
      "data-slot",
      "bubble-content"
    );
  });
});
