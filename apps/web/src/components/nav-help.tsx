"use client";

import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuTrigger,
} from "@wraps/ui/components/ui/dropdown-menu";
import { BookOpen, Calendar, CircleHelp, Mail } from "lucide-react";
import {
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  useSidebar,
} from "@/components/ui/sidebar";

const CAL_BOOKING_URL = "https://cal.com/wraps/get-started-with-wraps";

export function NavHelp() {
  const { isMobile } = useSidebar();

  return (
    <SidebarMenu>
      <SidebarMenuItem>
        <DropdownMenu>
          <DropdownMenuTrigger
            render={<SidebarMenuButton className="cursor-pointer" />}
          >
            <CircleHelp className="size-4" />
            <span>Need Help?</span>
          </DropdownMenuTrigger>
          <DropdownMenuContent
            align="start"
            className="min-w-56"
            side={isMobile ? "top" : "right"}
            sideOffset={4}
          >
            <DropdownMenuLabel>
              We usually respond in &lt;30 mins
            </DropdownMenuLabel>
            <DropdownMenuGroup>
              <DropdownMenuItem
                className="cursor-pointer"
                render={
                  <a
                    href="https://wraps.dev/docs/quickstart"
                    rel="noopener noreferrer"
                    target="_blank"
                  />
                }
              >
                <BookOpen />
                Quick Start
              </DropdownMenuItem>
              <DropdownMenuItem
                className="cursor-pointer"
                render={<a href="mailto:support@wraps.dev" />}
              >
                <Mail />
                Email support@wraps.dev
              </DropdownMenuItem>
              <DropdownMenuItem
                className="cursor-pointer"
                render={
                  <a
                    href={CAL_BOOKING_URL}
                    rel="noopener noreferrer"
                    target="_blank"
                  />
                }
              >
                <Calendar />
                Book a 15m call
              </DropdownMenuItem>
            </DropdownMenuGroup>
          </DropdownMenuContent>
        </DropdownMenu>
      </SidebarMenuItem>
    </SidebarMenu>
  );
}
