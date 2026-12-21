/**
 * Caps inline tool output and spills anything larger to an artifact file.
 *
 * Inline text stays under `maxBytes` (16 KiB by default). A larger payload
 * is written whole to the artifact directory and the tool returns the path,
 * the byte count and a compact summary (top-level keys and array lengths for
 * JSON, the first lines for text) so the model knows what it is looking at.
 * A `redact` function, when given, runs over the serialised payload before
 * the size check, so nothing unredacted ever reaches the artifact file.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const DEFAULT_MAX_INLINE_BYTES = 16 * 1024;

export interface BoundedOutputOptions {
  maxBytes?: number;
  artifactDir: string;
  /** Used as a file-name prefix; defaults to the tool name. */
  label?: string;
  now?: () => Date;
  redact?: (text: string) => string;
}

export interface SpilledOutput {
  spilled: true;
  path: string;
  bytes: number;
  content_type: "application/json" | "text/plain";
  summary: unknown;
  preview: string;
}

export function serialiseJson(value: unknown): string {
  return JSON.stringify(value, (_k, v: unknown) => (v === undefined ? undefined : v));
}

export function summariseJson(value: unknown, depth = 0): unknown {
  if (Array.isArray(value)) {
    const first = value[0];
    return { array_length: value.length, item: depth < 1 && first !== undefined ? summariseJson(first, depth + 1) : typeof first };
  }
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>).slice(0, 40)) {
      if (Array.isArray(v)) out[k] = `array[${v.length}]`;
      else if (v && typeof v === "object") out[k] = depth < 1 ? summariseJson(v, depth + 1) : `object{${Object.keys(v as object).length}}`;
      else if (typeof v === "string") out[k] = v.length > 80 ? `${v.slice(0, 77)}...` : v;
      else out[k] = v;
    }
    return out;
  }
  return value;
}

function safeLabel(label: string): string {
  return label.replace(/[^A-Za-z0-9_.-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 48) || "output";
}

function stamp(d: Date): string {
  return d.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
}

export function spill(text: string, kind: "json" | "text", opts: BoundedOutputOptions): SpilledOutput {
  mkdirSync(opts.artifactDir, { recursive: true });
  const now = (opts.now ?? (() => new Date()))();
  const ext = kind === "json" ? "json" : "txt";
  const file = `${stamp(now)}-${safeLabel(opts.label ?? "output")}-${Math.random().toString(36).slice(2, 8)}.${ext}`;
  const path = join(opts.artifactDir, file);
  writeFileSync(path, text);
  const bytes = Buffer.byteLength(text);
  let summary: unknown;
  if (kind === "json") {
    try {
      summary = summariseJson(JSON.parse(text));
    } catch {
      summary = undefined;
    }
  } else {
    summary = { lines: text.split("\n").length };
  }
  return {
    spilled: true,
    path,
    bytes,
    content_type: kind === "json" ? "application/json" : "text/plain",
    summary,
    preview: text.slice(0, 1024),
  };
}

/**
 * Returns the inline text to send to the model. Small payloads pass through
 * unchanged; large ones are replaced by a JSON description of the artifact.
 */
export function boundOutput(payload: { json?: unknown; text?: string }, opts: BoundedOutputOptions): { text: string; spilled?: SpilledOutput } {
  const maxBytes = opts.maxBytes ?? DEFAULT_MAX_INLINE_BYTES;
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) throw new RangeError("maxBytes must be a positive integer");
  const isJson = payload.text === undefined;
  const raw = isJson ? serialiseJson(payload.json) : payload.text ?? "";
  const text = opts.redact ? opts.redact(raw) : raw;
  if (Buffer.byteLength(text) <= maxBytes) return { text };
  const spilled = spill(text, isJson ? "json" : "text", opts);
  const notice = {
    truncated: true,
    note: `Output was ${spilled.bytes} bytes (limit ${maxBytes}); the full payload is at artifact.path. Narrow the request or read the file.`,
    artifact: { path: spilled.path, bytes: spilled.bytes, content_type: spilled.content_type },
    summary: spilled.summary,
    preview: spilled.preview,
  };
  // Budget the exact wire text, including JSON escaping and any redaction
  // of the generated path. Keep the complete metadata on the host.
  const encode = (value: unknown) => {
    const json = serialiseJson(value);
    return opts.redact ? opts.redact(json) : json;
  };
  const fits = (json: string) => Buffer.byteLength(json, "utf8") <= maxBytes;
  let json = encode(notice);
  while (!fits(json) && notice.preview.length) {
    notice.preview = notice.preview.slice(0, Math.floor(notice.preview.length / 2));
    json = encode(notice);
  }
  if (fits(json)) return { text: json, spilled };

  const { truncated, artifact } = notice;
  const entries = notice.summary && typeof notice.summary === "object" ? Object.entries(notice.summary) : [];
  while (entries.length) {
    json = encode({ truncated, artifact, summary: Object.fromEntries(entries) });
    if (fits(json)) return { text: json, spilled };
    entries.length = Math.floor(entries.length / 2);
  }
  for (const minimal of [{ truncated, artifact }, { truncated, artifact: { path: artifact.path } }, { truncated }, {}]) {
    json = encode(minimal);
    if (fits(json)) return { text: json, spilled };
  }
  return { text: "0", spilled };
}
