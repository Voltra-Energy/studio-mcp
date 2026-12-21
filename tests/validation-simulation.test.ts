import { describe, expect, it } from "vitest";
import { DESIGN, envelope, listEnvelope, MockApi } from "./helpers/mock-api.js";
import { call, testServer } from "./helpers/server.js";

const base = "/voltra-studio/v2/designs/{id}";
const optionId = "55555555-5555-4555-8555-555555555555";
const validate = { design_id: DESIGN, action: "validate" };
const simulate = { design_id: DESIGN, action: "simulate" };

describe("validate", () => {
  it("ranks full findings, preserving citations, subjects, fixes and coverage", async () => {
    const api = new MockApi();
    const gap = { source: "catalog", section: "unlinked", title: "No part", fix: { label: "Bind part", href: "/parts" } };
    const endpoints = {
      health: { score: 61, grade: "C", deductions: [{ kind: "error", blocking: true, input: "sld", label: "Missing ground", element_ids: ["G"], citation: "Rule 5" }] },
      coverage: { items: [gap], unavailable: ["cost"] },
      "single-line-diagram": { validations: [
        ...Array.from({ length: 6 }, (_, i) => ({ severity: "info", message: `Label ${i}` })),
        { severity: "high", affectedEdgeIds: ["e"], label: "Cable", suggestion: "Review cable" },
      ] },
      "duty-check": { rows: [{ verdict: "pass" }, { verdict: "fail", node_id: "breaker", label: "CB", check: "interrupting" }] },
      controls: { controls: {}, findings: [{ severity: "error", subject: { id: "plc" }, message: "Unpowered", hint: "Connect supply" }] },
      cabinets: { cabinets: {}, stale: true, findings: [{ severity: "warning", cabinet_id: "cp", message: "No feed" }] },
      wiring: { findings: [] },
    };
    for (const [key, attrs] of Object.entries(endpoints)) api.on("GET", `${base}/${key}`, () => envelope(key, "x", attrs));
    api.on("POST", `${base}/studies:run`, c => envelope("study", "x", {
      status: "completed", violations: (c.body as {type: string}).type === "load_flow"
        ? [{ severity: "warning", affectedNodeIds: ["load"], message: "Voltage", suggested_fix: "Check tap" }] : [],
    }));
    const { json, isError } = await call(testServer(api).server, "studio_analyze", validate);
    expect(isError).toBe(false);
    expect(json).toMatchObject({ grade: "C", health_score: 61, studio_url: expect.stringContaining(DESIGN) });
    const backlog = json.repair_backlog as {severity: string}[];
    expect(backlog.map(r => r.severity)).toEqual(["critical", "critical", "critical", "high", "warning", "warning", ...Array(6).fill("info")]);
    expect(backlog).toEqual(expect.arrayContaining([
      expect.objectContaining({ entity_id: "G", section: "sld", citation: "Rule 5", issue: "Missing ground" }),
      expect.objectContaining({ entity_id: "breaker", section: "electrical", severity: "critical" }),
      expect.objectContaining({ entity_id: "e", suggested_fix: "Review cable" }),
      expect.objectContaining({ entity_id: "load", suggested_fix: "Check tap" }),
      expect.objectContaining({ entity_id: "plc", section: "controls", suggested_fix: "Connect supply" }),
      expect.objectContaining({ entity_id: "cp", section: "cabinets" }),
    ]));
    expect(json.coverage_gaps).toEqual([gap, { source: "cost", section: "unavailable" }, { source: "cabinet_check", section: "stale" }]);
    expect(json.next_recommended_steps).toContainEqual(expect.stringMatching(/critical/));
  });

  it("retains priority repairs and counts all findings while limiting info to the first 15", async () => {
    const validations = [
      ...Array.from({ length: 1000 }, (_, i) => ({ severity: "info", message: `Label ${i}` })),
      { severity: "warning", message: "Check feed" }, { severity: "high", message: "Cable" },
      { severity: "error", message: "Overload", details: "x".repeat(20_000) },
    ];
    const api = new MockApi().on("GET", `${base}/single-line-diagram`, () => envelope("sld", "x", { validations }));
    const { json, text } = await call(testServer(api).server, "studio_analyze", validate);
    expect(Buffer.byteLength(text)).toBeLessThan(16 * 1024);
    expect(json).toMatchObject({
      counts: { critical: 1, high: 1, warning: 1, info: 1000 }, omitted_info_count: 985, omitted_repair_count: 985,
      repair_backlog: [
        { issue: "Overload", truncated: true }, { issue: "Cable" }, { issue: "Check feed" },
        ...Array.from({ length: 15 }, (_, i) => ({ issue: `Label ${i}` })),
      ],
    });
  });

  it.each(["warnings", "gaps"])("keeps large lists of %s inline with accurate omission counts", async source => {
    const rows = Array.from({ length: 500 }, (_, i) => ({ severity: "warning", message: `${i} ${"⚡".repeat(100)}` }));
    const api = new MockApi();
    api.on("GET", `${base}/single-line-diagram`, () => envelope("sld", "x", { validations: source === "warnings" ? rows : [] }));
    api.on("GET", `${base}/coverage`, () => envelope("c", "x", { items: source === "gaps" ? rows : [] }));
    const { json, text } = await call(testServer(api).server, "studio_analyze", validate);
    expect(Buffer.byteLength(text)).toBeLessThan(16 * 1024);
    expect(json).not.toHaveProperty("artifact");
    expect(json.counts).toMatchObject({ warning: source === "warnings" ? rows.length : 0 });
    const repairs = json.repair_backlog as unknown[];
    const gaps = json.coverage_gaps as unknown[];
    expect(json.omitted_repair_count).toBe((source === "warnings" ? rows.length : 0) - repairs.length);
    // The seven unmocked checks also report gaps.
    expect(json.omitted_coverage_gap_count).toBe((source === "gaps" ? rows.length : 0) + 7 - gaps.length);
    expect(source === "warnings" ? repairs.length : gaps.length).toBeGreaterThan(0);
  });

  it("rechecks stored placement geometry and marks incomplete checks in read-only mode", async () => {
    const api = new MockApi();
    const common = { baseM: 0, facingDeg: 0, levelId: "L", envelope: { widthM: 1, depthM: 1, heightM: 2 } };
    api.addDesign({ id: DESIGN }).data.layout = { placements: [
      { ...common, at: [0, 0], id: "eq1", tag: "P1", electrical: { voltsToGround: 120, condition: 1 } },
      { ...common, at: [1.2, 0], id: "eq2", tag: "P2" },
    ] };
    api.on("GET", `${base}/studies`, () => listEnvelope([{ id: "r1", attributes: { study_type: "load_flow" } }]));
    api.on("GET", `${base}/studies/r1`, () => envelope("r1", "x", { status: "completed", violations: [{ severity: "error", message: "Overload" }] }));
    const { json } = await call(testServer(api, { readOnly: true }).server, "studio_analyze", validate);
    expect(json.health_score).toBeNull();
    expect(json.repair_backlog).toMatchObject([
      { issue: "Overload", severity: "critical" },
      { section: "interior", entity_id: "eq1", issue: expect.stringContaining("obstructed") },
    ]);
    expect(json.coverage_gaps).toContainEqual(expect.objectContaining({ entity_id: "eq2" }));
    expect(json.coverage_gaps).toContainEqual(expect.objectContaining({ source: "coverage", section: "unavailable" }));
    expect(api.calls.every(c => c.method === "GET")).toBe(true);
  });
});

const runs = `${base}/simulation-runs`;
const kpis = {
  solar: { annualKwh: 9000 }, dispatch: { batteryChargeKwh: 100, peakDemandKw: 470 },
  outage: { survivedFraction: 0.98, minHoursCarried: 8 }, financial: { npv: 0, irr: 0.21 },
};
const results = { ...kpis, solar: { ...kpis.solar, hourlyAcKw: Array(8760).fill(2) } };

describe("simulate and compare_options", () => {
  it.each(["pending", "running"])("reports a newer %s attempt alongside completed KPIs and staleness", async status => {
    const api = new MockApi();
    api.on("GET", runs, () => listEnvelope([
      { id: "new", attributes: { status } },
      { id: "done", attributes: { status: "completed" } },
      { id: "older", attributes: { status: "completed" } },
    ]));
    api.on("GET", `${runs}/done`, () => envelope("done", "x", { status: "completed", stale: true, stale_reason: "design_changed", results }));
    const { json, text } = await call(testServer(api, { readOnly: true }).server, "studio_analyze", simulate);
    expect(json).toMatchObject({ status: "completed", run_id: "done", stale: true, stale_reason: "design_changed", kpis });
    expect(json.newer_run).toEqual({ run_id: "new", status });
    expect(text).not.toContain("hourlyAcKw");
    expect(api.calls.every(c => c.method === "GET")).toBe(true);
  });

  it("follows pagination past newer failures and returns the last completed run", async () => {
    const api = new MockApi();
    api.on("GET", runs, c => new URL(c.url).searchParams.get("after") === "next"
      ? listEnvelope([{ id: "done", attributes: { status: "completed", results } }])
      : { data: [{ id: "bad", attributes: { status: "failed" } }], meta: { pagination: { has_more: true, cursors: { after: "next" } } } });
    expect((await call(testServer(api).server, "studio_analyze", simulate)).json).toMatchObject({
      run_id: "done", kpis, newer_run: { run_id: "bad", status: "failed" },
    });
  });

  it("retains the job id on a failed poll so callers can resume", async () => {
    const api = new MockApi().on("POST", runs, () => envelope("new", "x", { status: "pending" }));
    const result = await call(testServer(api).server, "studio_analyze", { ...simulate, force: true });
    expect(result.json).toMatchObject({ run_id: "new", status: "pending", poll_error: expect.stringContaining("404") });
    expect(api.calls.filter(c => c.method === "POST")).toHaveLength(1);
  });

  it("triggers once with the design location, polls by id and supports resuming without another write", async () => {
    const api = new MockApi();
    api.addDesign({ id: DESIGN }).data.project = { latitude: 42, longitude: -78 };
    api.on("POST", runs, () => envelope("new", "x", { status: "pending" }));
    api.on("GET", `${runs}/new`, () => envelope("new", "x", { status: "completed", results }));
    const { server } = testServer(api);
    const started = await call(server, "studio_analyze", { ...simulate, force: true, config: { annual_kwh: 5000 } });
    expect(started.json).toMatchObject({ run_id: "new", status: "completed", kpis });
    expect(api.calls.find(c => c.method === "POST")?.body).toEqual({ config: { latitude: 42, longitude: -78, annual_kwh: 5000 } });
    const resumed = await call(server, "studio_analyze", { ...simulate, run_id: "new" });
    expect(resumed.json).toEqual(started.json);
    expect(api.calls.filter(c => c.method === "POST")).toHaveLength(1);
  });

  it("reports missing and failed runs without fabricating KPIs, blocking triggers in read-only mode", async () => {
    const api = new MockApi().on("GET", runs, () => listEnvelope([]));
    const { server } = testServer(api, { readOnly: true });
    for (const trigger of [{ force: true }, { config: {} }]) {
      expect((await call(server, "studio_analyze", { ...simulate, ...trigger })).json.error).toBe("read_only");
    }
    expect(api.calls).toHaveLength(0);
    expect((await call(server, "studio_analyze", simulate)).json).toMatchObject({ status: "not_run", kpis: null });
    api.on("GET", `${runs}/bad`, () => envelope("bad", "x", { status: "failed", error: "failed input" }));
    expect((await call(server, "studio_analyze", { ...simulate, run_id: "bad" })).json).toMatchObject({ status: "failed", kpis: null, error: "failed input" });
  });

  it("compares named and id options in order, retaining partial data and rejecting duplicates", async () => {
    const api = new MockApi();
    api.on("GET", `${base}/health`, (_, p) => envelope("h", "x", { score: p.id === DESIGN ? 70 : 80, grade: "B" }));
    api.on("GET", `${base}/controls-estimate`, (_, p) => p.id === DESIGN
      ? envelope("e", "x", { budgetary_price_usd: 5000 }) : new Response(null, { status: 403 }));
    api.on("GET", runs, (_, p) => listEnvelope(p.id === DESIGN ? [{ id: "r1", attributes: { status: "completed", results } }] : []));
    const { server } = testServer(api, { readOnly: true });
    const compare = (design_ids: string[]) => call(server, "studio_analyze", { action: "compare_options", design_ids });
    const result = await compare([DESIGN, "Garlic BESS Option B"]);
    expect(result.text).not.toContain("newer_run");
    expect(result.json.options).toMatchObject([
      { design_id: DESIGN, health_score: 70, estimate: { budgetary_price_usd: 5000 }, simulation: { kpis }, unavailable: [] },
      { design_id: optionId, health_score: 80, estimate: null, simulation: { status: "not_run" }, unavailable: ["estimate"] },
    ]);
    expect((await compare([DESIGN])).json.error).toBe("invalid_params");
    expect((await compare([DESIGN, "Garlic Solar Package"])).json.error).toBe("invalid_params");
    expect(api.calls.every(c => c.method === "GET")).toBe(true);
  });
});
