import { setTimeout as delay } from "node:timers/promises";
import { dataOf } from "../client/http.js";
import { nextCursor } from "../client/lookups.js";
import { type JsonObject, type ToolContext, ToolInputError } from "../types.js";
import { attributesOf, type DesignHandle, loadDesign, scopeOf, studioUrlFor } from "./context.js";

interface Run {
  id: string;
  attributes: {
    status: string;
    design_version?: number;
    stale?: boolean;
    stale_reason?: string;
    error?: string;
    results?: Record<string, JsonObject | null>;
  };
}

// Keep aggregate module values, excluding hourly series, per-segment arrays and year tables.
function metrics(module: JsonObject | null | undefined) {
  if (!module) return null;
  return Object.fromEntries(Object.entries(module).filter(([, v]) => typeof v === "number" || typeof v === "boolean" || typeof v === "string"));
}

function summarize(run: Run) {
  const { status, design_version, stale, stale_reason, error, results } = run.attributes;
  return {
    run_id: run.id, status, design_version, stale, stale_reason, error,
    kpis: status === "completed" && results ? {
      solar: metrics(results.solar), dispatch: metrics(results.dispatch),
      outage: metrics(results.outage), financial: metrics(results.financial),
    } : null,
  };
}

function runsPath(design: DesignHandle) {
  return `/v2/designs/${encodeURIComponent(design.id)}/simulation-runs`;
}

async function readRun(ctx: ToolContext, design: DesignHandle, id: string) {
  return dataOf<Run>(await ctx.clients.studio.get(`${runsPath(design)}/${encodeURIComponent(id)}`, scopeOf(design)));
}

async function latest(ctx: ToolContext, design: DesignHandle) {
  let newest: Run | undefined;
  let after: string | undefined;
  const cursors = new Set<string>();
  do {
    const response = await ctx.clients.studio.get(runsPath(design), { ...scopeOf(design), query: { limit: 100, after } });
    const runs = dataOf<Run[]>(response);
    newest ??= runs[0];
    const completed = runs.find(r => r.attributes.status === "completed");
    if (completed) {
      // List responses may omit results. Keep the newest attempt visible alongside older KPIs.
      const run = completed.attributes.results ? completed : await readRun(ctx, design, completed.id);
      if (newest && newest.id !== completed.id) {
        return { ...summarize(run), newer_run: { run_id: newest.id, status: newest.attributes.status } };
      }
      return summarize(run);
    }
    after = nextCursor(response.body);
    if (after) {
      if (cursors.has(after)) throw new Error("Repeated simulation run cursor");
      cursors.add(after);
    }
  } while (after);
  if (newest) return summarize(newest);
  return { status: "not_run", kpis: null, note: "No runs found. Use simulate with force:true to start one." };
}

interface SimulationInput {
  force: boolean;
  run_id?: string | undefined;
  config?: JsonObject | undefined;
}

export async function simulate(ctx: ToolContext, design: DesignHandle, input: SimulationInput) {
  if (input.run_id) {
    if (input.force || input.config) throw new ToolInputError("run_id cannot be used with force or config");
    return summarize(await readRun(ctx, design, input.run_id));
  }
  if (!input.force && !input.config) return latest(ctx, design);
  const project = design.data.project as JsonObject | undefined;
  const config = { latitude: project?.latitude, longitude: project?.longitude, ...input.config };
  const response = await ctx.clients.studio.post(runsPath(design), { config }, { ...scopeOf(design), changeSummary: "Started energy simulation" });
  let run = dataOf<Run>(response);
  // Resume by id if the worker takes longer. Never enqueue a duplicate on a poll.
  for (let attempt = 0; attempt < 6 && ["pending", "running"].includes(run.attributes.status); attempt++) {
    if (attempt) await delay(1000);
    try {
      run = await readRun(ctx, design, run.id);
    } catch (err) {
      // The POST succeeded. Keep the run id so callers can recover without another write.
      return { ...summarize(run), poll_error: err instanceof Error ? err.message : String(err), note: "Resume with run_id." };
    }
  }
  return summarize(run);
}

async function option(ctx: ToolContext, design: DesignHandle) {
  const get = async (path: string) => attributesOf((await ctx.clients.studio.get(`/v2/designs/${encodeURIComponent(design.id)}/${path}`, scopeOf(design))).body);
  const [health, simulation, estimate] = await Promise.allSettled([get("health"), latest(ctx, design), get("controls-estimate")]);
  const h = health.status === "fulfilled" ? health.value : undefined;
  const e = estimate.status === "fulfilled" ? estimate.value : undefined;
  return {
    design_id: design.id, name: design.name, version: design.version, studio_url: studioUrlFor(ctx, design),
    health_score: h?.score ?? h?.total_score ?? null, grade: h?.grade ?? null,
    simulation: simulation.status === "fulfilled" ? simulation.value : null,
    estimate: e ? {
      budgetary_price_usd: e.budgetary_price_usd, total_cost_usd: e.total_cost_usd,
      unpriced_tags: e.unpriced_tags, unresolved_supply_tags: e.unresolved_supply_tags,
    } : null,
    unavailable: [
      ...(health.status === "rejected" ? ["health"] : []),
      ...(simulation.status === "rejected" ? ["simulation"] : []),
      ...(estimate.status === "rejected" ? ["estimate"] : []),
    ],
  };
}

export async function compareOptions(ctx: ToolContext, ids: string[], scope: ReturnType<typeof scopeOf>) {
  const resolved = await Promise.all(ids.map(id => ctx.resolver.resolve("design", id, scope)));
  if (new Set(resolved.map(r => r.id)).size !== ids.length) throw new ToolInputError("compare_options requires distinct design_ids");
  const designs = await Promise.all(resolved.map(r => loadDesign(ctx, r.id, { ...scope, projectId: r.projectId ?? scope.projectId })));
  const options = await Promise.all(designs.map(d => option(ctx, d)));
  return { action: "compare_options", options, studio_url: options[0]?.studio_url };
}
