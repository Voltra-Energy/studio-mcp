import { describe, expect, it } from "vitest";
import { DESIGN, envelope, error, MockApi, ORG, PROJECT } from "./helpers/mock-api.js";
import { call, testServer } from "./helpers/server.js";

const base = `/voltra-studio/v2/designs/${DESIGN}`;
const sourceUrl = `https://studio.voltra.test/studio?org=${ORG}&project=${PROJECT}&design=${DESIGN}`;
const revisionsUrl = `${sourceUrl}&panel=deliver&subtab=revisions`;
const optionId = "66666666-6666-4666-8666-666666666666";
const slug = "client-baseline";
const tag = { slug, design_version: 0, label: "Baseline", pinned: false, kind: "milestone", design_id: DESIGN };
const tagResource = envelope("tag-1", "studio.design_tag", tag);
const counts = { added: 0, modified: 1, removed: 0, moved: 1 };
const zero = { added: 0, modified: 0, removed: 0, moved: 0 };
const bySection = { entities: counts, sld: zero, controls: zero, cabinets: zero, layout: zero, project: zero };
const item = {
  id: "b1",
  section: "entities",
  type: "building",
  label: "Annex",
  change: "modified",
  topology_id: null,
  details: ["Height: 3 → 5 m"],
  deltas: [{ metric: "height_m", from: 3, to: 5, unit: "m" }],
};
const diff = envelope("diff/0/3", "studio.design_tag_diff", {
  from_version: 0,
  to_version: 3,
  semantic_diff: {
    identical: false,
    truncated: false,
    counts,
    by_section: bySection,
    items: [item, { ...item, id: "b2", change: "moved" }],
    changed_ids: ["b1", "b2"],
  },
});

function setup(readOnly = false, realPresence = false) {
  const api = new MockApi();
  api.presenceStatus = 204;
  const { server } = testServer(api, { realPresence, env: { VOLTRA_MCP_READ_ONLY: String(readOnly) } });
  const inspect = (view: string, args = {}) => call(server, "studio_inspect", { design_id: DESIGN, view, ...args });
  const mutate = (operations: unknown[], args = {}) => call(server, "studio_mutate", { design_id: DESIGN, tab: "tags", operations, ...args });
  return { api, server, inspect, mutate };
}

describe("studio_inspect design tags", () => {
  it("list_tags resolves design names, passes the cursor and links version zero to Revisions", async () => {
    const { api, inspect } = setup();
    const after = "a+b/c==";
    api.on("GET", `${base}/tags`, () => ({
      data: [tagResource.data],
      meta: { pagination: { has_more: true, cursors: { after: "next" } } },
    }));
    const result = await inspect("tags", { design_id: "Garlic Solar Package", limit: 1, after });
    expect(result.isError).toBe(false);
    expect(result.json).toMatchObject({
      design_id: DESIGN,
      count: 1,
      has_more: true,
      next_after: "next",
      studio_url: revisionsUrl,
      tags: [{ slug, label: "Baseline", pinned: false, version: 0, studio_url: revisionsUrl }],
    });
    const request = api.calls.at(-1);
    expect(request?.headers).toMatchObject({ "x-organization-id": ORG, "x-project-id": PROJECT });
    expect(request?.url).toContain("?limit=1&after=a%2Bb%2Fc%3D%3D");
  });

  it.each([
    [slug, "review_2"],
    [0, "review_2"],
    ["0", 3],
    [slug, 3],
  ])("diff_tags sends from=%s and to=%s with complete section counts", async (from, to) => {
    const { api, inspect } = setup();
    api.on("GET", `${base}/tags:diff`, () => diff);
    const result = await inspect("tag_diff", { from, to, limit: 1 });
    expect(api.calls.at(-1)?.url).toContain(`/tags:diff?from=${from}&to=${to}`);
    expect(result.json).toMatchObject({
      from_version: 0,
      to_version: 3,
      studio_url: revisionsUrl,
      semantic_diff: {
        identical: false,
        counts,
        by_section: bySection,
        truncated: true,
        items: [{ id: "b1", change: "modified", details: item.details }],
      },
    });
    expect(result.text).not.toContain("deltas");
  });

  it("diff_tags preserves the service's partial-version error", async () => {
    const { api, inspect } = setup();
    api.on("GET", `${base}/tags:diff`, () =>
      error(422, "validation_error", "studio.design_version_partial", "This operation requires a complete design version."),
    );
    const result = await inspect("tag_diff", { from: slug, to: 0 });
    expect(result).toMatchObject({ isError: true, json: { error: "studio.design_version_partial", status: 422 } });
    expect(result.json.message).toContain("Choose a complete version");
  });

  it("suggests how to find a recorded version when a tag or version is missing", async () => {
    const { api, inspect } = setup();
    api.on("GET", `${base}/tags:diff`, () => error(404, "not_found", "studio.design_timeline_version_not_found", "Version not found"));
    const result = await inspect("tag_diff", { from: slug, to: 3 });
    expect(result).toMatchObject({ isError: true, json: { error: "studio.design_timeline_version_not_found", status: 404 } });
    expect(result.json.message).toContain("studio_inspect(tags) or pass a recorded timeline version");
    expect(result.json.message).toContain("before timeline capture may need a save first");
  });

  it.each([
    { from: slug },
    { to: 0 },
    { from: "bad/tag", to: 1 },
    { from: 1, to: "2147483648" },
    { from: -1, to: slug },
  ])("rejects invalid references %j", async (args) => {
    const { api, inspect } = setup();
    expect((await inspect("tag_diff", args)).json.error).toBe("invalid_params");
    expect(api.calls.some((c) => c.path.endsWith(":diff"))).toBe(false);
  });
});

describe("studio_mutate tags", () => {
  it("tag_version sends design_version, honors false and emits a presence caption", async () => {
    const { api, server, mutate } = setup(false, true);
    api.on("POST", `${base}/tags`, () => Response.json(tagResource, { status: 201 }));
    const result = await mutate([{ op: "tag_version", slug, label: " Baseline ", version: 0, pinned: false }]);
    await server.presence.flush();
    expect(api.calls.find((c) => c.path.endsWith("/tags"))?.body).toEqual({ slug, label: "Baseline", design_version: 0, pinned: false });
    expect(result.json).toMatchObject({
      applied: [{ op: "tag_version", slug, version: 0, pinned: false, studio_url: revisionsUrl }],
      studio_url: revisionsUrl,
    });
    expect(api.calls.at(-1)?.body).toMatchObject({ status: "working", caption: `Tagged v0 as ${slug}` });
    await server.close();
  });

  it("tag_version defaults to the loaded version, slug label and server pin policy", async () => {
    const { api, mutate } = setup();
    api.on("POST", `${base}/tags`, () => envelope("tag-2", "studio.design_tag", { ...tag, design_version: 3, label: slug, pinned: true }));
    const result = await mutate([{ op: "tag_version", slug }]);
    expect(api.calls.at(-1)?.body).toEqual({ slug, design_version: 3, label: slug });
    expect(result.json.applied).toMatchObject([{ slug, version: 3, label: slug, pinned: true }]);
  });

  it.each([
    "",
    "123",
    "Bad",
    "_bad",
    "tag..b",
    "end-",
    "a/b",
    "a:fork",
    "a\n",
    "x".repeat(101),
  ])("rejects invalid tag_version slug %j", async (invalid) => {
    const { api, mutate } = setup();
    expect((await mutate([{ op: "tag_version", slug: invalid }])).json.error).toBe("invalid_params");
    expect(api.calls.every((c) => c.method === "GET")).toBe(true);
  });

  it.each([
    { op: "tag_version", slug, label: "  " },
    { op: "tag_version", slug, label: "a".repeat(201) },
    { op: "tag_version", slug, version: -1 },
    { op: "tag_version", slug, pinned: "false" },
    { op: "delete_tag", slug: "../a" },
    { op: "fork_option", version: 0, tag: slug },
    { op: "fork_option", version: 1.5 },
    { op: "fork_option", version: 2_147_483_648 },
    { op: "fork_option", name: " " },
    { op: "fork_option", name: "x".repeat(256) },
    { op: "fork_option", tag: "12" },
    { op: "fork_option", slug },
  ])("prevalidates the entire batch before writing %j", async (invalid) => {
    const { api, mutate } = setup();
    const result = await mutate([{ op: "delete_tag", slug }, invalid]);
    expect(result.json.error).toBe("invalid_params");
    expect(api.calls.every((c) => c.method === "GET")).toBe(true);
  });

  it("rejects an unsupported version guard before writing", async () => {
    const { api, mutate } = setup();
    const result = await mutate([{ op: "fork_option" }], { expected_version: 3 });
    expect(result.json).toMatchObject({ error: "invalid_params", message: expect.stringContaining("expected_version") });
    expect(api.calls.every((c) => c.method === "GET")).toBe(true);
  });

  it("surfaces tag_version conflicts without a version retry", async () => {
    const { api, mutate } = setup();
    api.on("POST", `${base}/tags`, () => error(409, "conflict_error", "studio.design_tag_exists", "Duplicate slug"));
    const result = await mutate([{ op: "tag_version", slug }]);
    expect(result).toMatchObject({ isError: true, json: { status: 409, error: "studio.design_tag_exists" } });
    expect(result.json.message).toContain("Duplicate slug\nChoose another slug or run delete_tag first");
    expect(api.calls.filter((c) => c.method === "POST")).toHaveLength(1);
  });

  it("delete_tag handles an empty 204 and encodes a design ID as one path segment", async () => {
    const { api, mutate } = setup();
    const id = "vrn:voltra:design::org/a";
    api.addDesign({ id });
    api.on("DELETE", `/voltra-studio/v2/designs/${encodeURIComponent(id)}/tags/v1.a_2`, () => new Response(null, { status: 204 }));
    const result = await mutate([{ op: "delete_tag", slug: "v1.a_2" }], { design_id: id });
    expect(result.json.applied).toMatchObject([{ op: "delete_tag", slug: "v1.a_2", deleted: true }]);
    expect(api.calls.at(-1)?.body).toBeUndefined();
  });

  it.each([
    [{ version: 0, name: "Option B" }, "versions/0:fork", { name: "Option B" }],
    [{ tag: slug }, `tags/${slug}:fork`, {}],
    [{}, "versions/3:fork", {}],
  ] as const)("fork_option %j creates a scoped Option and links to it", async (args, path, body) => {
    const { api, mutate } = setup();
    const name = "Option B";
    api.on("POST", `${base}/${path}`, () => api.designResource(api.addDesign({ id: optionId, name, version: 0 }), true));
    const result = await mutate([{ op: "fork_option", ...args }]);
    expect(result.json).toMatchObject({
      source_design_id: DESIGN,
      design_id: optionId,
      name,
      version: 0,
      studio_url: sourceUrl.replace(DESIGN, optionId),
      applied: [{ op: "fork_option", design_id: optionId, name, version: 0 }],
    });
    expect(result.text).not.toContain("entities");
    expect(api.calls.at(-1)?.body).toEqual(body);
    expect(api.calls.at(-1)?.headers).toMatchObject({ "x-organization-id": ORG, "x-project-id": PROJECT });
  });

  it("reports successful operations when a later fork fails", async () => {
    const { api, mutate } = setup();
    api.on("POST", `${base}/tags`, () => tagResource);
    api.on("POST", `${base}/tags/${slug}:fork`, () => error(422, "validation_error", "studio.design_version_partial", "Incomplete version"));
    const result = await mutate([
      { op: "tag_version", slug, version: 0 },
      { op: "fork_option", tag: slug },
      { op: "delete_tag", slug },
    ]);
    expect(result.json).toMatchObject({
      error: "studio.design_version_partial",
      message: expect.stringContaining("Choose a complete version"),
      partial_commit: true,
      applied: [{ slug }],
      failed_index: 1,
      failed_op: "fork_option",
    });
    expect(api.calls.some((c) => c.method === "DELETE")).toBe(false);
  });
});

describe("VOLTRA_MCP_READ_ONLY=true", () => {
  const operations = [
    { op: "tag_version", slug },
    { op: "fork_option", tag: slug },
    { op: "delete_tag", slug },
  ];

  it("permits list_tags and diff_tags with no presence writes", async () => {
    const { api, inspect, server } = setup(true, true);
    api.on("GET", `${base}/tags`, () => ({ data: [], meta: { pagination: { has_more: false } } }));
    api.on("GET", `${base}/tags:diff`, () => diff);
    expect((await inspect("tags")).json.tags).toEqual([]);
    expect((await inspect("tag_diff", { from: slug, to: 3 })).json.to_version).toBe(3);
    await server.close();
    expect(api.calls.every((c) => c.method === "GET")).toBe(true);
  });

  it.each(operations)("blocks $op before any lookup", async (op) => {
    const { api, mutate } = setup(true);
    expect(await mutate([op])).toMatchObject({ isError: true, json: { error: "read_only" } });
    expect(api.calls).toEqual([]);
  });

  it("validates a dry run without sending writes", async () => {
    const { api, mutate } = setup(true);
    const result = await mutate([...operations, { op: "fork_option" }], { dry_run: true });
    expect(result.json.applied).toEqual([
      { op: "tag_version", slug, version: 3, label: slug, dry_run: true },
      { op: "fork_option", tag: slug, dry_run: true },
      { op: "delete_tag", slug, dry_run: true },
      { op: "fork_option", version: 3, dry_run: true },
    ]);
    expect(api.calls.every((c) => c.method === "GET")).toBe(true);
  });
});
