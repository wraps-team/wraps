"use client";

import { Button } from "@wraps/ui/components/ui/button";
import {
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from "@wraps/ui/components/ui/tabs";
import { CheckIcon, CopyIcon } from "lucide-react";
import { type ComponentProps, type HTMLAttributes, useState } from "react";
import { cn } from "@/lib/utils";

export type SnippetProps = Omit<ComponentProps<typeof Tabs>, "variant"> & {
  /** "card" raises the snippet onto the page's card surface (bg-card,
   * border, always-visible copy button, monospace body) instead of the
   * default flat/secondary look. */
  variant?: "default" | "card";
};

export const Snippet = ({
  className,
  variant = "default",
  ...props
}: SnippetProps) => (
  <Tabs
    className={cn(
      "group w-full gap-0 overflow-hidden rounded-md border",
      className
    )}
    data-variant={variant}
    {...props}
  />
);

export type SnippetHeaderProps = HTMLAttributes<HTMLDivElement>;

export const SnippetHeader = ({ className, ...props }: SnippetHeaderProps) => (
  <div
    className={cn(
      "flex flex-row items-center justify-between border-b bg-secondary p-1",
      "group-data-[variant=card]:bg-card",
      className
    )}
    {...props}
  />
);

export type SnippetCopyButtonProps = ComponentProps<typeof Button> & {
  value: string;
  onCopy?: () => void;
  onError?: (error: Error) => void;
  timeout?: number;
};

export const SnippetCopyButton = ({
  value,
  onCopy,
  onError,
  timeout = 2000,
  children,
  ...props
}: SnippetCopyButtonProps) => {
  const [isCopied, setIsCopied] = useState(false);

  const copyToClipboard = () => {
    if (
      typeof window === "undefined" ||
      !navigator.clipboard.writeText ||
      !value
    ) {
      return;
    }

    navigator.clipboard.writeText(value).then(() => {
      setIsCopied(true);
      onCopy?.();

      setTimeout(() => setIsCopied(false), timeout);
    }, onError);
  };

  const icon = isCopied ? <CheckIcon size={14} /> : <CopyIcon size={14} />;

  return (
    <Button
      className={cn(
        "opacity-0 transition-opacity group-hover:opacity-100",
        "group-data-[variant=card]:opacity-100"
      )}
      onClick={copyToClipboard}
      size="icon"
      variant="ghost"
      {...props}
    >
      {children ?? icon}
    </Button>
  );
};

export type SnippetTabsListProps = ComponentProps<typeof TabsList>;

export const SnippetTabsList = ({
  className,
  ...props
}: SnippetTabsListProps) => (
  <TabsList
    className={cn("group-data-[variant=card]:bg-transparent", className)}
    {...props}
  />
);

export type SnippetTabsTriggerProps = ComponentProps<typeof TabsTrigger>;

export const SnippetTabsTrigger = ({
  className,
  ...props
}: SnippetTabsTriggerProps) => (
  <TabsTrigger className={cn("gap-1.5", className)} {...props} />
);

export type SnippetTabsContentProps = ComponentProps<typeof TabsContent>;

export const SnippetTabsContent = ({
  className,
  children,
  ...props
}: SnippetTabsContentProps) => (
  <TabsContent
    className={cn(
      "mt-0 bg-background p-4 text-sm",
      "group-data-[variant=card]:bg-card group-data-[variant=card]:font-mono group-data-[variant=card]:text-foreground",
      className
    )}
    {...props}
    render={<pre className="truncate" />}
  >
    {children}
  </TabsContent>
);
