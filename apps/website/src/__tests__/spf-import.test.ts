import { describe, expect, it } from "vitest";
import {
  countIncludeLookups,
  countSpfLookups,
  parseSpfRecord,
  type SpfFetcher,
} from "@/lib/spf-import";
import { buildSpfRecord } from "@/lib/spf-record";

describe("parseSpfRecord", () => {
  it("keeps a and mx, and matches the built-in provider", () => {
    const parsed = parseSpfRecord(
      "v=spf1 a mx include:_spf.google.com ip4:1.2.3.4 ~all"
    );
    expect(parsed.providers).toEqual(["google"]);
    expect(parsed.ips).toEqual(["1.2.3.4"]);
    expect(parsed.kept).toEqual(["a", "mx"]);
    expect(parsed.qualifier).toBe("~all");
    expect(parsed.plusAll).toBe(false);
  });

  it("round-trips a record into the builder without gaining or losing a mechanism", () => {
    const parsed = parseSpfRecord(
      "v=spf1 ip4:1.2.3.4 a:mail.example.com mx include:_spf.google.com include:spf.other.net -all"
    );
    const out = buildSpfRecord({
      providers: parsed.providers,
      ips: parsed.ips,
      includes: parsed.customIncludes,
      kept: parsed.kept,
      qualifier: parsed.qualifier,
    });
    expect(out.record).toBe(
      "v=spf1 ip4:1.2.3.4 a:mail.example.com mx include:_spf.google.com include:spf.other.net -all"
    );
    expect(out.record).not.toContain("amazonses");
  });

  it("selects nothing when the record has no provider and no IPs", () => {
    const parsed = parseSpfRecord("v=spf1 mx ~all");
    expect(parsed.providers).toEqual([]);
    expect(parsed.ips).toEqual([]);
    expect(parsed.customIncludes).toEqual([]);
    expect(
      buildSpfRecord({ providers: parsed.providers, kept: parsed.kept }).record
    ).toBe("v=spf1 mx ~all");
  });

  it("keeps redirect= last and drops the catch-all", () => {
    const parsed = parseSpfRecord(
      "v=spf1 redirect=_spf.example.com ip4:1.2.3.4 exists:%{i}.rbl.example.com"
    );
    expect(parsed.kept).toEqual([
      "redirect=_spf.example.com",
      "exists:%{i}.rbl.example.com",
    ]);
    const out = buildSpfRecord({
      ips: parsed.ips,
      kept: parsed.kept,
      qualifier: parsed.qualifier,
    });
    expect(out.record).toBe(
      "v=spf1 ip4:1.2.3.4 exists:%{i}.rbl.example.com redirect=_spf.example.com"
    );
    expect(out.lookups).toBe(2);
  });

  it("flags +all without selecting it, and leaves ~all", () => {
    const parsed = parseSpfRecord("v=spf1 include:_spf.google.com +all");
    expect(parsed.plusAll).toBe(true);
    expect(parsed.qualifier).toBe("~all");
    expect(parseSpfRecord("v=spf1 all").plusAll).toBe(true);
  });

  it("keeps ptr, with its qualifier and argument", () => {
    expect(parseSpfRecord("v=spf1 ptr:example.com -ptr ~all").kept).toEqual([
      "ptr:example.com",
      "-ptr",
    ]);
  });

  it("counts every kept mechanism as one lookup", () => {
    const parsed = parseSpfRecord("v=spf1 a mx ptr exists:x.example.com ~all");
    expect(buildSpfRecord({ kept: parsed.kept }).lookups).toBe(4);
  });
});

function fetcher(records: Record<string, string>): SpfFetcher {
  return async (domain) => records[domain] ?? null;
}

describe("countIncludeLookups", () => {
  it("counts an IP-only include as 1", async () => {
    const f = fetcher({
      "ips.example.com": "v=spf1 ip4:1.2.3.4 ip4:5.6.7.8 -all",
    });
    expect(await countIncludeLookups("ips.example.com", f)).toEqual({
      lookups: 1,
      missing: false,
    });
  });

  it("counts an include with two nested includes as 3", async () => {
    const f = fetcher({
      "outer.example.com":
        "v=spf1 include:one.example.com include:two.example.com -all",
      "one.example.com": "v=spf1 ip4:1.2.3.4 -all",
      "two.example.com": "v=spf1 ip4:5.6.7.8 -all",
    });
    expect((await countIncludeLookups("outer.example.com", f)).lookups).toBe(3);
  });

  it("counts an include with no record as 1 and marks it missing", async () => {
    expect(await countIncludeLookups("gone.example.com", fetcher({}))).toEqual({
      lookups: 1,
      missing: true,
    });
  });

  it("adds 1, not 2, for a nested include with no record", async () => {
    const f = fetcher({
      "outer.example.com": "v=spf1 include:gone.example.com -all",
    });
    expect(await countIncludeLookups("outer.example.com", f)).toEqual({
      lookups: 2,
      missing: false,
    });
  });

  it("does not loop on include cycles", async () => {
    const f = fetcher({
      "a.example.com": "v=spf1 include:b.example.com -all",
      "b.example.com": "v=spf1 include:a.example.com -all",
    });
    expect((await countIncludeLookups("a.example.com", f)).lookups).toBe(3);
  });
});

describe("countSpfLookups", () => {
  it("counts a, mx, ptr, exists, include and redirect inside a record", async () => {
    const f = fetcher({
      "d.example.com":
        "v=spf1 a mx:m.example.com ptr exists:x include:i.example.com -all",
      "i.example.com": "v=spf1 redirect=r.example.com",
      "r.example.com": "v=spf1 ip4:1.2.3.4 -all",
    });
    expect(await countSpfLookups("d.example.com", f)).toBe(6);
  });
});
