"use client";

import { ModeToggle } from "@wraps/ui/components/mode-toggle";
import { Button } from "@wraps/ui/components/ui/button";
import { Separator } from "@wraps/ui/components/ui/separator";
import { SidebarTrigger } from "@wraps/ui/components/ui/sidebar";
import * as React from "react";
import { CommandSearch, SearchTrigger } from "@/components/command-search";
import { getAppUrl } from "@/lib/utils";

export function SiteHeader() {
  const [searchOpen, setSearchOpen] = React.useState(false);

  React.useEffect(() => {
    const down = (e: KeyboardEvent) => {
      if (e.key === "k" && (e.metaKey || e.ctrlKey)) {
        e.preventDefault();
        setSearchOpen((open) => !open);
      }
    };

    document.addEventListener("keydown", down);
    return () => document.removeEventListener("keydown", down);
  }, []);

  return (
    <>
      <header className="flex h-(--header-height) shrink-0 items-center gap-2 border-b transition-all ease-linear group-has-data-[collapsible=icon]/sidebar-wrapper:h-(--header-height)">
        <div className="flex w-full items-center gap-1 px-4 py-3 lg:gap-2 lg:px-6">
          <SidebarTrigger className="-ml-1" />
          <Separator
            className="mx-2 data-[orientation=vertical]:h-4"
            orientation="vertical"
          />
          <div className="max-w-sm flex-1">
            <SearchTrigger onClick={() => setSearchOpen(true)} />
          </div>
          <div className="ml-auto flex items-center gap-2">
            <Button
              className="hidden sm:flex"
              render={
                <a
                  className="dark:text-foreground"
                  href="https://wraps.dev"
                  rel="noopener noreferrer"
                  target="_blank"
                />
              }
              size="sm"
              variant="ghost"
            >
              Wraps
            </Button>
            <Button
              className="hidden sm:flex"
              render={
                <a
                  className="dark:text-foreground"
                  href={getAppUrl("/landing")}
                  rel="noopener noreferrer"
                  target="_blank"
                />
              }
              size="sm"
              variant="ghost"
            >
              Landing Page
            </Button>
            <Button
              className="hidden sm:flex"
              render={
                <a
                  className="dark:text-foreground"
                  href="https://github.com/wraps-team/wraps"
                  rel="noopener noreferrer"
                  target="_blank"
                />
              }
              size="sm"
              variant="ghost"
            >
              GitHub
            </Button>
            <ModeToggle />
          </div>
        </div>
      </header>
      <CommandSearch onOpenChange={setSearchOpen} open={searchOpen} />
    </>
  );
}
