import {
  DEFAULT_SPF_QUALIFIER,
  SPF_PROVIDERS,
  type SpfQualifier,
} from "@/lib/spf-record";

export type ParsedSpfRecord = {
  /** Keys into SPF_PROVIDERS, in record order, without repeats. */
  providers: string[];
  /** Bare addresses from ip4:/ip6:, in record order. */
  ips: string[];
  /** include: domains that match no built-in provider. */
  customIncludes: string[];
  /** a, mx, ptr, exists and redirect= tokens, verbatim, in record order. */
  kept: string[];
  /** The record's catch-all, or the default when it has none or has +all. */
  qualifier: SpfQualifier;
  /** The record ends in +all (or a bare "all"), which the builder won't select. */
  plusAll: boolean;
};

const QUALIFIER_PREFIX = /^[+\-~?]/;
const KEPT_MECHANISM = /^(a|mx|ptr)([:/].*)?$|^exists:|^redirect=/i;

const mechanismToProvider = new Map(
  Object.entries(SPF_PROVIDERS).map(([key, p]) => [p.mechanism, key])
);

function unique<T>(items: T[]): T[] {
  return [...new Set(items)];
}

export function parseSpfRecord(record: string): ParsedSpfRecord {
  const providers: string[] = [];
  const ips: string[] = [];
  const customIncludes: string[] = [];
  const kept: string[] = [];
  let qualifier: SpfQualifier = DEFAULT_SPF_QUALIFIER;
  let plusAll = false;
  let hasAll = false;

  for (const token of record.trim().split(/\s+/)) {
    const clean = token.replace(QUALIFIER_PREFIX, "");
    const lower = clean.toLowerCase();

    if (lower === "v=spf1" || !token) {
      continue;
    }
    if (lower === "all") {
      hasAll = true;
      if (token === "-all" || token === "~all" || token === "?all") {
        qualifier = token;
      } else {
        plusAll = true;
      }
    } else if (lower.startsWith("include:")) {
      const domain = clean.slice("include:".length);
      const key = mechanismToProvider.get(`include:${domain}`);
      if (key) {
        providers.push(key);
      } else if (domain) {
        customIncludes.push(domain);
      }
    } else if (lower.startsWith("ip4:") || lower.startsWith("ip6:")) {
      ips.push(clean.slice(4));
    } else if (KEPT_MECHANISM.test(clean)) {
      kept.push(token);
    }
  }

  // With an "all", receivers ignore redirect= (RFC 7208 section 6.1), so
  // keeping it would turn the record into something it wasn't.
  return {
    providers: unique(providers),
    ips: unique(ips),
    customIncludes: unique(customIncludes),
    kept: hasAll ? kept.filter((t) => !/^redirect=/i.test(t)) : kept,
    qualifier,
    plusAll,
  };
}

/** Returns the SPF TXT value at a domain, or null when there is none. */
export type SpfFetcher = (domain: string) => Promise<string | null>;

// Lookups inside the record at `domain`, not counting the include or redirect
// that pointed at it. A name with no record adds nothing here: the caller has
// already counted the mechanism that named it (RFC 7208 section 5.2).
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

  let lookups = 0;
  for (const part of record.split(/\s+/)) {
    const mechanism = part.replace(QUALIFIER_PREFIX, "");
    const target = /^(?:include:|redirect=)(.+)$/.exec(mechanism)?.[1];
    if (target) {
      lookups += 1;
      lookups += (await countInside(target, fetchSpf, visited)).lookups;
    } else if (
      /^(a|mx|ptr)([:/]|$)/.test(mechanism) ||
      mechanism.startsWith("exists:")
    ) {
      lookups += 1;
    }
  }
  return { lookups, found: true };
}

/** Lookups a record at `domain` costs when evaluated (what it contains). */
export async function countSpfLookups(
  domain: string,
  fetchSpf: SpfFetcher
): Promise<number> {
  return (await countInside(domain, fetchSpf, new Set())).lookups;
}

/**
 * The cost of adding `include:domain` to a record: 1 for the include plus
 * what is inside it. `missing` is true when the name has no readable SPF
 * record, which makes receivers return a permerror.
 */
export async function countIncludeLookups(
  domain: string,
  fetchSpf: SpfFetcher
): Promise<{ lookups: number; missing: boolean }> {
  const { lookups, found } = await countInside(domain, fetchSpf, new Set());
  return { lookups: 1 + lookups, missing: !found };
}
