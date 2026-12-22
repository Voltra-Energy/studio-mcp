import { describe, expect, it, vi } from "vitest";
import { createClients } from "../src/client/http.js";
import { loadConfig } from "../src/config.js";
import { PRESENCE_PLACE_KEYS, presenceReport, StudioPresenceReporter, type PresenceReport } from "../src/middleware/presence.js";
import { BASE, DESIGN, MockApi, SITE_VRN } from "./helpers/mock-api.js";
import { call, testServer } from "./helpers/server.js";

const REPORT_KEYS = ["session_id", "actor", "status", "place", "target_id", "caption"];

function reporter(api: MockApi, now: () => number, extra: { readOnly?: boolean; sessionId?: string } = {}) {
  const config = loadConfig({ env: { VOLTRA_ENV: "dev", VOLTRA_API_URL: BASE, VOLTRA_API_KEY: "vk_presence_test_key_000", HOME: "/tmp" } });
  const clients = createClients(config, api.fetch);
  return new StudioPresenceReporter(clients.studio, { now, minIntervalMs: 1000, sessionId: extra.sessionId ?? "agent-1", agentName: "Claude (Studio MCP)", ...(extra.readOnly !== undefined ? { readOnly: extra.readOnly } : {}) });
}

function reports(api: MockApi): PresenceReport[] {
  return api.calls.filter((c) => c.path.endsWith("/presence")).map((c) => c.body as PresenceReport);
}

describe("presence heartbeats", () => {
  it("posts a heartbeat and disables itself after a 404 without failing the caller", async () => {
    const api = new MockApi();
    const r = reporter(api, () => 1000);
    r.heartbeat({ designId: DESIGN, tool: "studio_inspect", place: { context: "sld" } });
    await r.flush();
    expect(api.presenceCalls).toBe(1);
    expect(r.disabledReason).toContain("404");
    r.heartbeat({ designId: DESIGN, tool: "studio_inspect", place: { context: "map" } });
    await r.flush();
    expect(api.presenceCalls).toBe(1);
  });

  it("contains logger failures when a background heartbeat fails", async () => {
    const api = new MockApi();
    const { server } = testServer(api, { realPresence: true, log: () => { throw new Error("log unavailable"); } });
    server.presence.heartbeat({ designId: DESIGN, tool: "studio_inspect" });
    await vi.waitFor(() => expect(server.presence.disabledReason).toContain("404"));
    await server.close();
  });

  it("disables itself after a 403 too", async () => {
    const api = new MockApi();
    api.presenceStatus = 403;
    const r = reporter(api, () => 1000);
    r.heartbeat({ designId: DESIGN, tool: "studio_inspect" });
    await r.flush();
    expect(r.disabledReason).toContain("403");
    r.heartbeat({ designId: DESIGN, tool: "studio_inspect" });
    await r.flush();
    expect(api.presenceCalls).toBe(1);
  });

  it("sends exactly the report body POST /v2/designs/:design_id/presence accepts, throttling identical reports", async () => {
    const api = new MockApi();
    api.presenceStatus = 204;
    let t = 0;
    const r = reporter(api, () => t);
    const event = { designId: DESIGN, tool: "studio_mutate", place: { context: "map", mode: "2d", site: SITE_VRN, cabinet: undefined, node: "" }, targetId: "bld_1", caption: "studio_mutate (map)" };
    r.heartbeat(event);
    r.heartbeat(event);
    t = 500;
    r.heartbeat(event);
    t = 1500;
    r.heartbeat(event);
    await r.flush();
    expect(api.presenceCalls).toBe(2);
    const body = reports(api)[0]!;
    expect(body).toEqual({
      session_id: "agent-1",
      actor: { kind: "agent", name: "Claude (Studio MCP)" },
      status: "working",
      place: { context: "map", mode: "2d", site: SITE_VRN },
      target_id: "bld_1",
      caption: "studio_mutate (map)",
    });
    expect(Object.keys(body).every((k) => REPORT_KEYS.includes(k))).toBe(true);
    expect(r.disabledReason).toBeUndefined();
  });

  it("uses VOLTRA_SESSION_ID as the session id when the server is built from the environment", async () => {
    const api = new MockApi();
    api.presenceStatus = 204;
    api.on("GET", "/voltra-studio/v2/designs/{id}/single-line-diagram", () => ({ data: { attributes: { topology: { nodes: [], edges: [] }, validations: [] } } }));
    const { server } = testServer(api, { realPresence: true, env: { VOLTRA_SESSION_ID: "mcp-session-123" } });
    await call(server, "studio_inspect", { view: "sld", design_id: DESIGN });
    await server.presence.flush();
    expect(reports(api)[0]).toMatchObject({ session_id: "mcp-session-123", actor: { kind: "agent" } });
    const other = testServer(api, { realPresence: true });
    await call(other.server, "studio_inspect", { view: "sld", design_id: DESIGN });
    await other.server.presence.flush();
    expect(reports(api)[1]!.session_id).toMatch(/^[0-9a-f-]{36}$/);
  });

  it("skips heartbeats entirely on a --read-only server", async () => {
    const api = new MockApi();
    api.presenceStatus = 204;
    const r = reporter(api, () => 1000, { readOnly: true });
    r.heartbeat({ designId: DESIGN, tool: "studio_inspect", place: { context: "sld" } });
    await r.close();
    expect(api.presenceCalls).toBe(0);
    expect(r.disabledReason).toContain("read-only");
    api.on("GET", "/voltra-studio/v2/designs/{id}/single-line-diagram", () => ({ data: { attributes: { topology: { nodes: [], edges: [] }, validations: [] } } }));
    const { server } = testServer(api, { realPresence: true, readOnly: true });
    await call(server, "studio_inspect", { view: "sld", design_id: DESIGN });
    await server.close();
    expect(api.presenceCalls).toBe(0);
  });

  it("reports idle for every touched design on close()", async () => {
    const api = new MockApi();
    api.presenceStatus = 204;
    const r = reporter(api, () => 1000);
    r.heartbeat({ designId: DESIGN, tool: "studio_inspect", place: { context: "sld" } });
    r.heartbeat({ designId: "55555555-5555-4555-8555-555555555555", tool: "studio_inspect", place: { context: "map" } });
    await r.close();
    const all = reports(api);
    expect(all).toHaveLength(4);
    expect(all.slice(2)).toEqual([
      { session_id: "agent-1", actor: { kind: "agent", name: "Claude (Studio MCP)" }, status: "idle" },
      { session_id: "agent-1", actor: { kind: "agent", name: "Claude (Studio MCP)" }, status: "idle" },
    ]);
    expect(api.calls.filter((c) => c.path.endsWith("/presence")).map((c) => c.path.split("/")[4])).toEqual([DESIGN, "55555555-5555-4555-8555-555555555555", DESIGN, "55555555-5555-4555-8555-555555555555"]);
  });

  it("fires from tool calls without blocking the result, placing the agent in the design's context", async () => {
    const api = new MockApi();
    api.presenceStatus = 204;
    api.on("GET", "/voltra-studio/v2/designs/{id}/single-line-diagram", () => ({ data: { attributes: { topology: { nodes: [], edges: [] }, validations: [] } } }));
    const config = loadConfig({ env: { VOLTRA_ENV: "dev", VOLTRA_API_URL: BASE, VOLTRA_API_KEY: "vk_presence_test_key_000", HOME: "/tmp" } });
    const presence = new StudioPresenceReporter(createClients(config, api.fetch).studio, { minIntervalMs: 0 });
    const { server } = testServer(api, { presence });
    const r = await call(server, "studio_inspect", { view: "sld", design_id: DESIGN });
    expect(r.isError).toBe(false);
    await presence.flush();
    const hb = api.calls.find((c) => c.path.endsWith("/presence"))!;
    expect(hb.path).toBe(`/voltra-studio/v2/designs/${DESIGN}/presence`);
    expect(hb.body).toMatchObject({ status: "working", place: { context: "sld", mode: "diagram", site: SITE_VRN }, caption: "studio_inspect (sld)" });
    expect(hb.body).not.toHaveProperty("studio_url");
  });
});

it("waits for outstanding working reports before idle and ignores later touches", async () => {
  const api = new MockApi();
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  const arrivals: string[] = [];
  api.on("POST", "/voltra-studio/v2/designs/{id}/presence", async c => {
    const status = (c.body as PresenceReport).status;
    if (status === "working") await pending;
    arrivals.push(status);
    return new Response(null, { status: 204 });
  });
  const r = reporter(api, Date.now);
  r.heartbeat({ designId: DESIGN, tool: "studio_inspect" });
  const closing = r.close();
  r.heartbeat({ designId: DESIGN, tool: "studio_mutate", place: { context: "map" } });
  expect(reports(api).map(b => b.status)).toEqual(["working"]);
  release();
  await Promise.all([closing, r.close()]);
  expect(arrivals).toEqual(["working", "idle"]);
});

it("renews while a design call is blocked, sustains heartbeats while thinking, and transitions to idle on inactivity", async () => {
  vi.useFakeTimers();
  try {
    const api = new MockApi();
    api.presenceStatus = 204;
    const { server } = testServer(api, { realPresence: true });
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    api.on("GET", "/voltra-studio/v2/designs/{id}/single-line-diagram", async () => {
      await pending;
      return { data: { attributes: { topology: {}, validations: [] } } };
    });
    const result = call(server, "studio_inspect", { view: "sld", design_id: DESIGN });
    await vi.advanceTimersByTimeAsync(12_000);
    expect(reports(api).map(r => r.status)).toEqual(["working", "working"]);
    release();
    expect((await result).isError).toBe(false);
    const afterCall = reports(api).length;
    const beforeIdleMs = 180_000 - 1;
    await vi.advanceTimersByTimeAsync(beforeIdleMs);
    const duringThinking = reports(api).slice(afterCall);
    expect(duringThinking).toHaveLength(Math.floor(beforeIdleMs / 8_000));
    expect(duringThinking.every((r) => r.status === "working")).toBe(true);
    expect(duringThinking[0]!.place).toMatchObject({ context: "sld", mode: "diagram", site: SITE_VRN });
    await vi.advanceTimersByTimeAsync(1);
    expect(reports(api).at(-1)?.status).toBe("idle");
    const idleCount = reports(api).length;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(reports(api)).toHaveLength(idleCount);
    // Closing after already transitioning to idle does not send duplicate idle
    await server.close();
    expect(reports(api)).toHaveLength(idleCount);
  } finally {
    vi.useRealTimers();
  }
});

describe("sustained presence keepalive", () => {
  it("resets the idle timer when a new tool heartbeat arrives and clears immediately on close()", async () => {
    vi.useFakeTimers();
    try {
      const api = new MockApi();
      api.presenceStatus = 204;
      const config = loadConfig({ env: { VOLTRA_ENV: "dev", VOLTRA_API_URL: BASE, VOLTRA_API_KEY: "vk_presence_test_key_000", HOME: "/tmp" } });
      const clients = createClients(config, api.fetch);
      const r = new StudioPresenceReporter(clients.studio, {
        sessionId: "agent-sustained",
        agentName: "Claude (Studio MCP)",
        minIntervalMs: 1_000,
        keepaliveIntervalMs: 8_000,
        idleTimeoutMs: 45_000,
      });

      r.heartbeat({ designId: DESIGN, tool: "studio_inspect", place: { context: "map" }, caption: "inspect" });
      await vi.advanceTimersByTimeAsync(24_000);
      // t=0 initial + t=8s + t=16s + t=24s
      expect(reports(api).map(x => x.status)).toEqual(["working", "working", "working", "working"]);

      // New tool call at t=24s resets the 45s idle window and updates place/caption
      r.heartbeat({ designId: DESIGN, tool: "studio_mutate", place: { context: "sld" }, caption: "mutate" });
      await vi.advanceTimersByTimeAsync(17_000);
      // Still active at t=41s (17s after second heartbeat): t=24s new + t=32s + t=40s
      const recent = reports(api).slice(4);
      expect(recent.map(x => x.status)).toEqual(["working", "working", "working"]);
      expect(recent.every(x => x.place?.context === "sld" && x.caption === "mutate")).toBe(true);

      // Closing clears the keepalive immediately and sends idle once
      await r.close();
      expect(reports(api).at(-1)?.status).toBe("idle");
      const finalCount = reports(api).length;
      await vi.advanceTimersByTimeAsync(60_000);
      expect(reports(api)).toHaveLength(finalCount);
    } finally {
      vi.useRealTimers();
    }
  });

  it("never throttles idle or status changes and stops keepalive on 401/404", async () => {
    vi.useFakeTimers();
    try {
      const api = new MockApi();
      api.presenceStatus = 204;
      const config = loadConfig({ env: { VOLTRA_ENV: "dev", VOLTRA_API_URL: BASE, VOLTRA_API_KEY: "vk_presence_test_key_000", HOME: "/tmp" } });
      const clients = createClients(config, api.fetch);
      const r = new StudioPresenceReporter(clients.studio, {
        sessionId: "agent-stop",
        minIntervalMs: 5_000,
        keepaliveIntervalMs: 8_000,
        idleTimeoutMs: 45_000,
      });

      r.heartbeat({ designId: DESIGN, tool: "studio_inspect", place: { context: "map" } });
      // Status change working -> thinking within minIntervalMs must not be throttled
      await vi.advanceTimersByTimeAsync(100);
      r.heartbeat({ designId: DESIGN, tool: "studio_inspect", status: "thinking", place: { context: "map" } });
      // Explicit idle immediately after within minIntervalMs must never be throttled and must stop keepalive
      await vi.advanceTimersByTimeAsync(100);
      r.heartbeat({ designId: DESIGN, tool: "done", status: "idle" });
      await r.flush();
      expect(reports(api).map(x => x.status)).toEqual(["working", "thinking", "idle"]);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(reports(api)).toHaveLength(3);

      // Repeated explicit idle within minIntervalMs is also never throttled
      r.heartbeat({ designId: DESIGN, tool: "done", status: "idle" });
      await r.flush();
      expect(reports(api)).toHaveLength(4);

      // 401 and 404 disable keepalive immediately so no further ticks fire
      for (const status of [401, 404]) {
        const apiErr = new MockApi();
        apiErr.presenceStatus = status;
        const rErr = new StudioPresenceReporter(createClients(config, apiErr.fetch).studio, {
          sessionId: `agent-${status}`,
          minIntervalMs: 1_000,
          keepaliveIntervalMs: 8_000,
          idleTimeoutMs: 45_000,
        });
        rErr.heartbeat({ designId: DESIGN, tool: "studio_inspect" });
        await rErr.flush();
        expect(rErr.disabledReason).toContain(String(status));
        expect(apiErr.presenceCalls).toBe(1);
        await vi.advanceTimersByTimeAsync(60_000);
        expect(apiErr.presenceCalls).toBe(1);
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("deduplicates only consecutive equivalent reports per scope (map -> sld -> map updates keepalive to map)", async () => {
    vi.useFakeTimers();
    try {
      const api = new MockApi();
      api.presenceStatus = 204;
      const config = loadConfig({ env: { VOLTRA_ENV: "dev", VOLTRA_API_URL: BASE, VOLTRA_API_KEY: "vk_presence_test_key_000", HOME: "/tmp" } });
      const r = new StudioPresenceReporter(createClients(config, api.fetch).studio, {
        sessionId: "agent-switch",
        minIntervalMs: 2_000,
        keepaliveIntervalMs: 8_000,
        idleTimeoutMs: 45_000,
      });

      r.heartbeat({ designId: DESIGN, tool: "studio_inspect", place: { context: "map" } });
      await vi.advanceTimersByTimeAsync(200);
      r.heartbeat({ designId: DESIGN, tool: "studio_inspect", place: { context: "sld" } });
      await vi.advanceTimersByTimeAsync(200);
      // Returning to map within minIntervalMs must NOT be throttled and must replace sld as active keepalive place
      r.heartbeat({ designId: DESIGN, tool: "studio_inspect", place: { context: "map" } });
      await r.flush();
      expect(reports(api).map(x => x.place?.context)).toEqual(["map", "sld", "map"]);

      // Keepalive 8s later must refresh `map`, not stale `sld`
      await vi.advanceTimersByTimeAsync(8_000);
      expect(reports(api).map(x => x.place?.context)).toEqual(["map", "sld", "map", "map"]);
      await r.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("serializes sends per scope so a delayed automatic idle never overtakes a newer working report", async () => {
    vi.useFakeTimers();
    try {
      const api = new MockApi();
      let releaseIdle!: () => void;
      const idlePending = new Promise<void>(resolve => { releaseIdle = resolve; });
      const arrivals: string[] = [];
      api.on("POST", "/voltra-studio/v2/designs/{id}/presence", async c => {
        const status = (c.body as PresenceReport).status;
        if (status === "idle") await idlePending;
        arrivals.push(status);
        return new Response(null, { status: 204 });
      });

      const config = loadConfig({ env: { VOLTRA_ENV: "dev", VOLTRA_API_URL: BASE, VOLTRA_API_KEY: "vk_presence_test_key_000", HOME: "/tmp" } });
      const r = new StudioPresenceReporter(createClients(config, api.fetch).studio, {
        sessionId: "agent-serial",
        minIntervalMs: 1_000,
        keepaliveIntervalMs: 8_000,
        idleTimeoutMs: 10_000,
      });

      r.heartbeat({ designId: DESIGN, tool: "studio_inspect", place: { context: "map" } });
      await r.flush();
      expect(arrivals).toEqual(["working"]);

      // Advance past idleTimeoutMs so automatic idle starts and hangs in-flight
      await vi.advanceTimersByTimeAsync(10_500);
      // New tool call arrives while automatic idle is still in-flight
      r.heartbeat({ designId: DESIGN, tool: "studio_mutate", place: { context: "sld" } });
      // Release the delayed idle; working must arrive AFTER idle
      releaseIdle();
      await r.flush();
      expect(arrivals.slice(-2)).toEqual(["idle", "working"]);
      await r.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("preserves Follow arrival place keys (entity, sheet, finding, panel, subtab)", () => {
    const report = presenceReport("s", "agent", {
      designId: DESIGN,
      tool: "studio_inspect",
      place: {
        context: "controls",
        entity: "bld_1",
        sheet: "sheet-01",
        finding: "nec-110-26",
        panel: "deliver",
        subtab: "package",
      },
    });
    expect(report.place).toEqual({
      context: "controls",
      entity: "bld_1",
      sheet: "sheet-01",
      finding: "nec-110-26",
      panel: "deliver",
      subtab: "package",
    });
  });

  it("tracks independent idle timeouts per design when multiple designs are touched", async () => {
    vi.useFakeTimers();
    try {
      const api = new MockApi();
      api.presenceStatus = 204;
      const config = loadConfig({ env: { VOLTRA_ENV: "dev", VOLTRA_API_URL: BASE, VOLTRA_API_KEY: "vk_presence_test_key_000", HOME: "/tmp" } });
      const r = new StudioPresenceReporter(createClients(config, api.fetch).studio, {
        sessionId: "agent-multi",
        minIntervalMs: 1_000,
        keepaliveIntervalMs: 10_000,
        idleTimeoutMs: 25_000,
      });
      const DESIGN_B = "55555555-5555-4555-8555-555555555555";
      r.heartbeat({ designId: DESIGN, tool: "studio_inspect", place: { context: "map" } });
      await vi.advanceTimersByTimeAsync(15_000);
      r.heartbeat({ designId: DESIGN_B, tool: "studio_inspect", place: { context: "sld" } });
      // At t=26s: DESIGN has been inactive 26s (>= 25s -> idle), DESIGN_B only 11s (still working)
      await vi.advanceTimersByTimeAsync(11_000);
      const callsByDesign = (id: string) =>
        api.calls.filter((c) => c.path === `/voltra-studio/v2/designs/${id}/presence`).map((c) => (c.body as PresenceReport).status);
      expect(callsByDesign(DESIGN).at(-1)).toBe("idle");
      expect(callsByDesign(DESIGN_B).at(-1)).toBe("working");
      // At t=41s: DESIGN_B hits 26s inactivity -> idle
      await vi.advanceTimersByTimeAsync(15_000);
      expect(callsByDesign(DESIGN_B).at(-1)).toBe("idle");
      await r.close();
    } finally {
      vi.useRealTimers();
    }
  });
});

it("reports a resolved cabinet and door and keeps the event within budget", async () => {
  const api = new MockApi();
  api.presenceStatus = 204;
  const cabinets = { cabinets: [{ id: "cab:1", tag: "CP-01" }] };
  api.designs.get(DESIGN)!.data.cabinets = cabinets;
  api.on("GET", "/voltra-studio/v2/designs/{id}/cabinets", () => ({ data: { attributes: { cabinets } } }));
  const { server } = testServer(api, { realPresence: true });
  const r = await call(server, "studio_inspect", { view: "cabinet", design_id: DESIGN, cabinet_id: "CP-01", surface: "door" });
  expect(r.json.studio_url).toContain("cabinet=cab%3A1&surface=door");
  await server.presence.flush();
  expect(reports(api)[0]?.place).toMatchObject({ cabinet: "cab:1", surface: "door" });
  const place = Object.fromEntries(PRESENCE_PLACE_KEYS.map(k => [k, "界".repeat(128)]));
  const report = presenceReport("s", "agent", { designId: DESIGN, tool: "test", place, caption: "⚡".repeat(5000) });
  expect(Buffer.byteLength(JSON.stringify(report))).toBeLessThan(7000);
});
