import { describe, expect, it } from "vitest";
import {
  builderStateFromRecord,
  countIncludeLookups,
  countSpfLookups,
  parseSpfRecord,
  type SpfFetcher,
} from "@/lib/spf-import";
import { buildSpfRecord, keptTermLookups } from "@/lib/spf-record";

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
    expect(out.lookups).toBe(3); // exists 1 + redirect assumed 2 until resolved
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

  it("builds the first example record in builder order", () => {
    const parsed = parseSpfRecord(
      "v=spf1 a mx include:_spf.google.com ip4:1.2.3.4 ~all"
    );
    expect(
      buildSpfRecord({
        providers: parsed.providers,
        ips: parsed.ips,
        kept: parsed.kept,
        qualifier: parsed.qualifier,
      }).record
    ).toBe("v=spf1 ip4:1.2.3.4 a mx include:_spf.google.com ~all");
  });

  it("keeps a qualified ip4, ip6 and include, and builds them back to the same deny", () => {
    const record = "v=spf1 -ip4:1.2.3.4 ip4:1.2.3.0/24 -all";
    const parsed = parseSpfRecord(record);
    expect(parsed.kept).toEqual(["-ip4:1.2.3.4"]);
    expect(parsed.ips).toEqual(["1.2.3.0/24"]);
    expect(
      buildSpfRecord({
        ips: parsed.ips,
        kept: parsed.kept,
        qualifier: parsed.qualifier,
      }).record
    ).toBe(record);

    const mixed = parseSpfRecord(
      "v=spf1 -ip4:1.2.3.4 ~include:x.example.com ?ip6:2001:db8::1 ip4:1.2.3.0/24 -all"
    );
    expect(mixed.kept).toEqual([
      "-ip4:1.2.3.4",
      "~include:x.example.com",
      "?ip6:2001:db8::1",
    ]);
    expect(mixed.ips).toEqual(["1.2.3.0/24"]);
    expect(mixed.customIncludes).toEqual([]);
  });

  it("imports +ip4 and +include as the plain term", () => {
    const parsed = parseSpfRecord(
      "v=spf1 +ip4:1.2.3.4 +include:x.example.com ~all"
    );
    expect(parsed.ips).toEqual(["1.2.3.4"]);
    expect(parsed.customIncludes).toEqual(["x.example.com"]);
    expect(parsed.kept).toEqual([]);
  });

  it("reads -ALL and ~All as catch-alls, not +all", () => {
    expect(parseSpfRecord("v=spf1 mx -ALL").qualifier).toBe("-all");
    expect(parseSpfRecord("v=spf1 mx ~All").plusAll).toBe(false);
  });

  it("drops a redirect= that sits beside an all", () => {
    const parsed = parseSpfRecord("v=spf1 redirect=x.example.com -all");
    expect(parsed.kept).toEqual([]);
    expect(parsed.qualifier).toBe("-all");
  });

  it("defaults to ~all when the record has no catch-all", () => {
    expect(parseSpfRecord("v=spf1 include:x.example.com").qualifier).toBe(
      "~all"
    );
  });

  it("leaves out everything after the first all", () => {
    const parsed = parseSpfRecord(
      "v=spf1 include:_spf.google.com ~all include:sendgrid.net"
    );
    expect(parsed.providers).toEqual(["google"]);
    expect(parsed.qualifier).toBe("~all");
  });

  it("uses the first all when there are several", () => {
    expect(parseSpfRecord("v=spf1 +all -all").plusAll).toBe(true);
    const parsed = parseSpfRecord("v=spf1 -all +all");
    expect(parsed.qualifier).toBe("-all");
    expect(parsed.plusAll).toBe(false);
  });

  it("keeps a repeated kept term once", () => {
    expect(parseSpfRecord("v=spf1 a a mx ~all").kept).toEqual(["a", "mx"]);
  });

  it("drops exp= and unknown modifiers", () => {
    expect(
      parseSpfRecord("v=spf1 mx exp=why.example.com foo=bar ~all").kept
    ).toEqual(["mx"]);
  });
});

describe("kept term cost", () => {
  it("charges a, mx, ptr and exists 1 each and ip4/ip6 nothing", () => {
    expect(keptTermLookups("a")).toBe(1);
    expect(keptTermLookups("-mx:m.example.com")).toBe(1);
    expect(keptTermLookups("ptr")).toBe(1);
    expect(keptTermLookups("exists:x.example.com")).toBe(1);
    expect(keptTermLookups("-ip4:1.2.3.4")).toBe(0);
    expect(keptTermLookups("~ip6:2001:db8::1")).toBe(0);
  });

  it("leaves include and redirect= to be resolved", () => {
    expect(keptTermLookups("redirect=_spf.example.com")).toBeNull();
    expect(keptTermLookups("-include:x.example.com")).toBeNull();
  });

  it("sums fixed costs and assumes 2 for an unresolved redirect", () => {
    expect(
      buildSpfRecord({ kept: ["a", "-ip4:1.2.3.4", "-ip6:2001:db8::1"] })
        .lookups
    ).toBe(1);
    expect(
      buildSpfRecord({ kept: ["redirect=_spf.example.com"] }).lookups
    ).toBe(2);
  });

  it("resolves a kept redirect like a custom include: 3 for two nested includes", async () => {
    const f = fetcher({
      "_spf.example.com":
        "v=spf1 include:one.example.com include:two.example.com",
      "one.example.com": "v=spf1 ip4:1.2.3.4 -all",
      "two.example.com": "v=spf1 ip4:5.6.7.8 -all",
    });
    expect((await countIncludeLookups("_spf.example.com", f)).lookups).toBe(3);
  });
});

describe("builderStateFromRecord", () => {
  it("replaces every field of an earlier import", () => {
    const first = builderStateFromRecord(
      "v=spf1 ip4:1.2.3.4 mx include:_spf.google.com include:custom.example.com -all"
    );
    expect(first.providers).toEqual(["google"]);
    expect(first.customIncludes.map((i) => i.domain)).toEqual([
      "custom.example.com",
    ]);

    const second = builderStateFromRecord("v=spf1 a:mail.example.com");
    expect(second.providers).toEqual([]);
    expect(second.ips).toEqual([]);
    expect(second.customIncludes).toEqual([]);
    expect(second.kept.map((k) => k.token)).toEqual(["a:mail.example.com"]);
    expect(second.qualifier).toBe("~all");
    expect(second.plusAll).toBe(false);
  });

  it("starts includes and kept include/redirect terms unresolved, and the rest at once", () => {
    const state = builderStateFromRecord(
      "v=spf1 a -ip4:1.2.3.4 -include:x.example.com custom.invalid redirect=r.example.com"
    );
    expect(
      Object.fromEntries(state.kept.map((k) => [k.token, k.lookups]))
    ).toEqual({
      a: 1,
      "-ip4:1.2.3.4": 0,
      "-include:x.example.com": null,
      "redirect=r.example.com": null,
    });
  });

  it("builds a record not in builder order into builder order", () => {
    const state = builderStateFromRecord(
      "v=spf1 include:_spf.google.com mx ip4:1.2.3.4 include:custom.example.com ~all"
    );
    expect(
      buildSpfRecord({
        providers: state.providers,
        ips: state.ips,
        includes: state.customIncludes.map((i) => i.domain),
        kept: state.kept.map((k) => k.token),
        qualifier: state.qualifier,
      }).record
    ).toBe(
      "v=spf1 ip4:1.2.3.4 mx include:_spf.google.com include:custom.example.com ~all"
    );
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

  it("adds 1, not 2, for a nested include with no record, and flags it as a permerror", async () => {
    const f = fetcher({
      "outer.example.com": "v=spf1 include:gone.example.com -all",
    });
    expect(await countIncludeLookups("outer.example.com", f)).toEqual({
      lookups: 2,
      missing: true,
    });
  });

  it("matches mechanisms case-insensitively", async () => {
    const f = fetcher({
      "d.example.com": "v=spf1 MX Include:i.example.com -ALL",
      "i.example.com": "v=spf1 A -all",
    });
    expect(await countSpfLookups("d.example.com", f)).toBe(3);
  });

  it("does not count mechanisms after the first all", async () => {
    const f = fetcher({
      "d.example.com": "v=spf1 mx -all a include:x.example.com",
      "x.example.com": "v=spf1 a a -all",
    });
    expect(await countSpfLookups("d.example.com", f)).toBe(1);
  });

  it("does not count a redirect= that the record's all overrides", async () => {
    const f = fetcher({
      "d.example.com": "v=spf1 mx redirect=r.example.com -all",
      "r.example.com": "v=spf1 a a a -all",
    });
    expect(await countSpfLookups("d.example.com", f)).toBe(1);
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
