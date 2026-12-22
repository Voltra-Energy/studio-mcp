import { DEFAULT_MAX_INLINE_BYTES, serialiseJson } from "../middleware/bounded-output.js";
import type { JsonObject } from "../types.js";
import { type LayoutModel, placementChecks } from "./interior.js";

const priority = { critical: 0, high: 1, warning: 2, info: 3 };
type Severity = keyof typeof priority;

function severity(f: JsonObject): Severity {
  const level = String(f.severity ?? f.level ?? f.kind ?? "").toLowerCase();
  if (f.blocking || ["blocking", "critical", "fail", "error"].includes(level)) return "critical";
  if (level === "high") return "high";
  return level.startsWith("warn") || level === "needs_data" ? "warning" : "info";
}

const sections: Record<string, string> = {
  sld_validate: "sld", duty: "electrical", load_flow: "electrical", short_circuit: "electrical",
  controls_check: "controls", cabinet_check: "cabinets", wiring_check: "wiring",
};
const guidance: Record<string, string> = {
  sld: "Inspect the affected nodes and edges, correct the diagram and rerun sld_validate.",
  electrical: "Verify the device ratings and connections against the study and rerun the affected check.",
  controls: "Review the device, supply and signal assignments and rerun controls_check.",
  cabinets: "Review cabinet membership, feeds and capacity and rerun cabinet_check.",
  wiring: "Check the conductor endpoints and wire numbering, then rerun wiring_check.",
  interior: "Adjust placement or room geometry and recheck the working space and egress.",
};

function repair(source: string, f: JsonObject) {
  const subject = f.subject as { id?: string } | undefined;
  const first = (key: string) => Array.isArray(f[key]) ? f[key][0] : undefined;
  const section = String(f.section ?? f.input ?? sections[source] ?? source);
  const entity = f.entity_id ?? f.node_id ?? f.edge_id ?? f.device_id ?? f.cabinet_id ?? subject?.id
    ?? first("element_ids") ?? first("affectedNodeIds") ?? first("affectedEdgeIds") ?? null;
  const fix = typeof f.fix === "string" ? f.fix : (f.fix as { label?: string } | undefined)?.label;
  return {
    severity: severity(f), entity_id: entity, section,
    issue: f.issue ?? f.message ?? f.title ?? f.label ?? f.detail ?? f.code ?? f.rule ?? f.key ?? source,
    suggested_fix: f.suggested_fix ?? f.hint ?? f.suggestion ?? fix ?? f.recommendation ?? guidance[section] ?? "Review the cited deduction and correct the affected design inputs.",
    code: f.code ?? f.rule ?? f.key, points: f.points, count: f.count, citation: f.citation, detail: f.details ?? f.detail, element_ids: f.element_ids,
  };
}

/** The service reports duty verdicts per device, including passing rows. */
export function dutyFindings(rows: JsonObject[]): JsonObject[] {
  return rows.filter(r => r.verdict !== "pass" || r.rating_unverified).map(r => ({
    node_id: r.node_id, severity: r.verdict === "fail" ? "critical" : "warning",
    message: `${r.label ?? r.node_id} ${r.check ?? "duty"}: ${r.rating_unverified ? "unverified rating" : r.verdict}`,
    detail: r.detail ?? r.basis,
  }));
}

interface ValidationCheck {
  check: string;
  status: string;
  findings?: JsonObject[];
  detail?: JsonObject;
  note?: string;
}

const MAX_INFO_ITEMS = 15;

function compactRepair(item: ReturnType<typeof repair>) {
  // An individual finding can include a whole study or thousands of element IDs.
  if (Buffer.byteLength(serialiseJson(item)) <= 2048) return item;
  const clip = (value: unknown) => typeof value === "string" && value.length > 200 ? `${value.slice(0, 200)}…` : value;
  return {
    severity: item.severity, section: item.section, entity_id: item.entity_id,
    issue: clip(item.issue), suggested_fix: clip(item.suggested_fix), truncated: true,
  };
}

export function validationReport(checks: ValidationCheck[], coverage: JsonObject, layout?: Partial<LayoutModel>, base: JsonObject = {}) {
  const health = checks.find(c => c.check === "health")?.detail;
  const items = coverage.items ?? coverage.coverage_gaps ?? coverage.gaps;
  const gaps: unknown[] = Array.isArray(items) ? items.slice() : [];
  if (Array.isArray(coverage.unavailable)) {
    for (const source of coverage.unavailable) gaps.push({ source, section: "unavailable" });
  }
  const counts = { critical: 0, high: 0, warning: 0, info: 0 };
  const backlog: ReturnType<typeof repair>[] = [];
  const info: ReturnType<typeof repair>[] = [];
  function addRepair(source: string, finding: JsonObject) {
    const item = repair(source, finding);
    counts[item.severity]++;
    if (item.severity !== "info") backlog.push(item);
    else if (info.length < MAX_INFO_ITEMS) info.push(item);
  }
  for (const c of checks) {
    if (["failed", "skipped", "pending"].includes(c.status) || c.detail?.stale) {
      gaps.push({ source: c.check, section: c.detail?.stale ? "stale" : c.status, detail: c.note ?? c.detail?.error });
    }
    for (const finding of c.findings ?? []) addRepair(c.check, finding);
  }
  const placements = (layout?.placements ?? []).filter(p => {
    if (p.envelope && Array.isArray(p.at)) return true;
    gaps.push({ source: "interior", entity_id: p.id, detail: "Missing placement geometry. Clearance unverified." });
    return false;
  });
  for (const p of placements) {
    const room = layout?.rooms?.find(r => r.id === p.roomId);
    const level = layout?.levels?.find(l => l.id === p.levelId);
    if (!p.electrical) gaps.push({ source: "interior", entity_id: p.id, detail: "Electrical rating missing. Working clearance unverified." });
    const { warnings } = placementChecks(p, placements, room, level);
    for (const issue of warnings) addRepair("interior", { severity: "warning", entity_id: p.id, issue });
  }
  backlog.sort((a, b) => priority[a.severity] - priority[b.severity]);
  const steps: string[] = [];
  if (counts.critical || counts.high) steps.push("Fix critical and high findings first, then validate again.");
  if (gaps.length) steps.push("Review coverage gaps and rerun missing, stale or failed checks.");
  if (counts.warning) steps.push("Review warnings and verify repairs in Studio.");
  if (!steps.length) steps.push("Simulate the design and compare options.");
  const report = {
    ...base, health_score: health?.score ?? null, grade: health?.grade ?? null, counts,
    repair_backlog: [] as ReturnType<typeof compactRepair>[], coverage_gaps: [] as unknown[], next_recommended_steps: steps,
    omitted_repair_count: backlog.length + counts.info, omitted_info_count: counts.info, omitted_coverage_gap_count: gaps.length,
  };
  // Budget the full UTF-8 response, including commas. Omission counters can only shrink.
  let remaining = DEFAULT_MAX_INLINE_BYTES - 1 - Buffer.byteLength(serialiseJson(report));
  function append<T>(list: T[], item: T) {
    const bytes = Buffer.byteLength(serialiseJson(item)) + (list.length ? 1 : 0);
    if (bytes > remaining) return false;
    remaining -= bytes;
    list.push(item);
    return true;
  }
  for (const item of backlog) {
    if (!append(report.repair_backlog, compactRepair(item))) break;
  }
  for (const gap of gaps) {
    if (!append(report.coverage_gaps, gap)) break;
  }
  if (report.repair_backlog.length === backlog.length) {
    for (const item of info) {
      if (!append(report.repair_backlog, compactRepair(item))) break;
      report.omitted_info_count--;
    }
  }
  report.omitted_repair_count -= report.repair_backlog.length;
  report.omitted_coverage_gap_count -= report.coverage_gaps.length;
  return report;
}
