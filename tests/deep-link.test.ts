import { describe, expect, it } from "vitest";
import { buildStudioUrl, deepLinkParamsFrom } from "../src/studio/deep-link.js";

describe("deep links", () => {
  const base = "https://studio.voltra.test/";

  it("builds the canonical /studio URL in Studio's parameter order", () => {
    const url = new URL(buildStudioUrl(base, { designId: "d1", projectId: "p1", orgId: "o1", context: "sld", mode: "diagram" }));
    expect(url.pathname).toBe("/studio");
    expect(url.search).toBe("?org=o1&project=p1&design=d1&context=sld&mode=diagram");
  });

  it("drops a mode the context does not support", () => {
    const url = new URL(buildStudioUrl(base, { designId: "d1", context: "map", mode: "diagram" }));
    expect(url.searchParams.has("mode")).toBe(false);
  });

  it("projects entity onto node on the SLD, never onto equipment on the map", () => {
    const sld = new URL(buildStudioUrl(base, { designId: "d1", context: "sld", entityId: "n1", panel: "analyze" }));
    expect(sld.searchParams.get("node")).toBe("n1");
    expect(sld.searchParams.has("entity")).toBe(false);
    expect(sld.searchParams.get("panel")).toBe("analyze");
    expect(sld.searchParams.has("finding")).toBe(false);
    const map = new URL(buildStudioUrl(base, { designId: "d1", context: "map", entityId: "bld_1" }));
    expect(map.searchParams.get("entity")).toBe("bld_1");
    expect(map.searchParams.has("equipment")).toBe(false);
    expect(map.searchParams.has("node")).toBe(false);
    const equipment = new URL(buildStudioUrl(base, { designId: "d1", context: "map", equipmentId: "inv_1", entityId: "inv_1" }));
    expect(equipment.searchParams.get("equipment")).toBe("inv_1");
  });

  it("names a sub-tab's panel, and drops a panel or sub-tab Studio does not know", () => {
    const estimate = new URL(buildStudioUrl(base, { designId: "d1", context: "controls", subtab: "estimate" }));
    expect(estimate.searchParams.get("panel")).toBe("deliver");
    expect(estimate.searchParams.get("subtab")).toBe("estimate");
    const siteLayout = new URL(buildStudioUrl(base, { designId: "d1", subtab: "site-layout" }));
    expect(siteLayout.searchParams.get("panel")).toBe("details");
    const cabinetTab = new URL(buildStudioUrl(base, { designId: "d1", context: "controls", mode: "controls-cabinet", cabinetId: "cab:1", subtab: "layout" }));
    expect(cabinetTab.searchParams.has("panel")).toBe(false);
    expect(cabinetTab.searchParams.has("subtab")).toBe(false);
    const bogus = new URL(buildStudioUrl(base, { designId: "d1", panel: "controls-estimate" as never, subtab: "load_flow" as never }));
    expect(bogus.searchParams.has("panel")).toBe(false);
    expect(bogus.searchParams.has("subtab")).toBe(false);
  });

  it("carries cabinet + surface, sheet, interior, drawer, site and plan params", () => {
    const url = new URL(buildStudioUrl(base, { designId: "d1", context: "controls", mode: "controls-cabinet", cabinetId: "cab:1", surface: "door", siteVrn: "vrn:voltra:site::x", building: "b1", level: "l1", room: "r1", drawer: "inbox", sheet: "GA-101" }));
    expect(url.searchParams.get("cabinet")).toBe("cab:1");
    expect(url.searchParams.get("surface")).toBe("door");
    expect(url.searchParams.get("site")).toBe("vrn:voltra:site::x");
    expect(url.searchParams.get("building")).toBe("b1");
    expect(url.searchParams.get("level")).toBe("l1");
    expect(url.searchParams.get("room")).toBe("r1");
    expect(url.searchParams.get("drawer")).toBe("inbox");
    expect(url.searchParams.has("sheet")).toBe(false);
    expect(new URL(buildStudioUrl(base, { designId: "d1", surface: "door" })).searchParams.has("surface")).toBe(false);
    const plan = new URL(buildStudioUrl(base, { designId: "d1", context: "plan", area: "equipment", tab: "register", item: "RFI-12" }));
    expect(plan.searchParams.get("area")).toBe("equipment");
    expect(plan.searchParams.get("tab")).toBe("register");
    expect(plan.searchParams.get("item")).toBe("RFI-12");
    expect(new URL(buildStudioUrl(base, { designId: "d1", context: "map", area: "equipment", tab: "register" })).searchParams.has("area")).toBe(false);
  });

  it("infers Plan from area and follows the editor’s single destination priority", () => {
    expect(buildStudioUrl(base + "studio?old", { area: " equipment ", tab: "register" })).toBe(base + "studio?context=plan&area=equipment&tab=register");
    const target = { context: "sld" as const, entityId: "map", finding: "f", cabinetId: "c", sheet: "a", topologyId: "t" };
    expect(buildStudioUrl(base, target)).toBe(base + "studio?context=sld&finding=f");
    expect(buildStudioUrl(base, { ...target, edgeId: "e" })).toBe(base + "studio?context=sld&edge=e&topology=t");
    expect(buildStudioUrl(base, { ...target, edgeId: "e", nodeId: "n" })).toBe(base + "studio?context=sld&node=n&topology=t");
  });

  it("writes topology only beside a node or edge", () => {
    expect(new URL(buildStudioUrl(base, { designId: "d1", context: "sld", nodeId: "n1", topologyId: "t2" })).searchParams.get("topology")).toBe("t2");
    expect(new URL(buildStudioUrl(base, { designId: "d1", context: "sld", topologyId: "t2" })).searchParams.has("topology")).toBe(false);
  });

  it("normalises loose params from Code Mode", () => {
    expect(deepLinkParamsFrom({ design: "d1", project_id: "p1", context: "controls", cabinet: "cab:2", surface: "plate", entity: "dev_1", equipment: "inv_1", mode: "controls-wiring", sheet: "E-101", finding: "f9", building: "b1", level: "l1", room: "r1", drawer: "inbox", subtab: "package" })).toMatchObject({
      designId: "d1",
      projectId: "p1",
      context: "controls",
      cabinetId: "cab:2",
      surface: "plate",
      entityId: "dev_1",
      equipmentId: "inv_1",
      mode: "controls-wiring",
      sheet: "E-101",
      finding: "f9",
      building: "b1",
      level: "l1",
      room: "r1",
      drawer: "inbox",
      subtab: "package",
    });
    const loose = deepLinkParamsFrom({ context: "bogus", surface: "roof", panel: "calc-book", drawer: "nope" });
    expect(loose.context).toBeUndefined();
    expect(loose.surface).toBeUndefined();
    expect(loose.panel).toBeUndefined();
    expect(loose.drawer).toBeUndefined();
  });
});

// Incoming and built URL fixtures shared with Studio 5aaa1ca9b9.
it.each([
  ["surface=door", ""],
  ["cabinet=+cab%3A1+&surface=door&sheet=k&entity=e", "cabinet=cab%3A1&surface=door"],
  ["sheet=k&entity=e&subtab=estimate", "sheet=k"],
  ["finding=f&cabinet=c&subtab=layout", "finding=f"],
  ["edge=e&finding=f&topology=t", "edge=e&topology=t"],
  ["node=n&edge=e&entity=n", "node=n"],
  ["context=map&mode=sheets&topology=t&entity=+e+", "context=map&entity=e"],
  ["panel=analyze&subtab=estimate", "panel=deliver&subtab=estimate"],
])("normalizes %s with Studio target precedence", (query, expected) => {
  const target = deepLinkParamsFrom(Object.fromEntries(new URLSearchParams(query)));
  expect(buildStudioUrl("", target)).toBe(expected ? "/studio?" + expected : "/studio");
});
