/**
 * Best-effort presence heartbeats so a Studio browser can "Follow Agent".
 *
 * Every tool call that touches a design reports to
 * `POST /v2/designs/:design_id/presence` with exactly the body that endpoint accepts: `session_id`, the
 * `actor`, a `status`, the `place` the agent is at (the editor address's
 * parts) and an optional `target_id` and `caption`. The call is
 * fire-and-forget: failures are swallowed, and a 401, 403, 404, 405 or 501
 * (unauthorized, not allowed, or not deployed yet) disables further attempts
 * and stops keepalives for the session. A read-only server reports nothing;
 * active `working`/`thinking` presence is sustained on a lightweight unref'd
 * keepalive timer between tool calls until the inactivity timeout transitions
 * cleanly to `idle`; `close()` stops keepalives and reports `idle` so every
 * tab drops the agent at once.
 */
import type { ServiceClient } from "../client/http.js";
import { ApiError } from "../client/http.js";

/** The parts of the editor's address a report may point at (`AgentPresence.@place_keys`). */
export const PRESENCE_PLACE_KEYS = [
  "context", "mode", "site", "topology", "node", "edge",
  "building", "level", "room", "equipment", "area",
  "tab", "item", "cabinet", "surface",
  "entity", "sheet", "finding", "panel", "subtab",
] as const;
export type PresencePlaceKey = (typeof PRESENCE_PLACE_KEYS)[number];
export type PresencePlace = Partial<Record<PresencePlaceKey, string | undefined>>;
export type PresenceStatus = "working" | "thinking" | "idle";

export interface PresenceEvent {
  designId: string;
  projectId?: string | undefined;
  orgId?: string | undefined;
  tool: string;
  status?: PresenceStatus | undefined;
  place?: PresencePlace | undefined;
  targetId?: string | undefined;
  caption?: string | undefined;
}

export interface PresenceReport {
  session_id: string;
  actor: { kind: "agent"; name: string };
  status: PresenceStatus;
  place?: Record<string, string>;
  target_id?: string;
  caption?: string;
}

export interface PresenceReporter {
  heartbeat(event: PresenceEvent): void;
  readonly disabledReason: string | undefined;
  flush(): Promise<void>;
  /** Reports `idle` on every design touched, best effort, and waits for the in-flight reports. */
  close(): Promise<void>;
}

export interface PresenceOptions {
  sessionId?: string;
  agentName?: string;
  readOnly?: boolean;
  minIntervalMs?: number;
  /** Interval for refreshing active presence between tool calls (default 8s; <= 0 disables keepalive). */
  keepaliveIntervalMs?: number;
  /** Inactivity after the last tool heartbeat before reporting `idle` (default 3 minutes). */
  idleTimeoutMs?: number;
  now?: () => number;
  onError?: (message: string) => void;
}

const DEFAULT_KEEPALIVE_INTERVAL_MS = 8_000;
const DEFAULT_IDLE_TIMEOUT_MS = 180_000;

interface ActivePresence {
  scope: Pick<PresenceEvent, "designId" | "projectId" | "orgId">;
  report: PresenceReport;
  fingerprint: string;
  lastActivityAt: number;
  lastSentAt: number;
}

interface LastScopeReport {
  fingerprint: string;
  sentAt: number;
}

/** Renew while an in-flight design tool call awaits upstream services, complementing the reporter's between-call keepalive. */
export function renewPresence(reporter: PresenceReporter, event: PresenceEvent): NodeJS.Timeout {
  return setInterval(() => reporter.heartbeat(event), 5_000).unref();
}

const DISABLING_STATUSES = new Set([401, 403, 404, 405, 501]);

/** The report body for an event: only Lane 4's fields, only string place values, nothing empty. */
export function presenceReport(sessionId: string, agentName: string, event: PresenceEvent): PresenceReport {
  const report: PresenceReport = { session_id: sessionId, actor: { kind: "agent", name: agentName.slice(0, 128) }, status: event.status ?? "working" };
  const place: Record<string, string> = {};
  for (const key of PRESENCE_PLACE_KEYS) {
    const value = event.place?.[key];
    if (key === "surface" && (!place.cabinet || (value !== "plate" && value !== "door"))) continue;
    if (typeof value === "string" && value.trim() && value.length <= 128) place[key] = value;
  }
  if (Object.keys(place).length > 0) report.place = place;
  if (event.targetId && Buffer.byteLength(event.targetId) <= 256) report.target_id = event.targetId;
  if (event.caption) report.caption = event.caption.slice(0, 256);
  // Leave room in the service's 7,000-byte notification for its envelope,
  // identity, timestamps and duplicated session id. Never truncate target IDs.
  if (Buffer.byteLength(JSON.stringify(report)) > 5_000) delete report.place;
  if (Buffer.byteLength(JSON.stringify(report)) > 5_000) delete report.caption;
  return report;
}

export class StudioPresenceReporter implements PresenceReporter {
  private closing: Promise<void> | undefined;
  private readonly working = new AbortController();
  private disabled: string | undefined;
  private lastByScope = new Map<string, LastScopeReport>();
  private scopeQueues = new Map<string, Promise<void>>();
  private inflight = new Set<Promise<void>>();
  private touched = new Map<string, Pick<PresenceEvent, "designId" | "projectId" | "orgId">>();
  private active = new Map<string, ActivePresence>();
  private keepaliveTimer: NodeJS.Timeout | undefined;
  private readonly sessionId: string;
  private get agentName(): string {
    return this.opts.agentName ?? this.studio.agentName;
  }
  private readonly readOnly: boolean;
  private readonly minIntervalMs: number;
  private readonly keepaliveIntervalMs: number;
  private readonly idleTimeoutMs: number;
  private readonly now: () => number;

  constructor(private readonly studio: ServiceClient, private readonly opts: PresenceOptions = {}) {
    this.sessionId = opts.sessionId && Buffer.byteLength(opts.sessionId) <= 128 ? opts.sessionId : studio.sessionId;
    this.readOnly = opts.readOnly ?? false;
    this.minIntervalMs = opts.minIntervalMs ?? 2_000;
    this.keepaliveIntervalMs = opts.keepaliveIntervalMs ?? DEFAULT_KEEPALIVE_INTERVAL_MS;
    this.idleTimeoutMs = opts.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
    this.now = opts.now ?? (() => Date.now());
  }

  get disabledReason(): string | undefined {
    return this.disabled ?? (this.readOnly ? "read-only server" : undefined);
  }

  heartbeat(event: PresenceEvent): void {
    if (this.closing || this.disabled || this.readOnly) return;
    const report = presenceReport(this.sessionId, this.agentName, event);
    const fingerprint = `${report.status}:${JSON.stringify(report.place ?? {})}:${report.target_id ?? ""}`;
    const now = this.now();
    const scopeKey = JSON.stringify([event.projectId, event.designId]);
    this.pruneExpiredDedup(now);

    // Never throttle `idle` or status/place transitions; only deduplicate consecutive equivalent active reports per scope.
    const prev = this.lastByScope.get(scopeKey);
    if (report.status !== "idle" && prev !== undefined && prev.fingerprint === fingerprint && now - prev.sentAt < this.minIntervalMs) {
      const current = this.active.get(scopeKey);
      if (current) {
        current.lastActivityAt = now;
        this.scheduleKeepalive();
      }
      return;
    }

    if (report.status === "idle") {
      this.touched.delete(scopeKey);
      this.active.delete(scopeKey);
      this.lastByScope.delete(scopeKey);
      this.scheduleKeepalive();
    } else {
      const scope = { designId: event.designId, projectId: event.projectId, orgId: event.orgId };
      this.lastByScope.set(scopeKey, { fingerprint, sentAt: now });
      this.touched.set(scopeKey, scope);
      if (this.keepaliveIntervalMs > 0 && this.idleTimeoutMs > 0) {
        this.active.set(scopeKey, { scope, report, fingerprint, lastActivityAt: now, lastSentAt: now });
        this.scheduleKeepalive();
      }
    }
    this.send(scopeKey, event, report);
  }

  private pruneExpiredDedup(now: number): void {
    for (const [scopeKey, entry] of this.lastByScope.entries()) {
      if (!this.active.has(scopeKey) && now - entry.sentAt >= this.minIntervalMs) {
        this.lastByScope.delete(scopeKey);
      }
    }
  }

  private scheduleKeepalive(): void {
    if (this.keepaliveTimer) {
      clearTimeout(this.keepaliveTimer);
      this.keepaliveTimer = undefined;
    }
    if (this.closing || this.disabled || this.readOnly || this.active.size === 0 || this.keepaliveIntervalMs <= 0 || this.idleTimeoutMs <= 0) {
      return;
    }
    const now = this.now();
    let earliest = Infinity;
    for (const entry of this.active.values()) {
      const idleAt = entry.lastActivityAt + this.idleTimeoutMs;
      const refreshAt = entry.lastSentAt + this.keepaliveIntervalMs;
      const next = Math.min(idleAt, refreshAt);
      if (next < earliest) earliest = next;
    }
    const delay = Math.max(1, earliest - now);
    this.keepaliveTimer = setTimeout(() => {
      this.keepaliveTimer = undefined;
      this.onKeepaliveTick();
    }, delay).unref();
  }

  private onKeepaliveTick(): void {
    if (this.closing || this.disabled || this.readOnly) {
      this.stopKeepalive();
      return;
    }
    const now = this.now();
    for (const [scopeKey, entry] of [...this.active.entries()]) {
      if (now - entry.lastActivityAt >= this.idleTimeoutMs) {
        this.active.delete(scopeKey);
        this.touched.delete(scopeKey);
        this.lastByScope.delete(scopeKey);
        this.send(scopeKey, entry.scope, presenceReport(this.sessionId, this.agentName, { ...entry.scope, tool: "idle", status: "idle" }));
      } else if (now - entry.lastSentAt >= this.keepaliveIntervalMs) {
        entry.lastSentAt = now;
        this.lastByScope.set(scopeKey, { fingerprint: entry.fingerprint, sentAt: now });
        this.send(scopeKey, entry.scope, entry.report);
      }
    }
    this.pruneExpiredDedup(now);
    this.scheduleKeepalive();
  }

  private stopKeepalive(): void {
    if (this.keepaliveTimer) {
      clearTimeout(this.keepaliveTimer);
      this.keepaliveTimer = undefined;
    }
    this.active.clear();
  }

  /** Serialize sends per design scope so a delayed `idle` can never overtake a newer `working` report. */
  private send(scopeKey: string, event: Pick<PresenceEvent, "designId" | "projectId" | "orgId">, report: PresenceReport): void {
    const post = (): Promise<void> => {
      if (this.disabled || this.readOnly) return Promise.resolve();
      if (this.closing && report.status !== "idle") return Promise.resolve();
      return this.studio
        .post(`/v2/designs/${encodeURIComponent(event.designId)}/presence`, report, {
          orgId: event.orgId, projectId: event.projectId, timeoutMs: 3_000,
          ...(report.status === "idle" ? {} : { signal: this.working.signal }),
        })
        .then(() => undefined)
        .catch((err: unknown) => {
          if (err instanceof ApiError && DISABLING_STATUSES.has(err.status)) {
            this.disabled = `presence endpoint unavailable (${err.status})`;
            this.stopKeepalive();
          }
          return this.opts.onError?.(err instanceof Error ? err.message : String(err));
        })
        .catch(() => undefined); // A failing log sink must not reject a fire-and-forget report.
    };
    const prev = this.scopeQueues.get(scopeKey);
    const run = prev ? prev.then(post) : post();
    const tracked = run.finally(() => {
      this.inflight.delete(tracked);
      if (this.scopeQueues.get(scopeKey) === tracked) this.scopeQueues.delete(scopeKey);
    });
    this.scopeQueues.set(scopeKey, tracked);
    this.inflight.add(tracked);
  }

  async flush(): Promise<void> {
    await Promise.allSettled([...this.inflight]);
  }

  close(): Promise<void> {
    this.closing ??= this.shutdown();
    return this.closing;
  }

  private async shutdown(): Promise<void> {
    this.stopKeepalive();
    // Preserve ordering, but leave time for idle within the CLI's two-second deadline.
    const drain = setTimeout(() => this.working.abort(), 1_000).unref();
    try {
      await this.flush();
    } finally {
      clearTimeout(drain);
    }
    if (!this.disabled && !this.readOnly) {
      for (const [scopeKey, scope] of this.touched.entries()) {
        this.send(scopeKey, scope, presenceReport(this.sessionId, this.agentName, { ...scope, tool: "shutdown", status: "idle" }));
      }
    }
    this.touched.clear();
    this.lastByScope.clear();
    await this.flush();
  }
}

export class NoopPresenceReporter implements PresenceReporter {
  readonly disabledReason = "presence disabled";
  heartbeat(): void {}
  async flush(): Promise<void> {}
  async close(): Promise<void> {}
}
