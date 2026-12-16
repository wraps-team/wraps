"use client";

import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@wraps/ui/components/ui/collapsible";
import { Brain, ChevronDown } from "lucide-react";
import { motion, useReducedMotion } from "motion/react";
import {
  createContext,
  type ReactNode,
  useContext,
  useEffect,
  useState,
} from "react";
import { cn } from "@/lib/utils";

type ReasoningContextValue = {
  isOpen: boolean;
  setIsOpen: (open: boolean) => void;
  isStreaming: boolean;
};

const ReasoningContext = createContext<ReasoningContextValue | null>(null);

function useReasoningContext() {
  const context = useContext(ReasoningContext);
  if (!context) {
    throw new Error("Reasoning components must be used within <Reasoning>");
  }
  return context;
}

type ReasoningProps = {
  children: ReactNode;
  className?: string;
  isStreaming?: boolean;
  defaultOpen?: boolean;
};

function Reasoning({
  children,
  className,
  isStreaming = false,
  defaultOpen = false,
}: ReasoningProps) {
  const [isOpen, setIsOpen] = useState(defaultOpen);

  // Auto-open when streaming starts
  useEffect(() => {
    if (isStreaming) {
      setIsOpen(true);
    }
  }, [isStreaming]);

  return (
    <ReasoningContext.Provider value={{ isOpen, setIsOpen, isStreaming }}>
      <Collapsible
        className={cn("w-full", className)}
        onOpenChange={setIsOpen}
        open={isOpen}
      >
        {children}
      </Collapsible>
    </ReasoningContext.Provider>
  );
}

function ReasoningTrigger({ className }: { className?: string }) {
  const { isOpen, isStreaming } = useReasoningContext();
  const shouldReduceMotion = useReducedMotion();

  return (
    <CollapsibleTrigger
      className={cn(
        "flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-xs transition-colors",
        "text-muted-foreground hover:bg-muted/50 hover:text-foreground",
        isOpen && "bg-muted/30",
        className
      )}
    >
      <Brain
        className={cn(
          "h-3.5 w-3.5 shrink-0",
          isStreaming && "animate-pulse text-primary"
        )}
      />
      <span className="flex-1 text-left font-medium">
        {isStreaming ? "Thinking..." : "View reasoning"}
      </span>
      <motion.div
        animate={{ rotate: isOpen ? 180 : 0 }}
        transition={{ duration: shouldReduceMotion ? 0 : 0.2 }}
      >
        <ChevronDown className="h-3.5 w-3.5" />
      </motion.div>
    </CollapsibleTrigger>
  );
}

function ReasoningContent({
  children,
  className,
}: {
  children: ReactNode;
  className?: string;
}) {
  const { isStreaming } = useReasoningContext();

  return (
    <CollapsibleContent className="h-(--collapsible-panel-height) overflow-hidden transition-[height,opacity] duration-200 ease-in-out data-ending-style:h-0 data-starting-style:h-0 data-ending-style:opacity-0 data-starting-style:opacity-0 motion-reduce:transition-none">
      <div
        className={cn(
          "mt-1.5 max-h-48 overflow-y-auto rounded-md border border-border/50 bg-muted/30 p-2.5 text-muted-foreground text-xs leading-relaxed",
          isStreaming && "border-primary/20",
          className
        )}
      >
        <div className="whitespace-pre-wrap">{children}</div>
        {isStreaming && (
          <span className="inline-block h-3 w-0.5 animate-pulse bg-primary" />
        )}
      </div>
    </CollapsibleContent>
  );
}

export { Reasoning, ReasoningTrigger, ReasoningContent };
