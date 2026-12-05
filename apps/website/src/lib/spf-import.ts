import {
  DEFAULT_SPF_QUALIFIER,
  isQualifiedTerm,
  isRedirect,
  keptTermLookups,
  QUALIFIER_PREFIX,
  SPF_PROVIDERS,
  type SpfQualifier,
} from "@/lib/spf-record";

export type ParsedSpfRecord = {
  /** Keys into SPF_PROVIDERS, in record order, without repeats. */
  providers: string[];
  /** Bare addresses from unqualified ip4:/ip6:, in record order. */
  ips: string[];
  /** Unqualified include: domains that match no built-in provider. */
  customIncludes: string[];
  /**
   * Terms the builder has no control for, verbatim, in record order: a, mx,
   * ptr, exists, redirect=, and include/ip4/ip6 with a -, ~ or ? qualifier.
   */
  kept: string[];
  /** The record's catch-all, or the default when it has none or has +all. */
  qualifier: SpfQualifier;
  /** The record ends in +all (or a bare "all"), which the builder won't select. */
  plusAll: boolean;
};

const WHITESPACE = /\s+/;
const ALL_TERM = /^all$/i;
const QUALIFIED_INCLUDE_OR_IP = /^[-~?](?:include:|ip4:|ip6:)/i;
const KEPT_MECHANISM = /^(?:a|mx|ptr)(?:[:/].*)?$|^exists:/i;
const MECHANISM_NAME = /^(?:include:|redirect=)(.+)$/i;
const IP_PREFIX = /^ip[46]:/i;
const INCLUDE_PREFIX = /^include:/i;
const COUNTED_MECHANISM = /^(?:(?:a|mx|ptr)(?:[:/]|$)|exists:)/i;

const mechanismToProvider = new Map(
  Object.entries(SPF_PROVIDERS).map(([key, p]) => [p.mechanism, key])
);

function unique<T>(items: T[]): T[] {
  return [...new Set(items)];
}

// A bare "all" is +all. Only -, ~ and ? are catch-alls the builder offers.
function readCatchAll(token: string): SpfQualifier | null {
  const q = token[0];
  return q === "-" || q === "~" || q === "?"
    ? (`${q}all` as SpfQualifier)
    : null;
}

type Term =
  | { kind: "skip" }
  | { kind: "all"; catchAll: SpfQualifier | null }
  | { kind: "provider"; key: string }
  | { kind: "custom"; domain: string }
  | { kind: "ip"; address: string }
  | { kind: "kept" };

// Sorts one token. Terms the builder can't express (a, mx, ptr, exists,
// redirect=, and a qualified include or ip4/ip6) are "kept"; modifiers it
// doesn't know (exp=) are skipped.
function classifyTerm(token: string): Term {
  const clean = token.replace(QUALIFIER_PREFIX, "");
  if (!token || clean.toLowerCase() === "v=spf1") {
    return { kind: "skip" };
  }
  if (ALL_TERM.test(clean)) {
    return { kind: "all", catchAll: readCatchAll(token) };
  }
  if (QUALIFIED_INCLUDE_OR_IP.test(token)) {
    return { kind: "kept" };
  }
  if (INCLUDE_PREFIX.test(clean)) {
    const domain = clean.slice("include:".length);
    const key = mechanismToProvider.get(`include:${domain}`);
    if (key) {
      return { kind: "provider", key };
    }
    return domain ? { kind: "custom", domain } : { kind: "skip" };
  }
  if (IP_PREFIX.test(clean)) {
    return { kind: "ip", address: clean.slice(4) };
  }
  return KEPT_MECHANISM.test(clean) || isRedirect(clean)
    ? { kind: "kept" }
    : { kind: "skip" };
}

export function parseSpfRecord(record: string): ParsedSpfRecord {
  const providers: string[] = [];
  const ips: string[] = [];
  const customIncludes: string[] = [];
  const kept: string[] = [];
  let qualifier: SpfQualifier = DEFAULT_SPF_QUALIFIER;
  let plusAll = false;
  let hasAll = false;

  for (const token of record.trim().split(WHITESPACE)) {
    const term = classifyTerm(token);
    if (term.kind === "all") {
      // Receivers never test anything after the first all (RFC 7208
      // section 5.1), so the builder leaves it out.
      hasAll = true;
      plusAll = term.catchAll === null;
      qualifier = term.catchAll ?? qualifier;
      break;
    }
    if (term.kind === "provider") {
      providers.push(term.key);
    } else if (term.kind === "custom") {
      customIncludes.push(term.domain);
    } else if (term.kind === "ip") {
      ips.push(term.address);
    } else if (term.kind === "kept") {
      kept.push(token);
    }
  }

  // With an "all", receivers ignore redirect= (RFC 7208 section 6.1), so
  // keeping it would turn the record into something it wasn't.
  return {
    providers: unique(providers),
    ips: unique(ips),
    customIncludes: unique(customIncludes),
    kept: unique(hasAll ? kept.filter((t) => !isRedirect(t)) : kept),
    qualifier,
    plusAll,
  };
}

export type CustomInclude = {
  domain: string;
  lookups: number | null; // null = loading/unknown
  loading?: boolean;
  error?: string;
  // The name, or an include inside it, has no SPF record: a permerror.
  missing?: boolean;
};

export type KeptTerm = {
  token: string;
  lookups: number | null; // null = loading/unknown
  loading?: boolean;
  error?: string;
  missing?: boolean;
};

export type BuilderState = {
  providers: string[];
  ips: string[];
  customIncludes: CustomInclude[];
  kept: KeptTerm[];
  qualifier: SpfQualifier;
  plusAll: boolean;
};

/**
 * The whole builder state for an imported record. Nothing from before
 * survives: what the record lacks is empty. Includes and kept include or
 * redirect= terms start unresolved (lookups: null).
 */
export function builderStateFromRecord(record: string): BuilderState {
  const parsed = parseSpfRecord(record);
  return {
    providers: parsed.providers,
    ips: parsed.ips,
    customIncludes: parsed.customIncludes.map((domain) => ({
      domain,
      lookups: null,
      loading: true,
    })),
    kept: parsed.kept.map((token) => {
      const lookups = keptTermLookups(token);
      return { token, lookups, loading: lookups === null };
    }),
    qualifier: parsed.qualifier,
    plusAll: parsed.plusAll,
  };
}

/** True when a kept term's order relative to the IPs and includes matters. */
export function hasQualifiedKept(kept: { token: string }[]): boolean {
  return kept.some((k) => isQualifiedTerm(k.token));
}

/** Returns the SPF TXT value at a domain, or null when there is none. */
export type SpfFetcher = (domain: string) => Promise<string | null>;

// Lookups inside the record at `domain`, not counting the include or redirect
// that pointed at it. A name with no record adds nothing here: the caller has
// already counted the mechanism that named it (RFC 7208 section 5.2). `found`
// is false when the name, or any include or redirect under it, has no record,
// because that is a permerror for the whole evaluation.
async function countInside(
  domain: string,
  fetchSpf: SpfFetcher,
  visited: Set<string>
): Promise<{ lookups: number; found: boolean }> {
  if (visited.has(domain)) {
    return { lookups: 0, found: true };
  }
  visited.add(domain);

  const record = await fetchSpf(domain);
  if (!record) {
    return { lookups: 0, found: false };
  }

  const parts = record.split(WHITESPACE);
  // receivers ignore redirect= when the record has an "all" (RFC 7208 6.1)
  const hasAll = parts.some((p) =>
    ALL_TERM.test(p.replace(QUALIFIER_PREFIX, ""))
  );
  let lookups = 0;
  let found = true;
  for (const part of parts) {
    const mechanism = part.replace(QUALIFIER_PREFIX, "");
    if (ALL_TERM.test(mechanism)) {
      break; // nothing after the first all is evaluated (RFC 7208 5.1)
    }
    const target = MECHANISM_NAME.exec(mechanism)?.[1];
    if (target) {
      if (hasAll && isRedirect(mechanism)) {
        continue;
      }
      const inner = await countInside(target, fetchSpf, visited);
      lookups += 1 + inner.lookups;
      found &&= inner.found;
    } else if (COUNTED_MECHANISM.test(mechanism)) {
      lookups += 1;
    }
  }
  return { lookups, found };
}

/** Lookups a record at `domain` costs when evaluated (what it contains). */
export async function countSpfLookups(
  domain: string,
  fetchSpf: SpfFetcher
): Promise<number> {
  return (await countInside(domain, fetchSpf, new Set())).lookups;
}

/**
 * The cost of adding `include:domain` (or `redirect=domain`) to a record: 1
 * plus what is inside it. `missing` is true when the name, or an include
 * inside it, has no readable SPF record, which makes receivers return a
 * permerror.
 */
export async function countIncludeLookups(
  domain: string,
  fetchSpf: SpfFetcher
): Promise<{ lookups: number; missing: boolean }> {
  const { lookups, found } = await countInside(domain, fetchSpf, new Set());
  return { lookups: 1 + lookups, missing: !found };
}
