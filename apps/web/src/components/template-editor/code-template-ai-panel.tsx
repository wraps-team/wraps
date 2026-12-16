"use client";

import { useChat } from "@ai-sdk/react";
import { useThrottler } from "@tanstack/react-pacer";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@wraps/ui/components/ui/dropdown-menu";
import { Textarea } from "@wraps/ui/components/ui/textarea";
import { DefaultChatTransport, type UIMessage } from "ai";
import {
  AlertTriangle,
  Check,
  Heart,
  Loader2,
  MessageSquarePlus,
  Palette,
  RefreshCw,
  Send,
  Sparkles,
  Square,
  Wand2,
  X,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { AssistantConversation } from "@/components/ui/assistant-conversation";
import { Button } from "@/components/ui/button";
import { Markdown } from "@/components/ui/markdown";
import { getAiUsageQueryKey, useAiUsage } from "@/hooks/use-ai-usage";
import { useAutoResizeTextarea } from "@/hooks/use-auto-resize-textarea";
import { useBrandKits } from "@/hooks/use-brand-kit-queries";
import { templateKeys } from "@/hooks/use-template-queries";
import { extractTsxCode } from "@/lib/ai/extract-tsx-code";
import { type CompileResult, compileTemplate } from "@/lib/compile-template";
import type { SaveSourceConflict } from "@/lib/save-source-payload";
import { cn } from "@/lib/utils";
import { useTemplateStore } from "@/stores/template-store";
import { AIAttachmentChips } from "./ai-attachment-chips";
import {
  AIImageUrlPopover,
  type ImageAttachment,
} from "./ai-image-url-popover";
import { showSaveConflictToast } from "./save-conflict-toast";

/** "ok" when saved; anything else leaves the AI's code applicable. */
export type AIApplyOutcome =
  | { kind: "ok" }
  | { kind: "error" }
  | ({ kind: "conflict" } & SaveSourceConflict);

/** Generated code and the sourceHash of the template it was generated against. */
type Proposal = { source: string; hash: string | null };

type CodeTemplateAIPanelProps = {
  orgSlug: string;
  templateId: string;
  aiConversationId: string | null;
  /**
   * The template's source and the `ifMatch` that describes it (its
   * sourceHash, or the expect-empty value when it has none), from one snapshot.
   */
  currentSource: string;
  currentHash: string | null;
  /** Save `source` only if the stored template still has hash `ifMatch`. */
  onApply: (
    source: string,
    compiled: CompileResult,
    ifMatch: string | null
  ) => Promise<AIApplyOutcome>;
  /** Refetch the template, for the conflict toast's Load latest. */
  onLoadLatest: () => void;
};

const QUICK_PROMPTS = [
  { label: "Welcome Email", prompt: "Create a welcome email for new users" },
  {
    label: "Password Reset",
    prompt: "Create a password reset email with a reset button",
  },
  {
    label: "Newsletter",
    prompt: "Create a newsletter template with multiple sections",
  },
  {
    label: "Order Confirmation",
    prompt: "Create an order confirmation email with order details",
  },
  { label: "Promotional", prompt: "Create a promotional email for a sale" },
];

const FAVORITE_PROMPTS_KEY = "wraps:ai:code:favorite-prompts";

type FavoritePrompt = {
  id: string;
  label: string;
  prompt: string;
};

/** The TSX in the last message, if that message is the assistant's. */
function latestAssistantCode(messages: UIMessage[]): string | null {
  const lastMessage = messages.at(-1);
  if (lastMessage?.role !== "assistant") {
    return null;
  }
  const textContent = lastMessage.parts
    .filter(
      (part): part is { type: "text"; text: string } => part.type === "text"
    )
    .map((part) => part.text)
    .join("");
  return extractTsxCode(textContent);
}

function useFavoritePrompts() {
  const [favorites, setFavorites] = useState<FavoritePrompt[]>([]);

  useEffect(() => {
    try {
      const stored = localStorage.getItem(FAVORITE_PROMPTS_KEY);
      if (stored) {
        setFavorites(JSON.parse(stored));
      }
    } catch {
      // Ignore parse errors
    }
  }, []);

  const saveFavorite = useCallback((prompt: string) => {
    const newFavorite: FavoritePrompt = {
      id: Date.now().toString(),
      label: prompt.slice(0, 30) + (prompt.length > 30 ? "..." : ""),
      prompt,
    };
    setFavorites((prev) => {
      const updated = [...prev, newFavorite];
      localStorage.setItem(FAVORITE_PROMPTS_KEY, JSON.stringify(updated));
      return updated;
    });
    toast.success("Prompt saved to favorites");
    return newFavorite;
  }, []);

  const removeFavorite = useCallback((id: string) => {
    setFavorites((prev) => {
      const updated = prev.filter((f) => f.id !== id);
      localStorage.setItem(FAVORITE_PROMPTS_KEY, JSON.stringify(updated));
      return updated;
    });
  }, []);

  return { favorites, saveFavorite, removeFavorite };
}

// Extract TSX code from AI response (from ```tsx code block or raw code)
export function CodeTemplateAIPanel({
  orgSlug,
  templateId,
  aiConversationId,
  currentSource,
  currentHash,
  onApply,
  onLoadLatest,
}: CodeTemplateAIPanelProps) {
  const [input, setInput] = useState("");
  const [imageAttachment, setImageAttachment] =
    useState<ImageAttachment | null>(null);
  const [pending, setPending] = useState<Proposal | null>(null);
  const pendingSource = pending?.source ?? null;
  const [isCompiling, setIsCompiling] = useState(false);
  const [autoFixAttempted, setAutoFixAttempted] = useState(false);
  const lastAppliedSourceRef = useRef<string | null>(currentSource);
  // The source and hash the panel would send now, from one snapshot.
  const currentBaseRef = useRef({ source: currentSource, hash: currentHash });
  currentBaseRef.current = { source: currentSource, hash: currentHash };
  // The snapshot the last request from this mount sent as `existingSource`. A
  // response is pinned to its hash; with none (a reloaded conversation) there
  // is nothing to pin to, so no Apply card.
  const requestBaseRef = useRef<{
    source: string;
    hash: string | null;
  } | null>(null);
  // Builds every request's body, so the source the AI is given and the hash
  // its answer is applied with come from the same snapshot.
  const pinRequestBody = useCallback(() => {
    const sent = currentBaseRef.current;
    requestBaseRef.current = sent;
    return { existingSource: sent.source || undefined };
  }, []);
  // The hash of the proposal an auto-fix replaces; the fix is applied with it.
  const autoFixHashRef = useRef<string | null>(null);
  // False once the panel unmounts (a switch to the code tab)
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const [hasShownWarningToast, setHasShownWarningToast] = useState(false);
  const [isFocused, setIsFocused] = useState(false);
  const { textareaRef, adjustHeight } = useAutoResizeTextarea({
    minHeight: 44,
    maxHeight: 360,
  });
  const queryClient = useQueryClient();

  // Track current conversationId — loaded from API or set after first message
  const [conversationId, setConversationId] = useState<string | null>(
    aiConversationId
  );

  // Sync conversationId when template cache updates (e.g. after first AI message)
  useEffect(() => {
    if (aiConversationId) {
      setConversationId(aiConversationId);
    }
  }, [aiConversationId]);

  // Load saved conversation messages
  const { data: savedConversation } = useQuery<{
    conversationId?: string;
    messages: UIMessage[];
  }>({
    queryKey: templateKeys.conversation(orgSlug, templateId),
    queryFn: async () => {
      const resp = await fetch(
        `/api/${orgSlug}/emails/templates/${templateId}/conversation`
      );
      if (!resp.ok) {
        return { messages: [] };
      }
      return resp.json();
    },
    enabled: !!aiConversationId,
    staleTime: 60_000,
  });

  // Fetch AI usage
  const { data: aiUsage, refetch: refetchUsage } = useAiUsage(orgSlug);

  // Favorite prompts
  const { favorites, saveFavorite, removeFavorite } = useFavoritePrompts();

  const { selectedBrandKitId } = useTemplateStore((state) => state.localState);
  const { setSelectedBrandKitId: setStoreKitId } = useTemplateStore(
    (state) => state.actions
  );
  const { data: brandKits } = useBrandKits(orgSlug);

  // Persist brand kit to template when changed
  const prevBrandKitRef = useRef<string | null>(selectedBrandKitId);
  const setSelectedBrandKitId = useCallback(
    (id: string | null) => {
      const prevId = prevBrandKitRef.current;
      prevBrandKitRef.current = id;
      setStoreKitId(id);
      fetch(`/api/${orgSlug}/emails/templates/${templateId}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ brandKitId: id === "none" ? null : id }),
      }).catch((err) => {
        // Revert to previous value on failure
        prevBrandKitRef.current = prevId;
        setStoreKitId(prevId);
        toast.error("Failed to save brand kit selection", {
          description: err instanceof Error ? err.message : undefined,
        });
      });
    },
    [setStoreKitId, orgSlug, templateId]
  );

  const selectedBrandKit = useMemo(() => {
    if (!brandKits?.length || selectedBrandKitId === "none") {
      return null;
    }
    if (selectedBrandKitId) {
      return brandKits.find((kit) => kit.id === selectedBrandKitId) ?? null;
    }
    // Default: return default brand kit or first one
    return brandKits.find((kit) => kit.isDefault) ?? brandKits[0];
  }, [brandKits, selectedBrandKitId]);

  // Use the AI SDK's useChat hook
  const {
    messages,
    setMessages,
    sendMessage,
    status,
    stop,
    regenerate,
    error,
  } = useChat({
    transport: new DefaultChatTransport({
      api: `/api/${orgSlug}/emails/templates/ai/generate-code`,
      body: {
        templateId,
        conversationId: conversationId ?? undefined,
        brandKitId: selectedBrandKit?.id,
        imageUrl: imageAttachment?.url,
        imageBase64: imageAttachment?.base64,
        imageMediaType: imageAttachment?.base64
          ? imageAttachment.contentType
          : undefined,
      },
    }),
    onError: (error) => {
      if (error.message?.includes("limit reached")) {
        toast.error("AI message limit reached", {
          description: "Upgrade your plan for more AI messages.",
        });
        refetchUsage();
      } else {
        toast.error("Failed to generate content", {
          description: error.message,
        });
      }
    },
    onFinish: () => {
      queryClient.invalidateQueries({ queryKey: getAiUsageQueryKey(orgSlug) });
      // Refresh template cache so aiConversationId is picked up
      queryClient.invalidateQueries({
        queryKey: templateKeys.detail(orgSlug, templateId),
      });
    },
  });

  // Hydrate chat with saved messages once loaded
  const hydratedRef = useRef(false);
  useEffect(() => {
    if (
      savedConversation?.messages?.length &&
      !hydratedRef.current &&
      messages.length === 0
    ) {
      setMessages(savedConversation.messages);
      if (savedConversation.conversationId) {
        setConversationId(savedConversation.conversationId);
      }
      hydratedRef.current = true;
    }
  }, [savedConversation, messages.length, setMessages]);

  const isLoading = status === "streaming" || status === "submitted";

  // Throttle AI requests
  const sendMessageThrottler = useThrottler(
    (text: string) => {
      sendMessage({ text }, { body: pinRequestBody() });
    },
    { wait: 5000, leading: true, trailing: false }
  );

  // Show warning toast
  useEffect(() => {
    if (aiUsage?.warning && !hasShownWarningToast) {
      toast.warning("AI Usage Warning", {
        description: aiUsage.warning,
        duration: 6000,
      });
      setHasShownWarningToast(true);
    }
  }, [aiUsage?.warning, hasShownWarningToast]);

  // Save a proposal with `ifMatch` (its own hash unless given). Resolves true
  // when saved. On a conflict the proposal stays applicable and the toast
  // offers Overwrite (with the newer hash) or Load latest (drops it).
  const applyProposal = useCallback(
    async (
      proposal: Proposal,
      compiled: CompileResult,
      ifMatch: string | null = proposal.hash
    ): Promise<boolean> => {
      // Set before awaiting so a re-run of the extraction effect can't apply twice
      lastAppliedSourceRef.current = proposal.source;
      const outcome = await onApply(proposal.source, compiled, ifMatch);
      if (outcome.kind === "ok") {
        setPending(null);
        return true;
      }
      // Not saved: keep the code so the person can apply it again
      lastAppliedSourceRef.current = null;
      setPending(proposal);
      if (outcome.kind === "conflict") {
        showSaveConflictToast(outcome, {
          templateId,
          // Resolved after a switch to the code tab: Load latest remounts it
          subject: mountedRef.current ? "ai" : "ai-from-code-tab",
          onOverwrite: () => {
            applyProposalRef.current(proposal, compiled, outcome.sourceHash);
          },
          onLoadLatest: () => {
            lastAppliedSourceRef.current = proposal.source;
            setPending(null);
            onLoadLatest();
          },
        });
      }
      return false;
    },
    [onApply, onLoadLatest, templateId]
  );
  // The toast outlives the render that created it; it calls the latest one
  const applyProposalRef = useRef(applyProposal);
  applyProposalRef.current = applyProposal;

  // Extract TSX from the latest assistant message
  // If auto-fix was attempted, try compiling automatically
  useEffect(() => {
    if (isLoading) {
      return;
    }
    const code = latestAssistantCode(messages);
    if (!code || code === lastAppliedSourceRef.current) {
      return;
    }
    if (autoFixAttempted) {
      // Auto-fix response — try compiling directly
      const proposal = { source: code, hash: autoFixHashRef.current };
      setIsCompiling(true);
      compileTemplate(code)
        .then(async (compiled) => {
          const saved = await applyProposal(proposal, compiled);
          setAutoFixAttempted(false);
          if (saved) {
            toast.success("AI fixed the code successfully");
          }
        })
        .catch((err) => {
          // Auto-fix failed too — show error, let user decide
          setPending(proposal);
          setAutoFixAttempted(false);
          const msg = err instanceof Error ? err.message : "Compilation failed";
          toast.error("Auto-fix failed to compile", {
            description: msg,
          });
        })
        .finally(() => setIsCompiling(false));
      return;
    }
    const sent = requestBaseRef.current;
    if (!sent) {
      // Not a response to a request from this mount: its base is unknown
      lastAppliedSourceRef.current = code;
      return;
    }
    // A re-run for the same code keeps the hash it was pinned to
    setPending((current) =>
      current?.source === code ? current : { source: code, hash: sent.hash }
    );
  }, [messages, isLoading, autoFixAttempted, applyProposal]);

  // Apply: compile first, then call onApply. On failure, ask AI to fix (once).
  const handleApply = useCallback(async () => {
    if (!pending) {
      return;
    }

    setIsCompiling(true);
    try {
      const compiled = await compileTemplate(pending.source);
      await applyProposal(pending, compiled);
      setAutoFixAttempted(false);
    } catch (error) {
      const message =
        error instanceof Error ? error.message : "Compilation failed";

      if (autoFixAttempted) {
        toast.error("Failed to compile generated code", {
          description: message,
        });
      } else {
        // Ask the AI to fix the compilation error (one attempt)
        setAutoFixAttempted(true);
        autoFixHashRef.current = pending.hash;
        setPending(null);
        toast.info("Compilation failed — asking AI to fix it...");
        sendMessage(
          {
            text: `The code you generated failed to compile with this error:\n\n${message}\n\nPlease fix the code and output the complete corrected TSX file.`,
          },
          { body: pinRequestBody() }
        );
      }
    } finally {
      setIsCompiling(false);
    }
  }, [pending, applyProposal, autoFixAttempted, sendMessage, pinRequestBody]);

  const handleReject = useCallback(() => {
    setPending(null);
  }, []);

  const handleSendMessage = useCallback(
    (text: string) => {
      if (!text.trim() || isLoading) {
        return;
      }
      sendMessageThrottler.maybeExecute(text.trim());
      setInput("");
      setImageAttachment(null);
      adjustHeight(true);
    },
    [isLoading, sendMessageThrottler, adjustHeight]
  );

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      handleSendMessage(input);
    }
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    handleSendMessage(input);
  };

  return (
    <div className="flex h-full min-h-0 flex-col bg-background">
      {/* Header */}
      <div className="flex items-center justify-between border-b bg-muted/30 px-3 py-2">
        <div className="flex items-center gap-2 text-muted-foreground text-sm">
          <Sparkles className="h-4 w-4 text-primary" />
          <span className="font-medium">AI Code Assistant</span>
          {aiUsage && aiUsage.limit !== -1 && (
            <span className="text-muted-foreground text-xs">
              ({aiUsage.current}/{aiUsage.limit})
            </span>
          )}
        </div>
        <div className="flex items-center gap-0.5">
          {messages.length > 0 && !isLoading && (
            <Button
              onClick={async () => {
                // Snapshot current state for rollback
                const prevMessages = [...messages];
                const prevConversationId = conversationId;
                const prevPending = pending;

                // Optimistically clear UI
                setMessages([]);
                setPending(null);
                setConversationId(null);
                setAutoFixAttempted(false);
                lastAppliedSourceRef.current = null;
                requestBaseRef.current = null;
                hydratedRef.current = false;
                queryClient.setQueryData(
                  templateKeys.conversation(orgSlug, templateId),
                  { messages: [] }
                );

                try {
                  const resp = await fetch(
                    `/api/${orgSlug}/emails/templates/${templateId}/conversation`,
                    { method: "DELETE" }
                  );
                  if (!resp.ok) {
                    throw new Error("Delete failed");
                  }
                  queryClient.invalidateQueries({
                    queryKey: templateKeys.detail(orgSlug, templateId),
                  });
                } catch {
                  // Restore previous state on failure
                  setMessages(prevMessages);
                  setConversationId(prevConversationId);
                  setPending(prevPending);
                  queryClient.invalidateQueries({
                    queryKey: templateKeys.conversation(orgSlug, templateId),
                  });
                  toast.error("Failed to clear conversation");
                }
              }}
              size="icon-sm"
              title="New chat"
              variant="ghost"
            >
              <MessageSquarePlus className="h-3.5 w-3.5" />
            </Button>
          )}
          {isLoading && (
            <Button
              onClick={stop}
              size="icon-sm"
              title="Stop generating"
              variant="ghost"
            >
              <Square className="h-3.5 w-3.5" />
            </Button>
          )}
        </div>
      </div>

      {/* Usage Warning */}
      {aiUsage?.warning && (
        <div className="flex items-center gap-2 border-b bg-warning/15 px-3 py-2 text-warning">
          <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
          <p className="text-xs">{aiUsage.warning}</p>
        </div>
      )}

      {/* Messages */}
      <AssistantConversation
        className="min-h-0 flex-1"
        emptyState={
          aiUsage && aiUsage.remaining === 0 && messages.length === 0 ? (
            <div className="flex flex-col items-center justify-center py-8 text-center">
              <div className="mx-auto mb-3 flex h-12 w-12 items-center justify-center rounded-full bg-warning/15">
                <AlertTriangle className="h-6 w-6 text-warning" />
              </div>
              <h4 className="mb-1 font-medium text-sm">
                Monthly Limit Reached
              </h4>
              <p className="mb-4 max-w-[200px] text-muted-foreground text-xs">
                You've used all {aiUsage.limit} AI messages this month. Upgrade
                your plan for more AI assistance.
              </p>
              <Button
                className="h-8"
                render={<a href={`/${orgSlug}/settings/billing`} />}
                size="sm"
              >
                Upgrade Plan
              </Button>
            </div>
          ) : (
            <div className="space-y-3">
              <div className="py-4 text-center">
                <div className="mx-auto mb-2 flex h-10 w-10 items-center justify-center rounded-full bg-primary/10">
                  <Wand2 className="h-5 w-5 text-primary" />
                </div>
                <h4 className="mb-1 font-medium text-sm">AI Code Assistant</h4>
                <p className="text-muted-foreground text-xs">
                  Describe your email to generate React Email TSX
                </p>
              </div>

              <div className="space-y-2">
                <p className="px-1 font-medium text-muted-foreground text-xs">
                  Quick prompts
                </p>
                <div className="flex flex-wrap gap-1.5">
                  {QUICK_PROMPTS.map((qp) => (
                    <Button
                      className="h-7"
                      key={qp.label}
                      onClick={() => handleSendMessage(qp.prompt)}
                      size="sm"
                      variant="outline"
                    >
                      {qp.label}
                    </Button>
                  ))}
                </div>
              </div>

              {favorites.length > 0 && (
                <div className="space-y-2">
                  <p className="flex items-center gap-1 px-1 font-medium text-muted-foreground text-xs">
                    <Heart className="h-3 w-3" />
                    Your favorites
                  </p>
                  <div className="flex flex-wrap gap-1.5">
                    {favorites.map((fav) => (
                      <div className="group relative" key={fav.id}>
                        <Button
                          className="h-7"
                          onClick={() => handleSendMessage(fav.prompt)}
                          size="sm"
                          variant="secondary"
                        >
                          {fav.label}
                        </Button>
                        <button
                          aria-label="Remove from favorites"
                          className="absolute right-1 top-1/2 -translate-y-1/2 rounded-sm p-0.5 opacity-0 transition-opacity hover:bg-muted group-hover:opacity-100"
                          onClick={(e) => {
                            e.stopPropagation();
                            removeFavorite(fav.id);
                          }}
                          type="button"
                        >
                          <X className="h-3 w-3 text-muted-foreground" />
                        </button>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>
          )
        }
        isLoading={isLoading}
        loadingLabel="Generating your email code..."
        messages={messages}
        renderAssistantText={(text, isStreaming) => (
          <AssistantCodeMessage content={text} isStreaming={isStreaming} />
        )}
      />

      {/* Error */}
      {error && (
        <div className="border-t bg-destructive/10 px-3 py-2">
          <p className="text-destructive text-xs">{error.message}</p>
          <Button
            className="mt-1.5 h-7"
            onClick={() => regenerate({ body: pinRequestBody() })}
            size="sm"
            variant="outline"
          >
            <RefreshCw className="mr-1.5 h-3 w-3" />
            Retry
          </Button>
        </div>
      )}

      {/* Pending Content Actions */}
      {pendingSource && !isLoading && !error && (
        <div className="border-t bg-muted/50 px-3 py-2">
          <p className="mb-1.5 font-medium text-xs">
            Apply generated template?
          </p>
          <div className="flex gap-1.5">
            <Button
              className="h-7 flex-1"
              disabled={isCompiling}
              onClick={handleApply}
              size="sm"
            >
              {isCompiling ? (
                <Loader2 className="mr-1 h-3 w-3 animate-spin" />
              ) : (
                <Check className="mr-1 h-3 w-3" />
              )}
              Apply
            </Button>
            <Button
              className="h-7 flex-1"
              disabled={isCompiling}
              onClick={handleReject}
              size="sm"
              variant="outline"
            >
              <X className="mr-1 h-3 w-3" />
              Discard
            </Button>
          </div>
        </div>
      )}

      {/* Input */}
      <form className="border-t p-3" onSubmit={handleSubmit}>
        <div
          className={cn(
            "relative flex flex-col rounded-xl transition-all duration-200",
            "ring-1 ring-foreground/10",
            isFocused && "ring-foreground/20"
          )}
        >
          <div>
            <Textarea
              className="w-full resize-none overflow-y-auto px-3 py-2.5 text-xs leading-relaxed [field-sizing:normal]"
              disabled={isLoading || aiUsage?.remaining === 0}
              onBlur={() => setIsFocused(false)}
              onChange={(e) => {
                setInput(e.target.value);
                adjustHeight();
              }}
              onFocus={() => setIsFocused(true)}
              onKeyDown={handleKeyDown}
              placeholder={
                aiUsage?.remaining === 0
                  ? "Message limit reached"
                  : "Describe your email..."
              }
              ref={textareaRef}
              value={input}
              variant="seamless"
            />
          </div>

          <div className="flex min-h-10 items-center gap-1.5 rounded-b-xl bg-foreground/5 px-2.5 py-1.5">
            <AIImageUrlPopover
              disabled={
                !!imageAttachment || isLoading || aiUsage?.remaining === 0
              }
              onAttach={setImageAttachment}
              orgSlug={orgSlug}
            />
            <DropdownMenu>
              <DropdownMenuTrigger
                render={
                  <Button
                    aria-label="Brand kit"
                    className="h-7 w-7"
                    size="icon"
                    title="Brand kit"
                    type="button"
                    variant="ghost"
                  />
                }
              >
                {selectedBrandKit ? (
                  <div
                    className="h-3.5 w-3.5 rounded-full border"
                    style={{
                      backgroundColor:
                        selectedBrandKit.primaryColor ?? undefined,
                    }}
                  />
                ) : (
                  <Palette className="h-3.5 w-3.5" />
                )}
              </DropdownMenuTrigger>
              <DropdownMenuContent align="start" side="top">
                <DropdownMenuItem
                  onSelect={() => {
                    setSelectedBrandKitId("none");
                  }}
                >
                  <Palette className="mr-2 h-3.5 w-3.5 text-muted-foreground" />
                  None
                  {selectedBrandKitId === "none" && (
                    <Check className="ml-auto h-3.5 w-3.5" />
                  )}
                </DropdownMenuItem>
                {brandKits?.map((kit) => (
                  <DropdownMenuItem
                    key={kit.id}
                    onSelect={() => {
                      setSelectedBrandKitId(kit.id);
                    }}
                  >
                    <div
                      className="mr-2 h-3.5 w-3.5 rounded-full border"
                      style={{
                        backgroundColor: kit.primaryColor ?? "#5046e5",
                      }}
                    />
                    <span className="truncate">{kit.name}</span>
                    {selectedBrandKitId === kit.id && (
                      <Check className="ml-auto h-3.5 w-3.5" />
                    )}
                  </DropdownMenuItem>
                ))}
              </DropdownMenuContent>
            </DropdownMenu>
            <AIAttachmentChips
              imageAttachment={imageAttachment}
              onRemoveBrandKit={() => setSelectedBrandKitId("none")}
              onRemoveImage={() => setImageAttachment(null)}
              selectedBrandKit={
                selectedBrandKit
                  ? {
                      name: selectedBrandKit.companyName || "Brand Kit",
                      primaryColor: selectedBrandKit.primaryColor,
                    }
                  : null
              }
            />
            <div className="flex-1" />
            {messages.length > 0 && !isLoading && (
              <Button
                aria-label="Regenerate"
                className="h-7 w-7"
                disabled={aiUsage?.remaining === 0}
                onClick={() => regenerate({ body: pinRequestBody() })}
                size="icon"
                title="Regenerate"
                type="button"
                variant="ghost"
              >
                <RefreshCw className="h-3.5 w-3.5" />
              </Button>
            )}
            {input.trim().length > 10 && (
              <Button
                aria-label="Save to favorites"
                className="h-7 w-7"
                onClick={() => saveFavorite(input.trim())}
                size="icon"
                title="Save to favorites"
                type="button"
                variant="ghost"
              >
                <Heart className="h-3.5 w-3.5" />
              </Button>
            )}
            <Button
              aria-label="Send message"
              className="h-7 w-7"
              disabled={!input.trim() || isLoading || aiUsage?.remaining === 0}
              size="icon"
              type="submit"
              variant={input.trim() && !isLoading ? "default" : "ghost"}
            >
              {isLoading ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Send className="h-3.5 w-3.5" />
              )}
            </Button>
          </div>
        </div>
      </form>
    </div>
  );
}

// Render assistant messages, collapsing TSX code blocks
function AssistantCodeMessage({
  content,
  isStreaming,
}: {
  content: string;
  isStreaming?: boolean;
}) {
  const parts = content.split(/(```(?:tsx|typescript|ts)?[\s\S]*?```)/g);
  const hasCodeBlock = parts.some((p) => p.startsWith("```"));
  let lastCodeIdx = -1;
  for (let i = parts.length - 1; i >= 0; i--) {
    if (parts[i].startsWith("```")) {
      lastCodeIdx = i;
      break;
    }
  }
  const hasTextAfterCode =
    hasCodeBlock &&
    lastCodeIdx >= 0 &&
    parts.slice(lastCodeIdx + 1).some((p) => p.trim().length > 0);

  return (
    <div className="space-y-2">
      {parts.map((part, index) => {
        if (part.startsWith("```")) {
          return (
            <div
              className="rounded bg-background/50 px-2 py-1 text-muted-foreground text-xs"
              key={`${index}-${part.slice(0, 20)}`}
            >
              [TSX code generated]
            </div>
          );
        }
        const trimmed = part.trim();
        return trimmed ? (
          <Markdown key={`${index}-${trimmed.slice(0, 20)}`}>
            {trimmed}
          </Markdown>
        ) : null;
      })}
      {isStreaming && hasCodeBlock && !hasTextAfterCode && (
        <div className="flex items-center gap-1.5 pt-1 text-muted-foreground text-xs">
          <Loader2 className="h-3 w-3 animate-spin" />
          <span>Reviewing changes...</span>
        </div>
      )}
    </div>
  );
}
