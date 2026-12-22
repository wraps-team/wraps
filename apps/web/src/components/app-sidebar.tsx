"use client";

import {
  BookOpen,
  LayoutDashboardIcon,
  Mail,
  MessageSquare,
  Settings,
  Users,
  Workflow,
} from "lucide-react";
import Link from "next/link";
import { useParams, usePathname } from "next/navigation";
import type * as React from "react";
import { Logo } from "@/components/logo";
import { NavHelp } from "@/components/nav-help";
import { isOverviewActive, NavMain } from "@/components/nav-main";
import { NavUser } from "@/components/nav-user";
import { OrganizationSwitcher } from "@/components/organization-switcher";
import { SidebarUpgrade } from "@/components/sidebar-upgrade";
import {
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarHeader,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarRail,
} from "@/components/ui/sidebar";
import { useActiveOrganization } from "@/contexts/organization-context";
import { useProductsStore } from "@/stores/products-store";

export function AppSidebar({ ...props }: React.ComponentProps<typeof Sidebar>) {
  const { activeOrganization } = useActiveOrganization();
  const params = useParams<{ orgSlug?: string }>();
  const pathname = usePathname();
  const orgSlug = activeOrganization?.slug ?? params.orgSlug ?? "";
  const overviewActive = isOverviewActive(pathname, orgSlug);
  const productsStatus = useProductsStore((s) => s.status);
  const planFeatures = productsStatus?.planFeatures;

  const isBillingOnly = productsStatus?.userRole === "billing";

  const emailNavGroup = orgSlug
    ? {
        title: "Email",
        icon: Mail,
        items: [
          ...(isBillingOnly
            ? []
            : [
                { title: "Emails", url: `/${orgSlug}/emails` },
                { title: "Domains", url: `/${orgSlug}/emails/domains` },
                { title: "Inbound", url: `/${orgSlug}/emails/inbound` },
                { title: "Broadcast", url: `/${orgSlug}/emails/broadcasts` },
                { title: "Templates", url: `/${orgSlug}/emails/templates` },
                { title: "Brand Kits", url: `/${orgSlug}/emails/brand-kits` },
              ]),
        ],
      }
    : null;

  const smsNavGroup = orgSlug
    ? {
        title: "SMS",
        icon: MessageSquare,
        items: [
          ...(isBillingOnly
            ? []
            : [{ title: "Messages", url: `/${orgSlug}/sms` }]),
          { title: "Analytics", url: `/${orgSlug}/sms/analytics` },
        ],
      }
    : null;

  const audienceNavGroup =
    orgSlug && !isBillingOnly
      ? {
          title: "Audience",
          icon: Users,
          items: [
            { title: "Contacts", url: `/${orgSlug}/contacts` },
            { title: "Events", url: `/${orgSlug}/events` },
            { title: "Topics", url: `/${orgSlug}/topics` },
            { title: "Segments", url: `/${orgSlug}/segments` },
          ],
        }
      : null;

  // Automations navigation - Workflows requires the workflows plan feature;
  // Agents is visible on every plan.
  const automationsNavGroup =
    orgSlug && !isBillingOnly
      ? {
          title: "Automations",
          icon: Workflow,
          items: [
            ...(planFeatures?.workflows
              ? [{ title: "Workflows", url: `/${orgSlug}/automations` }]
              : []),
            { title: "Agents", url: `/${orgSlug}/automations/agents` },
          ],
        }
      : null;

  // Settings navigation
  const settingsNavGroup = orgSlug
    ? {
        title: "Settings",
        icon: Settings,
        items: [
          {
            title: "General",
            url: `/${orgSlug}/settings`,
          },
          {
            title: "Sender Defaults",
            url: `/${orgSlug}/settings/sender-defaults`,
          },
          {
            title: "AWS Accounts",
            url: `/${orgSlug}/settings/aws-accounts`,
          },
          {
            title: "API Keys",
            url: `/${orgSlug}/settings/api-keys`,
          },
          {
            title: "Members",
            url: `/${orgSlug}/settings/members`,
          },
          {
            title: "SSO",
            url: `/${orgSlug}/settings/sso`,
          },
          {
            title: "Audit Logs",
            url: `/${orgSlug}/settings/audit-logs`,
          },
          {
            title: "Billing",
            url: `/${orgSlug}/settings/billing`,
          },
        ],
      }
    : null;

  const orgScopedNavGroups = [
    audienceNavGroup,
    emailNavGroup,
    smsNavGroup,
    automationsNavGroup,
    settingsNavGroup,
  ].filter((g): g is NonNullable<typeof g> => g !== null);

  return (
    <Sidebar collapsible="icon" {...props}>
      <SidebarHeader>
        <SidebarMenu>
          <SidebarMenuItem>
            <SidebarMenuButton
              render={<Link href={orgSlug ? `/${orgSlug}` : "/"} />}
              size="lg"
            >
              <Logo className="rounded-sm" size={32} />
            </SidebarMenuButton>
          </SidebarMenuItem>
        </SidebarMenu>
        <OrganizationSwitcher />
        <SidebarMenu>
          <SidebarMenuItem>
            <SidebarMenuButton
              isActive={overviewActive}
              render={
                <Link
                  aria-current={overviewActive ? "page" : undefined}
                  href={`/${orgSlug}`}
                />
              }
            >
              <LayoutDashboardIcon className="h-4 w-4" />
              <span>Overview</span>
            </SidebarMenuButton>
          </SidebarMenuItem>
        </SidebarMenu>
      </SidebarHeader>
      <SidebarContent>
        <NavMain items={orgScopedNavGroups} />
      </SidebarContent>
      <SidebarFooter>
        <SidebarUpgrade />
        <SidebarMenu>
          <SidebarMenuItem>
            <SidebarMenuButton
              render={
                <a
                  href="https://wraps.dev/docs"
                  rel="noopener noreferrer"
                  target="_blank"
                />
              }
            >
              <BookOpen className="size-4" />
              <span>Docs</span>
            </SidebarMenuButton>
          </SidebarMenuItem>
        </SidebarMenu>
        <NavHelp />
        <NavUser />
      </SidebarFooter>
      <SidebarRail />
    </Sidebar>
  );
}
