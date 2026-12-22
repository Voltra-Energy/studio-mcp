import { mkdirSync, writeFileSync } from "node:fs";
import { basename, join, resolve, sep } from "node:path";
import { z } from "zod";
import { attributesOf, loadDesign, scopeOf, studioUrlFor, touch, type DesignHandle } from "../studio/context.js";
import type { ToolContext, ToolDefinition } from "../types.js";
import { ToolInputError } from "../types.js";

const ARTIFACTS = ["customer_proposal_pdf", "controls_package_pdf", "review_zip", "budgetary_quote_pdf", "estimate_xlsx", "shop_dxf", "sld_sheets_pdf", "calc_book_pdf", "sheet_preview_svg"] as const;
type Artifact = (typeof ARTIFACTS)[number];

const inputSchema = z.object({
  design_id: z.string().describe("Design id or name"),
  artifact: z.enum(ARTIFACTS),
  out_dir: z.string().optional().describe("Directory to write into; default VOLTRA_MCP_ARTIFACT_DIR"),
  cabinet_id: z.string().optional().describe("shop_dxf: cabinet id or tag"),
  sheet: z.string().optional().describe("sld_sheets_pdf / sheet_preview_svg: raw sheet key; default all"),
  report_id: z.string().optional().describe("calc_book_pdf: an existing study report; default latest"),
  options: z.record(z.string(), z.unknown()).optional().describe("Extra request body fields (estimate overrides, sheet_preset, include_pin_sheets, ...)"),
  project_id: z.string().optional(),
  org_id: z.string().optional(),
});

type Input = z.infer<typeof inputSchema>;

interface FileDownload {
  url?: string;
  file_name?: string;
  content_type?: string;
  byte_size?: number;
  expires_at?: string;
  review?: unknown;
}

const EXT_BY_TYPE: Record<string, string> = {
  "application/pdf": "pdf",
  "application/zip": "zip",
  "application/dxf": "dxf",
  "image/vnd.dxf": "dxf",
  "image/svg+xml": "svg",
  "text/csv": "csv",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": "xlsx",
};

/** A file name the service or the design suggested, reduced to one path segment that is neither `.` nor `..`. */
function safeName(name: string): string {
  const cleaned = basename(name.replace(/[\\/:*?"<>|]+/g, "-")).replace(/\s+/g, " ").trim().slice(0, 120);
  return cleaned === "" || /^\.+$/.test(cleaned) ? "artifact" : cleaned;
}

/** The directory an export is written to: `out_dir`, else the artifact directory; created on demand. */
function outputDir(outDir: string | undefined, artifactDir: string): string {
  if (outDir !== undefined && outDir.trim() === "") throw new ToolInputError("out_dir must be a directory path; omit it to use the artifact directory");
  const dir = resolve((outDir ?? artifactDir).trim());
  try {
    mkdirSync(dir, { recursive: true });
  } catch (err) {
    throw new ToolInputError(`out_dir '${dir}' cannot be created: ${err instanceof Error ? err.message : String(err)}`);
  }
  return dir;
}

/** `name` inside `dir`; refuses anything that resolves outside it. */
function fileInside(dir: string, name: string): string {
  const path = resolve(join(dir, name));
  if (path !== dir && !path.startsWith(`${dir}${sep}`)) throw new ToolInputError(`refusing to write outside out_dir: ${name}`);
  return path;
}

async function latestReportId(ctx: ToolContext, design: DesignHandle): Promise<string | undefined> {
  const res = await ctx.clients.studio.get(`/v2/designs/${encodeURIComponent(design.id)}/study-reports`, { ...scopeOf(design), query: { limit: 1 } });
  const items = (res.body as { data?: { id: string }[] }).data ?? [];
  return items[0]?.id;
}

export const studioExport: ToolDefinition<typeof inputSchema.shape> = {
  name: "studio_export",
  pack: "core",
  title: "Download a deliverable to disk",
  description:
    "Generate a deliverable and save it locally. Returns path, bytes, content_type, filename and studio_url. shop_dxf needs cabinet_id.",
  inputSchema,
  mutates: false,
  annotations: { readOnlyHint: false, destructiveHint: false },
  async handler(input: Input, ctx) {
    const design = await loadDesign(ctx, input.design_id, { orgId: input.org_id ?? ctx.config.orgId, projectId: input.project_id ?? ctx.config.projectId });
    const scope = scopeOf(design);
    const base = `/v2/designs/${encodeURIComponent(design.id)}`;
    const extra = input.options ?? {};
    const outDir = outputDir(input.out_dir, ctx.config.artifactDir);

    let bytes: Uint8Array;
    let contentType: string | undefined;
    let fileName: string | undefined;
    let review: unknown;
    let link: Parameters<typeof studioUrlFor>[2] = {};

    const viaFileDownload = async (path: string, body: Record<string, unknown>): Promise<void> => {
      const res = await ctx.clients.studio.post(`${base}${path}`, body, scope);
      const dl = attributesOf<FileDownload>(res.body);
      if (!dl.url) throw new Error(`${path} returned no download url`);
      const got = await ctx.clients.studio.downloadUrl(dl.url);
      bytes = got.bytes;
      contentType = dl.content_type ?? got.contentType;
      fileName = dl.file_name;
      review = dl.review;
    };

    const artifact: Artifact = input.artifact;
    const sheet = input.sheet ?? (typeof extra.sheet === "string" ? extra.sheet : undefined);
    switch (artifact) {
      case "customer_proposal_pdf":
        await viaFileDownload("/controls-package:download", { format: "pdf", sheet_preset: "cabinet_proposal", include_checks_appendix: false, include_pin_sheets: false, ...extra });
        link = { context: "controls", panel: "deliver", subtab: "package" };
        break;
      case "controls_package_pdf":
        await viaFileDownload("/controls-package:download", { format: "pdf", sheet_preset: "full_set", ...extra });
        link = { context: "controls", panel: "deliver", subtab: "package" };
        break;
      case "review_zip":
        await viaFileDownload("/controls-package:download", { format: "zip", ...extra });
        link = { context: "controls", panel: "deliver", subtab: "package" };
        break;
      case "budgetary_quote_pdf":
        await viaFileDownload("/controls-estimate:quote-pdf", extra);
        link = { context: "controls", panel: "deliver", subtab: "estimate" };
        break;
      case "estimate_xlsx":
        await viaFileDownload("/controls-estimate:xlsx", extra);
        link = { context: "controls", panel: "deliver", subtab: "estimate" };
        break;
      case "shop_dxf": {
        if (!input.cabinet_id) throw new ToolInputError("shop_dxf needs cabinet_id (a cabinet id or tag)");
        const cab = await ctx.resolver.resolve("cabinet", input.cabinet_id, { ...scope, designId: design.id });
        await viaFileDownload("/cabinets:download-shop-dxf", { cabinet_id: cab.id, ...extra });
        link = { context: "controls", mode: "controls-cabinet", cabinetId: cab.id };
        break;
      }
      case "sld_sheets_pdf":
        await viaFileDownload("/drawing-sheets:download", { format: "pdf", ...extra, ...(sheet ? { sheet } : {}) });
        link = { context: "sld", mode: "sheets", sheet };
        break;
      case "calc_book_pdf": {
        let reportId = input.report_id ?? (await latestReportId(ctx, design));
        if (!reportId) {
          if (ctx.readOnly) throw new ToolInputError("calc_book_pdf: the design has no study report yet and --read-only forbids creating one; pass report_id or run without --read-only");
          const created = await ctx.clients.studio.post(`${base}/study-reports`, { title: `${design.name} calc book`, rerun_stale: true, ...extra }, scope);
          reportId = (created.body as { data?: { id?: string } }).data?.id;
          if (!reportId) throw new Error("study report creation returned no id");
        }
        await viaFileDownload(`/study-reports/${encodeURIComponent(reportId)}:download`, {});
        link = { context: "sld", panel: "deliver" };
        break;
      }
      case "sheet_preview_svg": {
        const res = await ctx.clients.studio.get(`${base}/drawing-sheets/preview`, { ...scope, as: "binary", query: sheet ? { sheet } : undefined, headers: { accept: "image/svg+xml" } });
        bytes = res.body as Uint8Array;
        contentType = res.headers["content-type"] ?? "image/svg+xml";
        fileName = `${design.name}${sheet ? `-${sheet}` : ""}-preview.svg`;
        link = { context: "sld", mode: "sheets", sheet };
        break;
      }
    }

    const ext = EXT_BY_TYPE[(contentType ?? "").split(";")[0]!.trim()] ?? artifact.split("_").pop() ?? "bin";
    let name = safeName(fileName ?? `${design.name}-${artifact}.${ext}`);
    if (artifact === "customer_proposal_pdf" || artifact === "controls_package_pdf") {
      // Both presets share a service filename. Qualify after sanitizing/truncating.
      const stem = safeName((fileName ?? design.name).replace(/(?:-(?:customer-proposal|controls-package))?\.pdf$/i, ""));
      const preset = artifact === "customer_proposal_pdf" ? "customer-proposal" : "controls-package";
      name = `${stem}-${preset}.pdf`;
    }
    const path = fileInside(outDir, name.includes(".") ? name : `${name}.${ext}`);
    writeFileSync(path, bytes!);
    const url = studioUrlFor(ctx, design, link);
    touch(ctx, "studio_export", design, { tab: link.context, mode: link.mode, cabinetId: link.cabinetId });
    return {
      json: {
        design_id: design.id,
        design_version: design.version,
        artifact,
        path,
        bytes: bytes!.byteLength,
        content_type: contentType,
        filename: basename(path),
        ...(review !== undefined ? { review } : {}),
        studio_url: url,
      },
    };
  },
};
