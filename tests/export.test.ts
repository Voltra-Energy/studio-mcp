import { readFileSync, statSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { DESIGN, MockApi, envelope, fileDownload } from "./helpers/mock-api.js";
import { call, testServer } from "./helpers/server.js";

const PDF = new TextEncoder().encode("%PDF-1.7\n% fake proposal\n%%EOF");
const DXF = new TextEncoder().encode("0\nSECTION\n2\nENTITIES\n0\nENDSEC\n0\nEOF\n");
const ZIP = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0, 0, 0, 0, 0, 0, 0, 0]);

describe("studio_export", () => {
  it("downloads the customer proposal PDF through the signed URL and writes it to the artifact dir", async () => {
    const api = new MockApi();
    let body: unknown;
    api.on("POST", "/voltra-studio/v2/designs/{id}/controls-package:download", (c) => {
      body = c.body;
      return fileDownload(api, "garlic-customer-proposal.pdf", PDF, "application/pdf");
    });
    const { server, artifactDir } = testServer(api);
    const r = await call(server, "studio_export", { design_id: "Garlic Solar Package", artifact: "customer_proposal_pdf" });
    expect(r.isError).toBe(false);
    expect(body).toEqual({ format: "pdf", sheet_preset: "cabinet_proposal", include_checks_appendix: false, include_pin_sheets: false });
    expect(r.json).toMatchObject({ design_id: DESIGN, artifact: "customer_proposal_pdf", bytes: PDF.byteLength, content_type: "application/pdf", filename: "garlic-customer-proposal.pdf" });
    const path = String(r.json.path);
    expect(path.startsWith(artifactDir)).toBe(true);
    expect(readFileSync(path)).toEqual(Buffer.from(PDF));
    expect(r.text).not.toContain("%PDF");
    const signed = api.calls.find((c) => c.url.startsWith("https://files.voltra.test"))!;
    expect(signed.headers["x-api-key"]).toBeUndefined();
    expect(String(r.json.studio_url)).toContain("panel=deliver");
    expect(String(r.json.studio_url)).toContain("subtab=package");
  });

  it("links the estimate exports to Deliver > Estimate and sheet exports to the sheet", async () => {
    const api = new MockApi();
    api.on("POST", "/voltra-studio/v2/designs/{id}/controls-estimate:quote-pdf", () => fileDownload(api, "quote.pdf", PDF, "application/pdf"));
    api.on("POST", "/voltra-studio/v2/designs/{id}/drawing-sheets:download", (c) => {
      expect(c.body).toMatchObject({ format: "pdf", sheet: "E-101" });
      return fileDownload(api, "sheets.pdf", PDF, "application/pdf");
    });
    const { server } = testServer(api);
    const quote = await call(server, "studio_export", { design_id: DESIGN, artifact: "budgetary_quote_pdf" });
    expect(String(quote.json.studio_url)).toContain("context=controls");
    expect(String(quote.json.studio_url)).toContain("panel=deliver&subtab=estimate");
    const sheets = await call(server, "studio_export", { design_id: DESIGN, artifact: "sld_sheets_pdf", sheet: "E-101" });
    expect(sheets.isError).toBe(false);
    expect(String(sheets.json.studio_url)).toContain("context=sld&mode=sheets");
    expect(String(sheets.json.studio_url)).toContain("sheet=E-101");
  });

  it("keeps a served file name inside out_dir and refuses an empty out_dir", async () => {
    const api = new MockApi();
    let served = "../../escape.pdf";
    api.on("POST", "/voltra-studio/v2/designs/{id}/controls-package:download", () => fileDownload(api, "served.pdf", PDF, "application/pdf", { file_name: served }));
    const { server, artifactDir } = testServer(api);
    const escaped = await call(server, "studio_export", { design_id: DESIGN, artifact: "controls_package_pdf" });
    expect(escaped.isError).toBe(false);
    expect(String(escaped.json.path).startsWith(`${artifactDir}/`)).toBe(true);
    expect(String(escaped.json.filename)).toBe("..-..-escape-controls-package.pdf");
    served = "..";
    const dots = await call(server, "studio_export", { design_id: DESIGN, artifact: "controls_package_pdf" });
    expect(String(dots.json.filename)).toBe("artifact-controls-package.pdf");
    expect(String(dots.json.path)).toBe(`${artifactDir}/artifact-controls-package.pdf`);
    const empty = await call(server, "studio_export", { design_id: DESIGN, artifact: "controls_package_pdf", out_dir: "   " });
    expect(empty.isError).toBe(true);
    expect(empty.json).toMatchObject({ error: "invalid_params" });
  });

  it("writes a review ZIP with its review manifest and a shop DXF for a cabinet by tag", async () => {
    const api = new MockApi();
    api.designs.get(DESIGN)!.data.cabinets = { cabinets: [{ id: "cab:1", tag: "CP-01", label: "Control panel 1" }] };
    api.on("POST", "/voltra-studio/v2/designs/{id}/controls-package:download", (c) => {
      expect(c.body).toMatchObject({ format: "zip" });
      return fileDownload(api, "controls-review.zip", ZIP, "application/zip", { review: { sheets: 12, verdict: "ready" } });
    });
    let dxfBody: unknown;
    api.on("POST", "/voltra-studio/v2/designs/{id}/cabinets:download-shop-dxf", (c) => {
      dxfBody = c.body;
      return fileDownload(api, "CP-01-shop.dxf", DXF, "application/dxf");
    });
    const { server } = testServer(api);
    const zip = await call(server, "studio_export", { design_id: DESIGN, artifact: "review_zip" });
    expect(zip.json).toMatchObject({ bytes: ZIP.byteLength, content_type: "application/zip", review: { sheets: 12 } });
    expect(statSync(String(zip.json.path)).size).toBe(ZIP.byteLength);

    const dxf = await call(server, "studio_export", { design_id: DESIGN, artifact: "shop_dxf", cabinet: "CP-01" });
    expect(dxf.isError).toBe(false);
    expect(dxfBody).toEqual({ cabinet_id: "cab:1" });
    expect(String(dxf.json.filename)).toBe("CP-01-shop.dxf");
    expect(String(dxf.json.studio_url)).toContain("cabinet=cab%3A1");
  });

  it("saves a raw SVG sheet preview and honours out_dir", async () => {
    const api = new MockApi();
    api.on("GET", "/voltra-studio/v2/designs/{id}/drawing-sheets/preview", (c) => {
      expect(c.url).toContain("sheet=E-101");
      return new Response("<svg xmlns='http://www.w3.org/2000/svg'/>", { status: 200, headers: { "content-type": "image/svg+xml" } });
    });
    const { server, artifactDir } = testServer(api);
    const r = await call(server, "studio_export", { design_id: DESIGN, artifact: "sheet_preview_svg", sheet: "E-101", out_dir: `${artifactDir}/sheets` });
    expect(r.isError).toBe(false);
    expect(String(r.json.path)).toContain("/sheets/");
    expect(String(r.json.path).endsWith(".svg")).toBe(true);
    expect(readFileSync(String(r.json.path), "utf8")).toContain("<svg");
    expect(String(r.json.studio_url)).toContain("sheet=E-101");
  });

  it("creates a study report for calc_book_pdf when none exists, but not in read-only", async () => {
    const api = new MockApi();
    api.on("GET", "/voltra-studio/v2/designs/{id}/study-reports", () => ({ data: [], meta: {} }));
    api.on("POST", "/voltra-studio/v2/designs/{id}/study-reports", () => envelope("rep_1", "studio.study_report", { title: "x" }));
    api.on("POST", "/voltra-studio/v2/designs/{id}/study-reports/{rid}:download", (_c, p) => fileDownload(api, `calc-book-${p.rid}.pdf`, PDF, "application/pdf"));
    const ro = testServer(api, { readOnly: true });
    const blocked = await call(ro.server, "studio_export", { design_id: DESIGN, artifact: "calc_book_pdf" });
    expect(blocked.isError).toBe(true);
    expect(String(blocked.json.message)).toContain("read-only");
    const rw = testServer(api);
    const ok = await call(rw.server, "studio_export", { design_id: DESIGN, artifact: "calc_book_pdf" });
    expect(ok.isError).toBe(false);
    expect(String(ok.json.filename)).toBe("calc-book-rep_1.pdf");
    expect(String(ok.json.studio_url)).toContain("panel=deliver");
    expect(String(ok.json.studio_url)).not.toContain("calc-book");
  });

  it("maps the estimate artifacts to their endpoints with options passed through", async () => {
    const api = new MockApi();
    const seen: string[] = [];
    api.on("POST", "/voltra-studio/v2/designs/{id}/controls-estimate:quote-pdf", (c) => {
      seen.push(`quote:${JSON.stringify(c.body)}`);
      return fileDownload(api, "budgetary-quote.pdf", PDF, "application/pdf");
    });
    api.on("POST", "/voltra-studio/v2/designs/{id}/controls-estimate:xlsx", () => {
      seen.push("xlsx");
      return fileDownload(api, "estimate.xlsx", new Uint8Array([1, 2, 3]), "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    });
    const { server } = testServer(api);
    await call(server, "studio_export", { design_id: DESIGN, artifact: "budgetary_quote_pdf", options: { contingency_pct: 10 } });
    const x = await call(server, "studio_export", { design_id: DESIGN, artifact: "estimate_xlsx" });
    expect(seen).toEqual(['quote:{"contingency_pct":10}', "xlsx"]);
    expect(String(x.json.filename)).toBe("estimate.xlsx");
  });
});

it("keeps both presets and reports the version observed at each export", async () => {
  const api = new MockApi();
  const { server, artifactDir } = testServer(api);
  api.on("POST", "/voltra-studio/v2/designs/{id}/controls-package:download", c => {
    const bytes = new TextEncoder().encode((c.body as { sheet_preset: string }).sheet_preset);
    return fileDownload(api, "same.pdf", bytes, "application/pdf");
  });
  const args = { design_id: DESIGN, out_dir: artifactDir };
  const proposal = await call(server, "studio_export", { ...args, artifact: "customer_proposal_pdf" });
  api.designs.get(DESIGN)!.version++;
  const controls = await call(server, "studio_export", { ...args, artifact: "controls_package_pdf" });
  expect(proposal.json).toMatchObject({ filename: "same-customer-proposal.pdf", design_version: 3 });
  expect(controls.json).toMatchObject({ filename: "same-controls-package.pdf", design_version: 4 });
  expect(readFileSync(String(proposal.json.path), "utf8")).toBe("cabinet_proposal");
  expect(readFileSync(String(controls.json.path), "utf8")).toBe("full_set");
});

it("carries raw sheet keys through downloads and deep links", async () => {
  const api = new MockApi();
  const sheet = "topology:t/a + b";
  api.on("POST", "/voltra-studio/v2/designs/{id}/drawing-sheets:download", c => {
    expect(c.body).toMatchObject({ sheet });
    return fileDownload(api, "sheet.pdf", PDF, "application/pdf");
  });
  const r = await call(testServer(api).server, "studio_export", { design_id: DESIGN, artifact: "sld_sheets_pdf", sheet });
  expect(new URL(String(r.json.studio_url)).searchParams.get("sheet")).toBe(sheet);
});
