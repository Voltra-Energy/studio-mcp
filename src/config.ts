/**
 * Host-side configuration. Credentials live here and nowhere else: tool
 * outputs, the Code Mode sandbox and error messages all go through
 * `redact()` before anything leaves the process.
 */

export type VoltraEnv = "ga" | "dev" | "local";

export interface StudioMCPConfig {
  env: VoltraEnv;
  apiBaseUrl: string;
  /** Service roots: the gateway base plus each service's public prefix. */
  serviceUrls: Record<"studio" | "platform" | "assets", string>;
  studioUrl: string;
  orgId: string | undefined;
  projectId: string | undefined;
  apiKey: string | undefined;
  bearerToken: string | undefined;
  artifactDir: string;
  readOnly: boolean;
  packs: string[];
  requestTimeoutMs: number;
  agentName?: string | undefined;
  /** The shared attribution and presence session (`VOLTRA_SESSION_ID`); one is generated per server run when unset. */
  sessionId: string | undefined;
}

export const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;

function positiveMs(raw: string | undefined, fallback: number): number {
  const n = Number(raw);
  return raw !== undefined && raw.trim() !== "" && Number.isFinite(n) && n > 0 ? n : fallback;
}

const API_BY_ENV: Record<VoltraEnv, string> = {
  ga: "https://api.voltra.com",
  dev: "https://api.voltra.sh",
  local: "http://localhost:4000",
};

/** Public prefixes behind the API gateway; `local` talks to the service ports directly. */
const SERVICE_PREFIX = { studio: "/voltra-studio", platform: "/platform", assets: "/device-asset" } as const;
const LOCAL_SERVICE_URLS = { studio: "http://localhost:4025", platform: "http://localhost:4000", assets: "http://localhost:4027" } as const;

const STUDIO_BY_ENV: Record<VoltraEnv, string> = {
  ga: "https://studio.voltra.com",
  dev: "https://studio.voltra.sh",
  local: "http://localhost:3000",
};

export interface ConfigOverrides {
  readOnly?: boolean;
  packs?: string[];
  env?: Partial<Record<string, string | undefined>>;
  homeDir?: string;
}

function parseEnvName(raw: string | undefined): VoltraEnv {
  const v = (raw ?? "ga").trim().toLowerCase();
  if (v === "ga" || v === "prod" || v === "production") return "ga";
  if (v === "dev" || v === "development" || v === "staging") return "dev";
  if (v === "local") return "local";
  throw new Error(`VOLTRA_ENV must be one of ga|dev|local (got "${raw}")`);
}

function trimSlash(url: string): string {
  return url.replace(/\/+$/, "");
}

export function loadConfig(overrides: ConfigOverrides = {}): StudioMCPConfig {
  const env = overrides.env ?? process.env;
  const name = parseEnvName(env.VOLTRA_ENV);
  const home = overrides.homeDir ?? env.HOME ?? env.USERPROFILE ?? ".";
  const apiKey = env.VOLTRA_API_KEY?.trim() || undefined;
  const bearerToken = env.VOLTRA_BEARER_TOKEN?.trim() || undefined;
  if (apiKey && !apiKey.startsWith("vk_")) {
    throw new Error("VOLTRA_API_KEY must start with vk_");
  }
  const packs = overrides.packs ?? (env.VOLTRA_MCP_PACKS ? env.VOLTRA_MCP_PACKS.split(",").map((p) => p.trim()).filter(Boolean) : ["core"]);
  const apiBaseUrl = trimSlash(env.VOLTRA_API_URL?.trim() || API_BY_ENV[name]);
  const serviceUrl = (service: keyof typeof SERVICE_PREFIX, override: string | undefined): string => {
    if (override?.trim()) return trimSlash(override.trim());
    if (name === "local" && !env.VOLTRA_API_URL?.trim()) return LOCAL_SERVICE_URLS[service];
    return `${apiBaseUrl}${SERVICE_PREFIX[service]}`;
  };
  return {
    env: name,
    apiBaseUrl,
    serviceUrls: {
      studio: serviceUrl("studio", env.VOLTRA_STUDIO_API_URL),
      platform: serviceUrl("platform", env.VOLTRA_PLATFORM_API_URL),
      assets: serviceUrl("assets", env.VOLTRA_ASSETS_API_URL),
    },
    studioUrl: trimSlash(env.VOLTRA_STUDIO_URL?.trim() || STUDIO_BY_ENV[name]),
    orgId: env.VOLTRA_ORG_ID?.trim() || undefined,
    projectId: env.VOLTRA_PROJECT_ID?.trim() || undefined,
    apiKey,
    bearerToken,
    artifactDir: env.VOLTRA_MCP_ARTIFACT_DIR?.trim() || `${home}/.voltra/studio-mcp/artifacts`,
    readOnly: overrides.readOnly ?? parseBoolFlag(env.VOLTRA_MCP_READ_ONLY),
    packs,
    requestTimeoutMs: positiveMs(env.VOLTRA_MCP_REQUEST_TIMEOUT_MS, DEFAULT_REQUEST_TIMEOUT_MS),
    agentName: env.VOLTRA_AGENT_NAME?.trim() || undefined,
    sessionId: env.VOLTRA_SESSION_ID?.trim() || undefined,
  };
}

export function parseBoolFlag(raw: string | undefined): boolean {
  const normalized = raw?.trim().toLowerCase();
  return normalized === "1" || normalized === "true" || normalized === "yes";
}

/** Every secret-bearing string the config holds, for redaction. */
export function secretsOf(config: Pick<StudioMCPConfig, "apiKey" | "bearerToken">): string[] {
  return [config.apiKey, config.bearerToken].filter((s): s is string => Boolean(s && s.length >= 8));
}

/** Replaces any occurrence of a configured secret, and anything that looks like one, with a marker. */
export function redact(text: string, secrets: string[]): string {
  let out = text;
  for (const s of secrets) out = out.split(s).join("[REDACTED]");
  out = out.replace(/vk_[A-Za-z0-9_-]{8,}/g, "vk_[REDACTED]");
  out = out.replace(/Bearer\s+[A-Za-z0-9._~+/=-]{16,}/g, "Bearer [REDACTED]");
  return out;
}
