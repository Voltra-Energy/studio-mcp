/**
 * Loads the compiled operation index and answers keyword searches over it.
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export interface IndexedOperation {
  id: string;
  method: string;
  path: string;
  service: "studio" | "platform" | "assets";
  tag: string;
  domain: string;
  summary: string;
  effect: "read" | "write" | "command" | "irreversible";
  params: string[];
  body?: string[];
}

export interface OpenApiIndex {
  source: string;
  operations: IndexedOperation[];
  schemas: Record<string, Record<string, unknown>>;
}

export const EMPTY_INDEX: OpenApiIndex = { source: "", operations: [], schemas: {} };

export function defaultIndexPath(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  for (const candidate of [resolve(here, "..", "..", "index", "openapi-index.json"), resolve(here, "..", "index", "openapi-index.json")]) {
    if (existsSync(candidate)) return candidate;
  }
  return resolve(here, "..", "..", "index", "openapi-index.json");
}

export function loadIndex(path = defaultIndexPath()): OpenApiIndex {
  if (!existsSync(path)) return EMPTY_INDEX;
  return JSON.parse(readFileSync(path, "utf8")) as OpenApiIndex;
}

export interface SearchOptions {
  limit?: number | undefined;
  method?: string | undefined;
  service?: IndexedOperation["service"] | undefined;
  effect?: IndexedOperation["effect"] | undefined;
  domain?: string | undefined;
}

export interface SearchHit extends IndexedOperation {
  score: number;
}

const STOP = new Set(["a", "an", "the", "of", "for", "to", "in", "on", "and", "or", "with", "by", "from", "all", "get", "list", "show", "find", "me", "my", "api", "endpoint", "endpoints", "operation", "operations"]);

export function tokenize(text: string): string[] {
  return text
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length > 1 && !STOP.has(t));
}

function singular(t: string): string {
  if (t.endsWith("ies")) return `${t.slice(0, -3)}y`;
  if (t.endsWith("ses") || t.endsWith("xes")) return t.slice(0, -2);
  if (t.endsWith("s") && !t.endsWith("ss")) return t.slice(0, -1);
  return t;
}

export function searchOperations(index: OpenApiIndex, query: string, opts: SearchOptions = {}): SearchHit[] {
  const limit = Math.max(1, Math.min(opts.limit ?? 20, 100));
  const terms = [...new Set(tokenize(query).map(singular))];
  const method = opts.method?.toUpperCase();
  const hits: SearchHit[] = [];

  for (const op of index.operations) {
    if (method && op.method !== method) continue;
    if (opts.service && op.service !== opts.service) continue;
    if (opts.effect && op.effect !== opts.effect) continue;
    if (opts.domain && !op.domain.includes(opts.domain.toLowerCase().replace(/\s+/g, "-"))) continue;

    const pathText = op.path.toLowerCase();
    const idTokens = tokenize(op.id).map(singular);
    const summaryTokens = tokenize(op.summary).map(singular);
    const pathTokens = tokenize(op.path).map(singular);
    const domainTokens = tokenize(op.domain).map(singular);
    const bodyTokens = (op.body ?? []).flatMap((b) => tokenize(b)).map(singular);

    let score = 0;
    if (terms.length === 0) score = 1;
    for (const term of terms) {
      if (pathText.includes(term)) score += 3;
      if (pathTokens.includes(term)) score += 4;
      if (domainTokens.includes(term)) score += 5;
      if (idTokens.includes(term)) score += 3;
      if (summaryTokens.includes(term)) score += 2;
      if (bodyTokens.includes(term)) score += 1;
      if (op.id.toLowerCase() === term) score += 10;
    }
    if (query.trim().toLowerCase() === op.path.toLowerCase() || query.trim() === op.id) score += 50;
    if (score === 0) continue;
    if (op.method === "GET") score += 0.25;
    hits.push({ ...op, score });
  }
  hits.sort((a, b) => b.score - a.score || a.path.localeCompare(b.path) || a.method.localeCompare(b.method));
  return hits.slice(0, limit);
}

export function compactHit(hit: SearchHit): Record<string, unknown> {
  const out: Record<string, unknown> = { op: `${hit.method} ${hit.path}`, id: hit.id, service: hit.service, effect: hit.effect, summary: hit.summary };
  if (hit.params.length > 0) out.params = hit.params;
  if (hit.body && hit.body.length > 0) out.body = hit.body;
  return out;
}
