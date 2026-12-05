"use client";

import { Badge } from "@wraps/ui/components/ui/badge";
import { Button } from "@wraps/ui/components/ui/button";
import {
  Card,
  CardContent,
  CardHeader,
  CardTitle,
} from "@wraps/ui/components/ui/card";
import { Input } from "@wraps/ui/components/ui/input";
import {
  AlertTriangle,
  Check,
  Copy,
  Info,
  Loader2,
  Mail,
  Plus,
  Search,
  Trash2,
} from "lucide-react";
import { parseAsString, useQueryState } from "nuqs";
import type * as React from "react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ToolSignupBox } from "@/components/tool-signup-box";
import {
  builderStateFromRecord,
  type CustomInclude,
  countIncludeLookups,
  countSpfLookups as countLookupsIn,
  hasQualifiedKept,
  type KeptTerm,
} from "@/lib/spf-import";
import {
  buildSpfRecord,
  isQualifiedTerm,
  isRedirect,
  keptTermTarget,
  SPF_PROVIDERS as PROVIDERS,
  SPF_QUALIFIERS as QUALIFIERS,
  type SpfQualifier,
} from "@/lib/spf-record";
import { builderCta } from "@/lib/tool-cta";

// Fetch SPF record via Cloudflare DNS-over-HTTPS
async function fetchSpfRecord(domain: string): Promise<string | null> {
  try {
    const res = await fetch(
      `https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(domain)}&type=TXT`,
      { headers: { Accept: "application/dns-json" } }
    );
    const data = await res.json();
    if (!data.Answer) {
      return null;
    }

    // Find the SPF record among TXT records
    for (const answer of data.Answer) {
      const txt = answer.data?.replace(/"/g, "") || "";
      if (txt.startsWith("v=spf1")) {
        return txt;
      }
    }
    return null;
  } catch {
    return null;
  }
}

const countSpfLookups = (domain: string) =>
  countLookupsIn(domain, fetchSpfRecord);

const PTR_TERM = /^[+\-~?]?ptr/i;
const ALL_PART = /^[+\-~?]?all$/i;

// Resolve what adding include:domain costs: 1 for the include plus its contents.
async function resolveInclude(
  domain: string
): Promise<{ lookups: number; missing: boolean }> {
  const { lookups, missing } = await countIncludeLookups(
    domain,
    fetchSpfRecord
  );
  return { lookups, missing };
}

type SpfLookupResult = {
  record: string;
  lookups: number;
  warnings: string[];
};

export default function SPFBuilderWidget() {
  const [selectedProviders, setSelectedProviders] = useState<string[]>(["ses"]);
  const [customIPs, setCustomIPs] = useState<string[]>([]);
  const [customIncludes, setCustomIncludes] = useState<CustomInclude[]>([]);
  const [kept, setKept] = useState<KeptTerm[]>([]);
  const [plusAllWarning, setPlusAllWarning] = useState(false);
  const [newIP, setNewIP] = useState("");
  const [newInclude, setNewInclude] = useState("");
  const [newIncludeLoading, setNewIncludeLoading] = useState(false);
  const [qualifier, setQualifier] = useState("~all");
  const [copied, setCopied] = useState(false);

  // SPF lookup state — domain synced to URL
  const [lookupDomain, setLookupDomain] = useQueryState(
    "domain",
    parseAsString.withDefault("")
  );
  const [lookupLoading, setLookupLoading] = useState(false);
  const [lookupResult, setLookupResult] = useState<SpfLookupResult | null>(
    null
  );
  const [lookupError, setLookupError] = useState<string | null>(null);

  const resolveCustomInclude = useCallback(async (domain: string) => {
    try {
      const resolved = await resolveInclude(domain);
      setCustomIncludes((prev) =>
        prev.map((inc) =>
          inc.domain === domain ? { ...inc, ...resolved, loading: false } : inc
        )
      );
    } catch {
      setCustomIncludes((prev) =>
        prev.map((inc) =>
          inc.domain === domain
            ? { ...inc, lookups: 1, loading: false, error: "Failed to resolve" }
            : inc
        )
      );
    }
  }, []);

  const resolveKeptTerm = useCallback(async (token: string) => {
    const target = keptTermTarget(token);
    if (!target) {
      return;
    }
    try {
      const resolved = await resolveInclude(target);
      setKept((prev) =>
        prev.map((k) =>
          k.token === token ? { ...k, ...resolved, loading: false } : k
        )
      );
    } catch {
      setKept((prev) =>
        prev.map((k) =>
          k.token === token
            ? { ...k, lookups: 1, loading: false, error: "Failed to resolve" }
            : k
        )
      );
    }
  }, []);

  const lookUpSpf = async () => {
    const trimmed = lookupDomain.trim();
    if (!trimmed) {
      return;
    }

    setLookupLoading(true);
    setLookupError(null);
    setLookupResult(null);

    try {
      const record = await fetchSpfRecord(trimmed);
      if (!record) {
        setLookupError(`No SPF record found for ${trimmed}`);
        return;
      }

      const lookups = await countSpfLookups(trimmed);

      const warnings: string[] = [];
      if (lookups > 10) {
        warnings.push(
          `Exceeds 10-lookup limit (${lookups} lookups) — SPF will return PermError`
        );
      } else if (lookups > 7) {
        warnings.push(
          `Approaching 10-lookup limit (${lookups}/10 lookups used)`
        );
      }
      if (record.includes("+all")) {
        warnings.push(
          'Uses "+all" — this allows anyone to send as your domain'
        );
      }
      if (record.includes("ptr") || record.includes("ptr:")) {
        warnings.push(
          "Uses deprecated ptr mechanism — should be replaced with ip4/ip6"
        );
      }
      if (!(record.includes("-all") || record.includes("~all"))) {
        warnings.push(
          "Missing -all or ~all — unauthorized senders won't be rejected"
        );
      }

      // Auto-populate the builder from the record
      const parts = record.split(/\s+/);

      // Additional warnings based on parsed record
      if (record.includes("?all")) {
        warnings.push(
          'Uses "?all" (neutral) which provides no protection — switch to "~all"'
        );
      }
      if (record.length > 255) {
        warnings.push(
          `Record is ${record.length} characters — TXT records over 255 characters require splitting and may cause issues with some DNS providers`
        );
      }
      // Check for duplicate includes
      const includes = parts
        .filter((p) => p.replace(/^[+\-~?]/, "").startsWith("include:"))
        .map((p) => p.replace(/^[+\-~?]/, ""));
      const seen = new Set<string>();
      for (const inc of includes) {
        if (seen.has(inc)) {
          warnings.push(
            `Duplicate include found: ${inc.replace("include:", "")} — wastes a DNS lookup`
          );
        }
        seen.add(inc);
      }
      // Check for a/mx mechanisms that cost lookups
      for (const part of parts) {
        const clean = part.replace(/^[+\-~?]/, "");
        if (clean === "a" || clean.startsWith("a:") || clean.startsWith("a/")) {
          warnings.push(
            'Uses "a" mechanism which costs a DNS lookup — consider replacing with explicit IP addresses'
          );
        }
        if (
          clean === "mx" ||
          clean.startsWith("mx:") ||
          clean.startsWith("mx/")
        ) {
          warnings.push(
            'Uses "mx" mechanism which costs a DNS lookup — consider replacing with explicit IP addresses'
          );
        }
      }
      // Check for redirect= with all mechanism
      const hasRedirect = parts.some((p) =>
        p.replace(/^[+\-~?]/, "").startsWith("redirect=")
      );
      const hasAll = parts.some(
        (p) =>
          p === "-all" ||
          p === "~all" ||
          p === "?all" ||
          p === "+all" ||
          p.replace(/^[+\-~?]/, "") === "all"
      );
      if (hasRedirect && hasAll) {
        warnings.push(
          'Record has both "redirect=" and an "all" mechanism — the redirect will be ignored'
        );
      }
      // Mechanisms after the first all are never tested (RFC 7208 5.1).
      // Modifiers such as exp= may legally follow it.
      const firstAll = parts.findIndex((p) => ALL_PART.test(p));
      if (
        firstAll !== -1 &&
        parts.slice(firstAll + 1).some((p) => p !== "" && !p.includes("="))
      ) {
        warnings.push(
          `Has mechanisms after "${parts[firstAll]}" — receivers never test them, and the builder leaves them out`
        );
      }
      // Check for no mechanisms (only v=spf1 and all)
      const mechanisms = parts.filter((p) => {
        const clean = p.replace(/^[+\-~?]/, "");
        return (
          clean !== "v=spf1" &&
          clean !== "all" &&
          !clean.startsWith("redirect=")
        );
      });
      if (mechanisms.length === 0) {
        const allPart = parts.find(
          (p) => p === "-all" || p === "~all" || p === "?all" || p === "+all"
        );
        warnings.push(
          `Record has no include or IP mechanisms — only the catch-all "${allPart || "all"}" will apply`
        );
      }
      // Check for very high complexity
      if (includes.length >= 8) {
        warnings.push(
          `Record has ${includes.length} includes — consider consolidating providers to reduce complexity`
        );
      }
      // The record replaces the builder's state outright: what it doesn't
      // contain is not selected.
      const state = builderStateFromRecord(record);
      setSelectedProviders(state.providers);
      setCustomIPs(state.ips);
      setKept(state.kept);
      setQualifier(state.qualifier);
      setPlusAllWarning(state.plusAll);
      setCustomIncludes(state.customIncludes);

      // Resolve lookups for each custom include, and each kept include or
      // redirect=, which cost 1 plus what is at the name they point to.
      for (const inc of state.customIncludes) {
        resolveCustomInclude(inc.domain);
      }
      for (const term of state.kept) {
        resolveKeptTerm(term.token);
      }

      setLookupResult({ record, lookups, warnings });
    } catch {
      setLookupError("Failed to look up SPF record");
    } finally {
      setLookupLoading(false);
    }
  };

  // Auto-lookup on mount if domain is present from URL
  const hasAutoLookedUp = useRef(false);
  useEffect(() => {
    if (lookupDomain && !hasAutoLookedUp.current) {
      hasAutoLookedUp.current = true;
      lookUpSpf();
    }
  }, [lookUpSpf, lookupDomain]); // eslint-disable-line react-hooks/exhaustive-deps

  const built = useMemo(
    () =>
      buildSpfRecord({
        providers: selectedProviders,
        ips: customIPs,
        includes: customIncludes.map((inc) => inc.domain),
        kept: kept.map((k) => k.token),
        qualifier: qualifier as SpfQualifier,
      }),
    [selectedProviders, customIPs, customIncludes, kept, qualifier]
  );

  // Custom includes resolve their real lookup count over DNS (the include
  // plus what is inside it); the library can only assume 2, so the page's
  // total prefers the resolved value.
  const lookupCount = useMemo(() => {
    const providerLookups = selectedProviders.reduce(
      (sum, p) => sum + (PROVIDERS[p]?.lookups || 0),
      0
    );
    const customLookups = customIncludes.reduce(
      (sum, inc) => sum + (inc.lookups ?? 2),
      0
    );
    const keptLookups = kept.reduce((sum, k) => sum + (k.lookups ?? 2), 0);
    return providerLookups + customLookups + keptLookups;
  }, [selectedProviders, customIncludes, kept]);

  const spfRecord = built.record;

  // Same placement as buildSpfRecord, split for the colored preview.
  const keptTokens = kept.map((k) => k.token);
  const redirectTerm = keptTokens.find(isRedirect);
  const qualifiedKept = keptTokens.filter(
    (t) => !isRedirect(t) && isQualifiedTerm(t)
  );
  const otherKept = keptTokens.filter(
    (t) => !(isRedirect(t) || isQualifiedTerm(t))
  );

  // Kept terms and custom includes whose name, or an include under it, has no
  // SPF record.
  const missingNames = [
    ...customIncludes.filter((i) => i.missing).map((i) => i.domain),
    ...kept
      .filter((k) => k.missing)
      .map((k) => keptTermTarget(k.token) ?? k.token),
  ];

  const toggleProvider = (key: string) => {
    setSelectedProviders((prev) =>
      prev.includes(key) ? prev.filter((p) => p !== key) : [...prev, key]
    );
  };

  const addIP = () => {
    const trimmed = newIP.trim();
    if (trimmed && !customIPs.includes(trimmed)) {
      // Basic validation for IPv4 or IPv6
      const ipv4Regex = /^(\d{1,3}\.){3}\d{1,3}(\/\d{1,2})?$/;
      const ipv6Regex = /^[a-fA-F0-9:]+$/;
      if (ipv4Regex.test(trimmed) || ipv6Regex.test(trimmed)) {
        setCustomIPs((prev) => [...prev, trimmed]);
        setNewIP("");
      }
    }
  };

  const removeIP = (ip: string) => {
    setCustomIPs((prev) => prev.filter((i) => i !== ip));
  };

  const addInclude = useCallback(async () => {
    let trimmed = newInclude.trim();
    // Remove include: prefix if user added it
    if (trimmed.startsWith("include:")) {
      trimmed = trimmed.replace("include:", "");
    }
    if (!trimmed || customIncludes.some((inc) => inc.domain === trimmed)) {
      return;
    }

    setNewInclude("");
    setNewIncludeLoading(true);

    // Add with loading state
    const newInc: CustomInclude = {
      domain: trimmed,
      lookups: null,
      loading: true,
    };
    setCustomIncludes((prev) => [...prev, newInc]);

    // Resolve the actual lookup count
    await resolveCustomInclude(trimmed);

    setNewIncludeLoading(false);
  }, [newInclude, customIncludes, resolveCustomInclude]);

  const removeKept = (token: string) => {
    setKept((prev) => prev.filter((k) => k.token !== token));
  };

  const removeInclude = (domain: string) => {
    setCustomIncludes((prev) => prev.filter((i) => i.domain !== domain));
  };

  const copyToClipboard = () => {
    navigator.clipboard.writeText(spfRecord);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  const getStatusColor = () => {
    if (lookupCount > 10) {
      return "text-destructive";
    }
    if (lookupCount > 7) {
      return "text-warning";
    }
    return "text-success";
  };

  const getProgressColor = () => {
    if (lookupCount > 10) {
      return "bg-destructive";
    }
    if (lookupCount > 7) {
      return "bg-warning";
    }
    return "bg-success";
  };

  return (
    <>
      {/* Current SPF Lookup */}
      <Card className="mb-8">
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <Search className="h-5 w-5" />
            Check Your Current SPF
          </CardTitle>
          <p className="text-muted-foreground text-sm">
            Look up your domain's existing SPF record before building a new one
          </p>
        </CardHeader>
        <CardContent>
          <div className="flex gap-3">
            <div className="relative flex-1">
              <Mail className="-translate-y-1/2 absolute top-1/2 left-3 h-5 w-5 text-muted-foreground" />
              <Input
                aria-label="Domain to look up"
                className="h-12 pl-10 text-lg"
                disabled={lookupLoading}
                onChange={(e) => setLookupDomain(e.target.value)}
                onKeyDown={(e) => e.key === "Enter" && lookUpSpf()}
                placeholder="Enter your domain (e.g., example.com)"
                value={lookupDomain}
              />
            </div>
            <Button
              className="h-12"
              disabled={lookupLoading || !lookupDomain.trim()}
              onClick={lookUpSpf}
            >
              {lookupLoading ? (
                <>
                  <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                  Looking up...
                </>
              ) : (
                <>
                  <Search className="mr-2 h-4 w-4" />
                  Look Up
                </>
              )}
            </Button>
          </div>

          {lookupError && (
            <div
              className="mt-4 flex items-center gap-2 rounded-lg border border-destructive/20 bg-destructive/5 p-3 text-destructive text-sm dark:text-destructive"
              role="alert"
            >
              <AlertTriangle className="h-4 w-4 flex-shrink-0" />
              {lookupError}
            </div>
          )}

          {lookupResult && (
            <div className="mt-4 space-y-3">
              <div>
                <div className="mb-1.5 font-medium text-sm">
                  Current SPF Record
                </div>
                <code className="block overflow-x-auto whitespace-pre-wrap break-all rounded-lg border bg-muted/50 p-3 font-mono text-sm">
                  {lookupResult.record}
                </code>
              </div>
              <div className="flex items-center gap-4 text-sm">
                <span className="text-muted-foreground">
                  DNS Lookups:{" "}
                  <span
                    className={`font-semibold ${
                      lookupResult.lookups > 10
                        ? "text-destructive"
                        : lookupResult.lookups > 7
                          ? "text-warning"
                          : "text-success"
                    }`}
                  >
                    {lookupResult.lookups}/10
                  </span>
                </span>
              </div>
              {lookupResult.warnings.length > 0 && (
                <div className="space-y-2">
                  {lookupResult.warnings.map((warning) => (
                    <div
                      className="flex items-start gap-2 rounded-lg border border-warning/20 bg-warning/5 p-3 text-sm text-warning"
                      key={warning}
                    >
                      <AlertTriangle className="mt-0.5 h-4 w-4 flex-shrink-0" />
                      {warning}
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </CardContent>
      </Card>

      <div className="space-y-6">
        {/* Lookup Counter */}
        <Card>
          <CardContent>
            <div className="mb-3 flex items-center justify-between">
              <span className="font-medium text-muted-foreground text-sm">
                DNS Lookups Used
              </span>
              <span className={`font-bold text-2xl ${getStatusColor()}`}>
                {lookupCount} / 10
              </span>
            </div>
            <div
              aria-label="DNS lookups used"
              aria-valuemax={10}
              aria-valuemin={0}
              aria-valuenow={lookupCount}
              className="h-3 overflow-hidden rounded-none bg-muted"
              role="progressbar"
            >
              <div
                className={`h-full w-(--lookups) transition-all duration-500 ${getProgressColor()}`}
                style={
                  {
                    "--lookups": `${Math.min((lookupCount / 10) * 100, 100)}%`,
                  } as React.CSSProperties
                }
              />
            </div>
            {lookupCount > 10 && (
              <div
                className="mt-3 flex items-start gap-2 text-destructive text-sm"
                role="alert"
              >
                <AlertTriangle className="mt-0.5 h-4 w-4 flex-shrink-0" />
                <span>
                  Exceeds 10-lookup limit! SPF will return PermError and DMARC
                  will fail. Consider using IP addresses or SPF flattening.
                </span>
              </div>
            )}
            {lookupCount > 7 && lookupCount <= 10 && (
              <div
                aria-live="polite"
                className="mt-3 flex items-start gap-2 text-warning text-sm"
              >
                <Info className="mt-0.5 h-4 w-4 flex-shrink-0" />
                <span>
                  Approaching limit. Consider using ip4/ip6 mechanisms (which
                  don't count) or SPF flattening.
                </span>
              </div>
            )}
          </CardContent>
        </Card>

        {/* Provider Selection */}
        <Card>
          <CardHeader>
            <CardTitle>Email Service Providers</CardTitle>
            <p className="text-muted-foreground text-sm">
              Select all the services that send email on behalf of your domain
            </p>
          </CardHeader>
          <CardContent>
            <div className="grid grid-cols-2 gap-3 md:grid-cols-3 lg:grid-cols-4">
              {Object.entries(PROVIDERS).map(([key, provider]) => (
                <button
                  aria-label={`${provider.name}, ${provider.lookups} lookup${provider.lookups > 1 ? "s" : ""}`}
                  aria-pressed={selectedProviders.includes(key)}
                  className={`flex items-stretch gap-3 rounded-lg border text-left transition-all ${
                    selectedProviders.includes(key)
                      ? "border-primary bg-primary/10 text-primary"
                      : "border-border bg-muted/30 hover:border-muted-foreground/50"
                  }`}
                  key={key}
                  onClick={() => toggleProvider(key)}
                  type="button"
                >
                  <div className="flex w-12 shrink-0 items-center justify-center rounded-l-lg bg-muted/50 p-2">
                    <img
                      alt={`${provider.name} logo`}
                      className="h-8 w-8 object-contain grayscale"
                      src={`/logos/${provider.logo}`}
                    />
                  </div>
                  <div className="flex flex-col justify-center py-2 pr-3">
                    <span className="font-medium text-sm leading-tight">
                      {provider.name}
                    </span>
                    <span className="text-muted-foreground text-xs">
                      +{provider.lookups} lookup
                      {provider.lookups > 1 ? "s" : ""}
                    </span>
                  </div>
                </button>
              ))}
            </div>

            {/* Custom include input */}
            <div className="mt-4 border-t pt-4">
              <p className="mb-2 font-medium text-sm">Other Provider</p>
              <div className="flex gap-2">
                <Input
                  aria-label="Custom SPF include domain"
                  className="flex-1 font-mono text-sm"
                  disabled={newIncludeLoading}
                  onChange={(e) => setNewInclude(e.target.value)}
                  onKeyDown={(e) => e.key === "Enter" && addInclude()}
                  placeholder="_spf.example.com"
                  value={newInclude}
                />
                <Button
                  aria-label="Add include"
                  disabled={newIncludeLoading || !newInclude.trim()}
                  onClick={addInclude}
                  variant="secondary"
                >
                  {newIncludeLoading ? (
                    <Loader2
                      aria-hidden="true"
                      className="h-4 w-4 animate-spin"
                    />
                  ) : (
                    <Plus aria-hidden="true" className="h-4 w-4" />
                  )}
                </Button>
              </div>
              <p className="mt-1.5 text-muted-foreground text-xs">
                Add any SPF include mechanism. We'll resolve the actual lookup
                count.
              </p>
              {customIncludes.length > 0 && (
                <div className="mt-3 flex flex-wrap gap-2">
                  {customIncludes.map((inc) => (
                    <span
                      className="inline-flex items-center gap-2 rounded-lg border bg-muted/50 px-3 py-1.5 text-sm"
                      key={inc.domain}
                    >
                      <span className="font-mono">include:{inc.domain}</span>
                      <span className="text-muted-foreground">
                        {inc.loading ? (
                          <Loader2 className="h-3 w-3 animate-spin" />
                        ) : (
                          `+${inc.lookups}`
                        )}
                      </span>
                      <button
                        aria-label={`Remove ${inc.domain}`}
                        className="text-muted-foreground hover:text-destructive"
                        onClick={() => removeInclude(inc.domain)}
                        type="button"
                      >
                        <Trash2 aria-hidden="true" className="h-3.5 w-3.5" />
                      </button>
                    </span>
                  ))}
                </div>
              )}
              {missingNames.length > 0 && (
                <div className="mt-3 space-y-2">
                  {missingNames.map((name) => (
                    <div
                      className="flex items-start gap-2 text-sm text-warning"
                      key={name}
                      role="alert"
                    >
                      <AlertTriangle
                        aria-hidden="true"
                        className="mt-0.5 h-4 w-4 flex-shrink-0"
                      />
                      <span>
                        {name}, or an include inside it, has no SPF record we
                        could read. Receivers return a permerror for an include
                        of a name with no SPF record.
                      </span>
                    </div>
                  ))}
                </div>
              )}
              {kept.length > 0 && (
                <div className="mt-4 border-t pt-4">
                  <p className="mb-1 font-medium text-sm">
                    Kept from your record
                  </p>
                  <p className="mb-2 text-muted-foreground text-xs">
                    The builder has no control for these, so they are written
                    into the record as they were. The count next to each is what
                    it costs.
                  </p>
                  <div className="flex flex-wrap gap-2">
                    {kept.map((k) => (
                      <span
                        className="inline-flex items-center gap-2 border bg-muted/50 px-3 py-1.5 text-sm"
                        key={k.token}
                      >
                        <span className="font-mono">{k.token}</span>
                        <span className="text-muted-foreground">
                          {k.loading ? (
                            <Loader2 className="h-3 w-3 animate-spin" />
                          ) : (
                            `+${k.lookups}`
                          )}
                        </span>
                        <button
                          aria-label={`Remove ${k.token}`}
                          className="text-muted-foreground hover:text-destructive"
                          onClick={() => removeKept(k.token)}
                          type="button"
                        >
                          <Trash2 aria-hidden="true" className="h-3.5 w-3.5" />
                        </button>
                      </span>
                    ))}
                  </div>
                  {kept.some((k) => PTR_TERM.test(k.token)) && (
                    <p className="mt-2 text-sm text-warning">
                      ptr is deprecated (RFC 7208). Replace it with ip4, ip6 or
                      an include for the service that sends your mail.
                    </p>
                  )}
                </div>
              )}
            </div>
          </CardContent>
        </Card>

        {/* Custom IPs */}
        <Card>
          <CardHeader>
            <CardTitle>Custom IP Addresses</CardTitle>
            <p className="text-muted-foreground text-sm">
              IP mechanisms don't count toward the 10-lookup limit. Add
              dedicated sending IPs here.
            </p>
          </CardHeader>
          <CardContent>
            <div className="mb-4 flex gap-2">
              <Input
                aria-label="Custom IP address"
                className="flex-1"
                onChange={(e) => setNewIP(e.target.value)}
                onKeyDown={(e) => e.key === "Enter" && addIP()}
                placeholder="Enter IPv4 or IPv6 address (e.g., 192.0.2.1 or 2001:db8::1)"
                value={newIP}
              />
              <Button
                aria-label="Add IP address"
                onClick={addIP}
                variant="secondary"
              >
                <Plus aria-hidden="true" className="h-4 w-4" />
              </Button>
            </div>
            {customIPs.length > 0 && (
              <div className="flex flex-wrap gap-2">
                {customIPs.map((ip) => (
                  <span
                    className="inline-flex items-center gap-2 rounded-lg border bg-muted/50 px-3 py-1.5 font-mono text-sm"
                    key={ip}
                  >
                    {ip.includes(":") ? "ip6:" : "ip4:"}
                    {ip}
                    <button
                      aria-label={`Remove IP ${ip}`}
                      className="text-muted-foreground hover:text-destructive"
                      onClick={() => removeIP(ip)}
                      type="button"
                    >
                      <Trash2 aria-hidden="true" className="h-3.5 w-3.5" />
                    </button>
                  </span>
                ))}
              </div>
            )}
          </CardContent>
        </Card>

        {/* Qualifier Selection */}
        <Card>
          <CardHeader>
            <CardTitle>Catch-all Qualifier</CardTitle>
            <p className="text-muted-foreground text-sm">
              What should happen to mail from unauthorized sources?
            </p>
          </CardHeader>
          <CardContent>
            {plusAllWarning && (
              <div
                className="mb-3 flex items-start gap-2 text-sm text-warning"
                role="alert"
              >
                <AlertTriangle
                  aria-hidden="true"
                  className="mt-0.5 h-4 w-4 flex-shrink-0"
                />
                <span>
                  Your record ends in +all, which authorizes every server. Pick
                  one of these instead.
                </span>
              </div>
            )}
            {redirectTerm && (
              <p className="mb-3 text-muted-foreground text-sm">
                Your record has a redirect=, so the generated record has no
                catch-all. Remove the redirect to use one of these.
              </p>
            )}
            <fieldset aria-label="SPF qualifier" className="space-y-2">
              {Object.entries(QUALIFIERS).map(([key, q]) => (
                <label
                  className={`flex w-full cursor-pointer rounded-lg border p-3 text-left transition-all has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring has-[:focus-visible]:ring-offset-2 ${
                    qualifier === key
                      ? "border-primary bg-primary/10"
                      : "border-border bg-muted/30 hover:border-muted-foreground/50"
                  }`}
                  key={key}
                >
                  <input
                    checked={qualifier === key}
                    className="sr-only"
                    name="spf-qualifier"
                    onChange={() => {
                      setQualifier(key);
                      setPlusAllWarning(false);
                    }}
                    onClick={() => setPlusAllWarning(false)}
                    type="radio"
                    value={key}
                  />
                  <div className="flex-1">
                    <div className="flex items-center justify-between">
                      <span className="font-mono font-medium">
                        {q.label}
                        {q.recommended && (
                          <Badge className="ml-2" variant="secondary">
                            Recommended
                          </Badge>
                        )}
                      </span>
                      {qualifier === key && (
                        <Check className="h-5 w-5 text-primary" />
                      )}
                    </div>
                    <p className="mt-1 text-muted-foreground text-sm">
                      {q.description}
                    </p>
                  </div>
                </label>
              ))}
            </fieldset>
          </CardContent>
        </Card>

        {/* Generated Record */}
        <Card className="border-primary/50">
          <CardHeader>
            <div className="flex items-center justify-between">
              <CardTitle>Generated SPF Record</CardTitle>
              <Button onClick={copyToClipboard} size="sm" variant="secondary">
                <Copy className="mr-2 h-4 w-4" />
                {copied ? "Copied!" : "Copy"}
              </Button>
            </div>
          </CardHeader>
          <CardContent>
            <div className="overflow-x-auto rounded-lg border bg-muted/50 p-4 font-mono text-sm">
              <span className="text-muted-foreground">v=spf1</span>
              {qualifiedKept.map((t) => (
                <span className="text-muted-foreground" key={t}>
                  {" "}
                  {t}
                </span>
              ))}
              {customIPs.map((ip) => (
                <span className="text-brand-text" key={ip}>
                  {" "}
                  {ip.includes(":") ? "ip6:" : "ip4:"}
                  {ip}
                </span>
              ))}
              {otherKept.map((t) => (
                <span className="text-muted-foreground" key={t}>
                  {" "}
                  {t}
                </span>
              ))}
              {selectedProviders.map((p) => (
                <span className="text-success" key={p}>
                  {" "}
                  {PROVIDERS[p]?.mechanism}
                </span>
              ))}
              {customIncludes.map((inc) => (
                <span className="text-info" key={inc.domain}>
                  {" "}
                  include:{inc.domain}
                </span>
              ))}
              {redirectTerm ? (
                <span className="text-muted-foreground"> {redirectTerm}</span>
              ) : (
                <span
                  className={
                    qualifier === "-all" || qualifier === "~all"
                      ? "text-success"
                      : "text-muted-foreground"
                  }
                >
                  {" "}
                  {qualifier}
                </span>
              )}
            </div>
            {hasQualifiedKept(kept) && (
              <p className="mt-3 flex items-start gap-2 text-sm text-warning">
                <AlertTriangle
                  aria-hidden="true"
                  className="mt-0.5 h-4 w-4 flex-shrink-0"
                />
                <span>
                  Your record has terms with a -, ~ or ? qualifier. SPF uses the
                  first term that matches, and the builder writes them first,
                  before your IPs and includes. Check that the generated record
                  still puts them where you need them before you publish it.
                </span>
              </p>
            )}
            <p className="mt-3 text-muted-foreground text-xs">
              Add this as a TXT record at your domain's root (@). If you already
              have an SPF record, you'll need to merge them — you can only have
              one SPF record per domain.
            </p>
          </CardContent>
        </Card>

        <ToolSignupBox cta={builderCta("spf")} tool="spf-builder" />
      </div>
    </>
  );
}
