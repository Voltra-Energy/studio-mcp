import { z } from "zod";
import { attributesOf, type DesignHandle, loadDesign, scopeOf, studioUrlFor, touch } from "../studio/context.js";
import type { LayoutModel } from "../studio/interior.js";
import { compareOptions, simulate } from "../studio/simulation.js";
import { dutyFindings, validationReport } from "../studio/validation.js";
import { type ToolContext, type ToolDefinition, ToolInputError } from "../types.js";
import { linkFindings, tally, topFindings } from "./studio_inspect.js";

const CHECKS = ["sld_validate", "load_flow", "short_circuit", "arc_flash", "protection", "duty", "controls_check", "cabinet_check", "wiring_check", "energy_sim", "health"] as const;
type Check = (typeof CHECKS)[number];
const DEFAULT_CHECKS: Check[] = ["sld_validate", "load_flow", "short_circuit", "duty", "controls_check", "cabinet_check", "health"];
const STUDY_TYPES: Partial<Record<Check, string>> = { load_flow: "load_flow", short_circuit: "short_circuit", arc_flash: "arc_flash", protection: "protection" };

const inputSchema = z.object({
  action: z.enum(["checks", "validate", "simulate", "compare_options"]).optional(),
  design_id: z.string().optional(),
  design_ids: z.array(z.string().min(1)).min(2).max(8).optional(),
  checks: z.array(z.enum(CHECKS)).min(1).optional(),
  topology_id: z.string().optional(),
  force: z.boolean().default(false),
  config: z.record(z.string(), z.unknown()).optional(),
  run_id: z.string().min(1).optional(),
  project_id: z.string().optional(),
  org_id: z.string().optional(),
});

type Input = z.infer<typeof inputSchema>;

interface CheckResult {
  check: Check;
  status: "pass" | "warn" | "error" | "pending" | "skipped" | "failed";
  errors: number;
  warnings: number;
  info?: number;
  detail?: Record<string, unknown>;
  findings?: Record<string, unknown>[];
  top?: ReturnType<typeof topFindings>;
  note?: string;
}

function statusOf(t: { errors: number; warnings: number }): CheckResult["status"] {
  return t.errors > 0 ? "error" : t.warnings > 0 ? "warn" : "pass";
}

function fromFindings(check: Check, findings: Record<string, unknown>[], detail?: Record<string, unknown>): CheckResult {
  const t = tally(findings);
  return { check, findings, status: statusOf(t), errors: t.errors, warnings: t.warnings, info: t.info, top: topFindings(findings, 5), ...(detail ? { detail } : {}) };
}

function runSummary(check: Check, a: Record<string, unknown>): CheckResult {
  const counts = (a.violation_counts ?? {}) as Record<string, number>;
  const violations = Array.isArray(a.violations) ? (a.violations as Record<string, unknown>[]) : [];
  const errors = counts.error ?? counts.errors ?? violations.filter((v) => String(v.severity ?? "").startsWith("err")).length;
  const warnings = counts.warning ?? counts.warnings ?? violations.filter((v) => String(v.severity ?? "").startsWith("warn")).length;
  const status = a.status as string | undefined;
  const result: CheckResult = {
    check,
    status: status === "pending" || status === "running" ? "pending" : status === "failed" ? "failed" : status === "not_applicable" ? "skipped" : statusOf({ errors, warnings }),
    errors,
    warnings,
    detail: { run_status: status, stale: a.stale, converged: a.converged, method: a.method, duration_ms: a.duration_ms, summary: a.summary, error: a.error },
    findings: violations,
    top: topFindings(violations, 5),
  };
  return result;
}

async function runCheck(ctx: ToolContext, design: DesignHandle, check: Check, input: Input): Promise<CheckResult> {
  const base = `/v2/designs/${encodeURIComponent(design.id)}`;
  const scope = scopeOf(design);
  const query = input.topology_id ? { topology_id: input.topology_id } : undefined;
  const get = async (path: string, extra?: Record<string, string | undefined>) => attributesOf<Record<string, unknown>>((await ctx.clients.studio.get(`${base}${path}`, { ...scope, query: { ...(query ?? {}), ...(extra ?? {}) } })).body);
  const findings = (a: Record<string, unknown>, ...keys: string[]): Record<string, unknown>[] => {
    for (const k of keys) if (Array.isArray(a[k])) return a[k] as Record<string, unknown>[];
    return [];
  };

  try {
    switch (check) {
      case "sld_validate": {
        const a = await get("/single-line-diagram");
        const topology = (a.topology ?? {}) as { nodes?: unknown[]; edges?: unknown[] };
        return fromFindings(check, findings(a, "validations"), { nodes: topology.nodes?.length, edges: topology.edges?.length });
      }
      case "duty": {
        const a = await get("/duty-check");
        const issues = findings(a, "findings", "violations", "results");
        if (a.status === "no_study") return { check, status: "skipped", errors: 0, warnings: 0, note: "Run a short-circuit study before checking duty." };
        return fromFindings(check, [...issues, ...dutyFindings(findings(a, "rows"))], { stale: a.stale });
      }
      case "controls_check":
      case "cabinet_check": {
        const section = check === "controls_check" ? "controls" : "cabinets";
        const a = await get(`/${section}`);
        const issues = findings(a, "findings");
        if (!a[section] && !issues.length) {
          return { check, status: "skipped", errors: 0, warnings: 0, note: `design has no ${section} section` };
        }
        return fromFindings(check, issues, { stale: a.stale, summary: a.summary });
      }
      case "wiring_check": {
        const a = await get("/wiring");
        return fromFindings(check, findings(a, "findings"), { conductors: Array.isArray(a.conductors) ? a.conductors.length : 0, numbers: Array.isArray(a.numbers) ? a.numbers.length : 0 });
      }
      case "health": {
        const a = await get("/health");
        return fromFindings(check, findings(a, "deductions", "findings"), { grade: a.grade, score: a.score ?? a.total_score, scores: a.scores });
      }
      case "energy_sim": {
        const res = await ctx.clients.studio.get(`${base}/simulation-runs`, { ...scope, query: { limit: 1 } });
        const runs = (res.body as { data?: { attributes?: Record<string, unknown> }[] }).data ?? [];
        const a = runs[0]?.attributes;
        if (!a) return { check, status: "skipped", errors: 0, warnings: 0, note: "no simulation run yet; use action simulate with force:true" };
        const results = (a.results ?? {}) as Record<string, unknown>;
        return { check, status: a.status === "completed" ? (a.stale ? "warn" : "pass") : a.status === "failed" ? "failed" : "pending", errors: a.status === "failed" ? 1 : 0, warnings: a.stale ? 1 : 0, detail: { run_status: a.status, stale: a.stale, stale_reason: a.stale_reason, completed_modules: a.completed_modules, result_keys: Object.keys(results).slice(0, 20), error: a.error } };
      }
      default: {
        const type = STUDY_TYPES[check];
        if (!type) return { check, status: "skipped", errors: 0, warnings: 0, note: "unknown check" };
        if (ctx.readOnly) {
          const res = await ctx.clients.studio.get(`${base}/studies`, { ...scope, query: { limit: 20 } });
          const runs = (res.body as { data?: { id: string; attributes: Record<string, unknown> }[] }).data ?? [];
          const latest = runs.find(r => r.attributes.study_type === type && (!input.topology_id || r.attributes.topology_id === input.topology_id));
          if (!latest) return { check, status: "skipped", errors: 0, warnings: 0, note: `read-only: no stored ${type} run to summarise` };
          const study = input.action === "validate" && !latest.attributes.violations
            ? await get(`/studies/${encodeURIComponent(latest.id)}`) : latest.attributes;
          return { ...runSummary(check, study), note: "read-only: latest stored run, not re-run" };
        }
        const res = await ctx.clients.studio.post(`${base}/studies:run`, { type, force: input.force, async: check === "arc_flash" || check === "protection", ...(input.topology_id ? { options: { topology_id: input.topology_id } } : {}) }, scope);
        return runSummary(check, attributesOf<Record<string, unknown>>(res.body));
      }
    }
  } catch (err) {
    return { check, status: "failed", errors: 0, warnings: 0, note: err instanceof Error ? err.message : String(err) };
  }
}

export const studioAnalyze: ToolDefinition<typeof inputSchema.shape> = {
  name: "studio_analyze",
  pack: "core",
  title: "Run and summarise engineering checks",
  description:
    "By design_id: checks (default), validate for ranked repairs and coverage, simulate for latest completed KPIs (force or config starts a run, run_id reads it). compare_options takes design_ids. Read-only uses stored studies.",
  inputSchema,
  mutates: input => input.action === "simulate" && (input.force || input.config !== undefined),
  annotations: (ctx) => ({ readOnlyHint: ctx.readOnly, destructiveHint: false }),
  async handler(input: Input, ctx) {
    const scope = { orgId: input.org_id ?? ctx.config.orgId, projectId: input.project_id ?? ctx.config.projectId };
    if (input.action === "compare_options") {
      if (!input.design_ids) throw new ToolInputError("compare_options requires design_ids");
      return { json: await compareOptions(ctx, input.design_ids, scope) };
    }
    if (!input.design_id) throw new ToolInputError("design_id is required");
    const design = await loadDesign(ctx, input.design_id, scope);
    const base = { design_id: design.id, name: design.name, version: design.version };
    touch(ctx, "studio_analyze", design, { tab: "sld" });
    if (input.action === "simulate") {
      const simulation = await simulate(ctx, design, input);
      return { json: { ...base, action: input.action, ...simulation, studio_url: studioUrlFor(ctx, design, { panel: "analyze" }) } };
    }
    if (input.action === "validate") {
      // Health, duty and coverage depend on the most recent electrical studies.
      const studies = await Promise.all([runCheck(ctx, design, "load_flow", input), runCheck(ctx, design, "short_circuit", input)]);
      const coverage = ctx.clients.studio.get(`/v2/designs/${encodeURIComponent(design.id)}/coverage`, scopeOf(design))
        .then(res => attributesOf(res.body))
        .catch((err: Error) => ({ items: [{ source: "coverage", section: "unavailable", detail: err.message }] }));
      const checks: Check[] = ["sld_validate", "duty", "controls_check", "cabinet_check", "wiring_check", "health"];
      const results = await Promise.all(checks.map(c => runCheck(ctx, design, c, input)));
      const summary = { ...base, action: input.action, studio_url: studioUrlFor(ctx, design, { panel: "analyze" }) };
      return { json: validationReport([...results, ...studies], await coverage, design.data.layout as LayoutModel | undefined, summary) };
    }
    const checks = input.checks ?? DEFAULT_CHECKS;
    const results = await Promise.all(checks.map((c) => runCheck(ctx, design, c, input)));
    const totals: Record<string, number> = { pass: 0, warn: 0, error: 0, pending: 0, skipped: 0, failed: 0, errors: 0, warnings: 0 };
    for (const r of results) {
      if (r.top) r.top = linkFindings(ctx, design, r.top, input.topology_id);
      totals[r.status] = (totals[r.status] ?? 0) + 1;
      totals.errors = (totals.errors ?? 0) + r.errors;
      totals.warnings = (totals.warnings ?? 0) + r.warnings;
    }
    const url = studioUrlFor(ctx, design, { context: "sld", panel: "analyze" });
    return {
      json: {
        ...base,
        overall: totals.error! > 0 || totals.failed! > 0 ? "error" : totals.warn! > 0 ? "warn" : totals.pending! > 0 ? "pending" : "pass",
        totals,
        checks: results.map(({ findings: _findings, ...summary }) => summary),
        studio_url: url,
      },
    };
  },
};
