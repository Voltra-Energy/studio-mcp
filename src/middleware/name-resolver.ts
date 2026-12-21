/**
 * Resolves human-readable names, tags and short codes to the ids the API
 * wants, with cached lookups and `didYouMean` suggestions on a miss.
 *
 * `"Garlic Solar Package"` resolves to a design id; `"CP-01"` or
 * `"Garlic Solar — Voltra CP-01"` resolve to a site by tag or name; a UUID
 * or VRN passes straight through. Matching is exact first, then
 * case-insensitive, then by tag or trailing code, then prefix. Anything
 * else returns up to five Levenshtein-ranked suggestions.
 */
import { ToolInputError } from "../types.js";

export type ResolvableKind = "org" | "project" | "site" | "design" | "cabinet";

export interface NamedRecord {
  id: string;
  name: string;
  /** Extra strings the record answers to: tags, codes, VRNs, slugs. */
  aliases?: string[];
  orgId?: string | undefined;
  projectId?: string | undefined;
  siteId?: string | undefined;
  extra?: Record<string, unknown>;
}

export interface ResolveScope {
  orgId?: string | undefined;
  projectId?: string | undefined;
  designId?: string | undefined;
}

export interface Resolution extends NamedRecord {
  kind: ResolvableKind;
  strategy: "passthrough" | "exact" | "case_insensitive" | "alias" | "prefix" | "unique_substring";
}

export interface Suggestion {
  id: string;
  name: string;
  distance: number;
  reason: string;
}

export interface Lookups {
  list(kind: ResolvableKind, scope: ResolveScope): Promise<NamedRecord[]>;
}

export interface NameResolverOptions {
  ttlMs?: number;
  now?: () => number;
}

export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const VRN_RE = /^vrn:[a-z0-9-]+:[a-z0-9-]*:[a-z0-9-]*:[A-Za-z0-9/_:.-]+$/i;
const ID_LIKE_RE = /^(?:[a-z]+_)?[0-9a-f]{8,}$/i;

export function looksLikeId(value: string): boolean {
  return UUID_RE.test(value) || VRN_RE.test(value) || ID_LIKE_RE.test(value);
}

export function levenshtein(a: string, b: string): number {
  if (a === b) return 0;
  if (a.length === 0) return b.length;
  if (b.length === 0) return a.length;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  let cur = new Array<number>(b.length + 1).fill(0);
  for (let i = 1; i <= a.length; i++) {
    cur[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      cur[j] = Math.min((prev[j] ?? 0) + 1, (cur[j - 1] ?? 0) + 1, (prev[j - 1] ?? 0) + cost);
    }
    [prev, cur] = [cur, prev];
  }
  return prev[b.length] ?? 0;
}

function norm(s: string): string {
  return s.normalize("NFKD").replace(/[‐-―]/g, "-").replace(/\s+/g, " ").trim().toLowerCase();
}

/** Tokens like `CP-01` or `INV01` that often identify a site or device inside a longer name. */
function codesIn(s: string): string[] {
  return (s.match(/\b[A-Za-z]{1,6}[-\s]?\d{1,4}[A-Za-z]?\b/g) ?? []).map((c) => c.toLowerCase().replace(/[-\s]/g, ""));
}

function candidatesOf(record: NamedRecord): string[] {
  return [record.name, ...(record.aliases ?? [])].filter((s): s is string => typeof s === "string" && s.length > 0);
}

export function suggest(query: string, records: NamedRecord[], limit = 5): Suggestion[] {
  const q = norm(query);
  const qCodes = codesIn(query);
  const scored: Suggestion[] = [];
  for (const r of records) {
    let best = Number.POSITIVE_INFINITY;
    let reason = "";
    for (const c of candidatesOf(r)) {
      const n = norm(c);
      const d = levenshtein(q, n);
      const maxAllowed = Math.max(2, Math.floor(Math.min(q.length, n.length) / 2));
      const contains = n.includes(q) || q.includes(n);
      const sharesCode = qCodes.length > 0 && codesIn(c).some((code) => qCodes.includes(code));
      if (d <= maxAllowed || contains || sharesCode) {
        const eff = contains ? Math.min(d, 1) : sharesCode ? Math.min(d, 2) : d;
        if (eff < best) {
          best = eff;
          reason = contains ? `'${c}' contains or extends the query` : sharesCode ? `'${c}' shares a code with the query` : `'${c}' is ${d} edit${d === 1 ? "" : "s"} away`;
        }
      }
    }
    if (best < Number.POSITIVE_INFINITY) scored.push({ id: r.id, name: r.name, distance: best, reason });
  }
  scored.sort((a, b) => a.distance - b.distance || a.name.localeCompare(b.name));
  return scored.slice(0, limit);
}

export function matchRecord(query: string, records: NamedRecord[]): { record: NamedRecord; strategy: Resolution["strategy"] } | { ambiguous: NamedRecord[] } | undefined {
  const exact = records.filter((r) => r.id === query || candidatesOf(r).includes(query));
  if (exact.length === 1) return { record: exact[0]!, strategy: "exact" };
  if (exact.length > 1) return { ambiguous: exact };

  const q = norm(query);
  const ci = records.filter((r) => candidatesOf(r).some((c) => norm(c) === q));
  if (ci.length === 1) return { record: ci[0]!, strategy: "case_insensitive" };
  if (ci.length > 1) return { ambiguous: ci };

  const qCodes = codesIn(query);
  if (qCodes.length > 0 && q.replace(/[^a-z0-9]/g, "") === qCodes.join("")) {
    const byCode = records.filter((r) => candidatesOf(r).some((c) => codesIn(c).some((code) => qCodes.includes(code))));
    if (byCode.length === 1) return { record: byCode[0]!, strategy: "alias" };
    if (byCode.length > 1) return { ambiguous: byCode };
  }

  const prefix = records.filter((r) => candidatesOf(r).some((c) => norm(c).startsWith(q)));
  if (prefix.length === 1) return { record: prefix[0]!, strategy: "prefix" };
  if (prefix.length > 1) return { ambiguous: prefix };

  if (q.length >= 4) {
    const sub = records.filter((r) => candidatesOf(r).some((c) => norm(c).includes(q)));
    if (sub.length === 1) return { record: sub[0]!, strategy: "unique_substring" };
    if (sub.length > 1) return { ambiguous: sub };
  }
  return undefined;
}

export class NameResolutionError extends ToolInputError {
  constructor(
    public readonly kind: ResolvableKind,
    public readonly query: string,
    public readonly didYouMean: Suggestion[],
    public readonly ambiguous: { id: string; name: string }[] | undefined,
    scope: ResolveScope,
  ) {
    const base = ambiguous
      ? `'${query}' matches ${ambiguous.length} ${kind}s; pass the id of the one you mean.`
      : `No ${kind} matches '${query}'${scope.projectId ? ` in project ${scope.projectId}` : scope.orgId ? ` in org ${scope.orgId}` : ""}.`;
    const hint = didYouMean.length > 0 ? ` Did you mean: ${didYouMean.map((s) => `${s.name} (${s.id})`).join(", ")}?` : "";
    super(`${base}${hint}`, { kind, query, didYouMean, ...(ambiguous ? { ambiguous } : {}) });
    this.name = "NameResolutionError";
  }
}

export class NameResolver {
  private readonly cache = new Map<string, { at: number; records: NamedRecord[] }>();
  private readonly ttlMs: number;
  private readonly now: () => number;

  constructor(private readonly lookups: Lookups, opts: NameResolverOptions = {}) {
    this.ttlMs = opts.ttlMs ?? 60_000;
    this.now = opts.now ?? (() => Date.now());
  }

  invalidate(kind?: ResolvableKind): void {
    if (!kind) {
      this.cache.clear();
      return;
    }
    for (const key of [...this.cache.keys()]) if (key.startsWith(`${kind}|`)) this.cache.delete(key);
  }

  async list(kind: ResolvableKind, scope: ResolveScope = {}): Promise<NamedRecord[]> {
    const key = `${kind}|${scope.orgId ?? ""}|${scope.projectId ?? ""}|${scope.designId ?? ""}`;
    const hit = this.cache.get(key);
    if (hit && this.now() - hit.at < this.ttlMs) return hit.records;
    const records = await this.lookups.list(kind, scope);
    this.cache.set(key, { at: this.now(), records });
    return records;
  }

  async resolve(kind: ResolvableKind, query: string, scope: ResolveScope = {}): Promise<Resolution> {
    const trimmed = query.trim();
    if (kind === "org" ? UUID_RE.test(trimmed) : looksLikeId(trimmed)) return { kind, id: trimmed, name: trimmed, strategy: "passthrough" };

    let records = await this.list(kind, scope);
    let match = matchRecord(trimmed, records);
    if (!match) {
      this.invalidate(kind);
      records = await this.list(kind, scope);
      match = matchRecord(trimmed, records);
    }
    if (match && "ambiguous" in match) {
      throw new NameResolutionError(kind, trimmed, [], match.ambiguous.map((r) => ({ id: r.id, name: r.name })), scope);
    }
    if (!match) throw new NameResolutionError(kind, trimmed, suggest(trimmed, records), undefined, scope);
    return { kind, ...match.record, strategy: match.strategy };
  }
}
