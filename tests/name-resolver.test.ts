import { describe, expect, it } from "vitest";
import { levenshtein, matchRecord, NameResolutionError, NameResolver, suggest, type Lookups, type NamedRecord } from "../src/middleware/name-resolver.js";

const sites: NamedRecord[] = [
  { id: "s1", name: "Garlic Solar — Voltra CP-01", aliases: ["vrn:voltra:site::garlic-cp-01"] },
  { id: "s2", name: "Garlic Solar — Voltra CP-02", aliases: ["vrn:voltra:site::garlic-cp-02"] },
  { id: "s3", name: "Onion Depot INV01" },
];
const designs: NamedRecord[] = [
  { id: "d1", name: "Garlic Solar Package" },
  { id: "d2", name: "Garlic BESS Option B" },
  { id: "d3", name: "Onion Wind Farm" },
];

function lookups(calls: { kind: string }[] = []): Lookups {
  return {
    async list(kind) {
      calls.push({ kind });
      return kind === "site" ? sites : kind === "design" ? designs : [];
    },
  };
}

describe("levenshtein", () => {
  it("computes edit distance", () => {
    expect(levenshtein("kitten", "sitting")).toBe(3);
    expect(levenshtein("", "abc")).toBe(3);
    expect(levenshtein("same", "same")).toBe(0);
  });
});

describe("matchRecord", () => {
  it("matches exact, case-insensitive, by code, by prefix", () => {
    expect(matchRecord("Garlic Solar Package", designs)).toMatchObject({ record: { id: "d1" }, strategy: "exact" });
    expect(matchRecord("garlic solar package", designs)).toMatchObject({ record: { id: "d1" }, strategy: "case_insensitive" });
    expect(matchRecord("CP-01", sites)).toMatchObject({ record: { id: "s1" }, strategy: "alias" });
    expect(matchRecord("INV01", sites)).toMatchObject({ record: { id: "s3" }, strategy: "alias" });
    expect(matchRecord("Onion", designs)).toMatchObject({ record: { id: "d3" }, strategy: "prefix" });
  });

  it("matches the full em-dash site name and its VRN alias", () => {
    expect(matchRecord("Garlic Solar — Voltra CP-01", sites)).toMatchObject({ record: { id: "s1" } });
    expect(matchRecord("Garlic Solar - Voltra CP-01", sites)).toMatchObject({ record: { id: "s1" } });
    expect(matchRecord("vrn:voltra:site::garlic-cp-02", sites)).toMatchObject({ record: { id: "s2" } });
  });

  it("flags ambiguity instead of guessing", () => {
    expect(matchRecord("Garlic", designs)).toMatchObject({ ambiguous: [{ id: "d1" }, { id: "d2" }] });
  });
});

describe("suggest (didYouMean)", () => {
  it("ranks close names first and caps at five", () => {
    const s = suggest("Garlic Solar Packge", designs);
    expect(s[0]).toMatchObject({ id: "d1", name: "Garlic Solar Package" });
    expect(s.length).toBeLessThanOrEqual(5);
  });

  it("suggests by shared code", () => {
    const s = suggest("Site CP 02", sites);
    expect(s.map((x) => x.id)).toContain("s2");
  });

  it("returns nothing for gibberish", () => {
    expect(suggest("zzqqxxyy", designs)).toEqual([]);
  });
});

describe("NameResolver", () => {
  it("passes ids and VRNs through without a lookup", async () => {
    const calls: { kind: string }[] = [];
    const r = new NameResolver(lookups(calls));
    const uuid = "44444444-4444-4444-8444-444444444444";
    expect((await r.resolve("design", uuid)).id).toBe(uuid);
    expect((await r.resolve("site", "vrn:voltra:site::x")).strategy).toBe("passthrough");
    expect(calls).toEqual([]);
  });

  it("resolves names and caches the listing", async () => {
    const calls: { kind: string }[] = [];
    const r = new NameResolver(lookups(calls));
    expect((await r.resolve("design", "Garlic Solar Package")).id).toBe("d1");
    expect((await r.resolve("design", "garlic bess option b")).id).toBe("d2");
    expect(calls.filter((c) => c.kind === "design")).toHaveLength(1);
  });

  it("re-lists once on a miss, then throws with didYouMean", async () => {
    const calls: { kind: string }[] = [];
    const r = new NameResolver(lookups(calls));
    await expect(r.resolve("design", "Garlic Solar Pakage")).rejects.toBeInstanceOf(NameResolutionError);
    try {
      await r.resolve("design", "Garlic Solar Pakage");
    } catch (err) {
      const e = err as NameResolutionError;
      expect(e.didYouMean[0]).toMatchObject({ id: "d1" });
      expect(e.message).toContain("Did you mean: Garlic Solar Package (d1)");
      expect(e.details).toMatchObject({ kind: "design", query: "Garlic Solar Pakage" });
    }
    expect(calls.filter((c) => c.kind === "design").length).toBeGreaterThanOrEqual(2);
  });

  it("reports ambiguity with the candidates", async () => {
    const r = new NameResolver(lookups());
    await expect(r.resolve("design", "Garlic")).rejects.toMatchObject({ ambiguous: [{ id: "d1" }, { id: "d2" }] });
  });

  it("expires the cache after the TTL", async () => {
    const calls: { kind: string }[] = [];
    let now = 0;
    const r = new NameResolver(lookups(calls), { ttlMs: 1000, now: () => now });
    await r.resolve("site", "CP-01");
    now = 500;
    await r.resolve("site", "CP-02");
    expect(calls).toHaveLength(1);
    now = 1501;
    await r.resolve("site", "CP-01");
    expect(calls).toHaveLength(2);
  });
});
