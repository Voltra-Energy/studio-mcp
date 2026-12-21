# @voltra/studio-mcp

MCP server for Voltra Studio. Six orthogonal tools cover the Studio, Platform and
DeviceAsset APIs. Use `studio_search` to find an operation and `studio_execute` to call it from trusted local code.

```text
studio_search    discover: 550+ API operations, hardware catalog, USM control profiles, compact schemas
studio_inspect   read: workspaces / projects / sites / site_probe / summary / map / interior / interior_render / documents / protection / sld / controls / cabinet / estimate / findings / tags / tag_diff
studio_mutate    write: create sites, edit map, interior, SLD, protection and controls, plus version tags and Option forks
studio_analyze   validate, simulate, compare_options, or checks including sld_validate, load_flow, short_circuit, arc_flash, protection, duty, controls/cabinet/wiring checks, energy_sim, health
studio_export    deliver: customer proposal PDF, controls package PDF, review ZIP, quote PDF, estimate XLSX, shop DXF, sheets PDF, calc book PDF, sheet SVG
studio_execute   escape hatch: agent-written async JS in a worker-thread vm sandbox with host-authenticated studio/platform/assets.request()
```

Design tools return `studio_url` links to what was inspected or changed.

## Design loop

1. Probe the parcel with `studio_inspect({view: "site_probe", lat, lng, radius_m})`.
   The JSON block includes imagery metadata, DSM terrain, flux and roof data when available.
   Use a radius of 25–300 m. The image travels separately as MCP ImageContent with the
   server's MIME type (default PNG). Images over 4,000,000 base64 characters are omitted
   with a warning. Only a missing probe route triggers the roof preview fallback.
2. Tag the baseline, dry-run changes and save small batches with `studio_mutate`. Use
   `change_summary` to describe a batch or let the tool summarize it. Re-probe with
   `design_id` to inspect the saved placement on the image.
3. After each stage, call `studio_analyze({action: "validate", design_id})` for health,
   coverage gaps and ranked repairs. Fix critical and high findings and repeat.
   `counts` covers all findings, with errors counted as critical. The inline report
   prioritizes repairs above info, shows up to 15 info items and counts omitted repairs
   (including info), info items and coverage gaps separately.
4. `studio_analyze({action: "simulate", design_id, force: true})` starts and polls a
   simulation. Pass `config` for Studio run inputs, including latitude and longitude
   when missing from the design. Supplying config also starts a run. Use `run_id` alone
   to resume, or omit all three to read the latest completed run. Check `newer_run`
   for a more recent pending, running or failed attempt before using those KPIs.
5. Fork an Option from a milestone tag, change the draft and repeat the checks with
   consistent inputs. `studio_analyze({action: "compare_options", design_ids: [a, b]})`
   compares health, stored KPIs and controls estimates by ID or name. Check the run
   version, stale flags and unpriced tags before choosing improvements.

## Install from GitHub Packages

Use Node.js **>=24** and pnpm (the repository pins 10.28.2). This is a restricted
`@voltra` package. Configure the scope in your user `~/.npmrc` and provide a GitHub
Packages token with read access through `GITHUB_PACKAGES_TOKEN`. Keep the token out of
project files. Studio uses a separate `VOLTRA_API_KEY` at runtime.

```ini
@voltra:registry=https://npm.pkg.github.com
//npm.pkg.github.com/:_authToken=${GITHUB_PACKAGES_TOKEN}
```

After publication, pin the reviewed release in the plugin or MCP client. With
`VOLTRA_API_KEY` set, verify the CLI and start a read-only stdio server with

```bash
pnpm dlx @voltra/studio-mcp@0.2.0 --help
pnpm dlx @voltra/studio-mcp@0.2.0 --read-only
```

For a release, run `pnpm pack --dry-run` and verify the executable, compiled `dist/`
and operation index. The prepack script builds TypeScript before packaging.
Publication to GitHub Packages is a separate release step.

## Run from source

Production (`ga`) is the default for both the API and Studio links. Set `VOLTRA_ENV`
only when you intend to change environments.

```bash
pnpm install
pnpm run build:index      # compiles Services/VoltraStudioService/openapi into index/openapi-index.json
pnpm run build            # dist/
VOLTRA_API_KEY=vk_... ./bin/voltra-studio-mcp --read-only
```

Example client configuration for a local build

```json
{
  "mcpServers": {
    "voltra-studio": {
      "command": "node",
      "args": ["/path/to/Tools/VoltraStudioMCP/bin/voltra-studio-mcp"],
      "env": { "VOLTRA_API_KEY": "vk_...", "VOLTRA_ORG_ID": "<org uuid>" }
    }
  }
}
```

### Configuration

| Variable | Meaning |
| --- | --- |
| `VOLTRA_API_KEY` | Organization API key (`vk_...`), sent as `x-api-key` |
| `VOLTRA_BEARER_TOKEN` | Alternative: a Platform JWT, sent as `Authorization: Bearer` |
| `VOLTRA_ENV` | `ga` (default) → `api.voltra.com` / `studio.voltra.com`; `dev` → `api.voltra.sh` / `studio.voltra.sh`; `local` → service ports 4025 / 4000 / 4027 |
| `VOLTRA_ORG_ID`, `VOLTRA_PROJECT_ID` | Workspace name or UUID and project UUID. Names resolve through Platform before scoped requests. |
| `VOLTRA_STUDIO_URL`, `VOLTRA_API_URL` | Override the Studio web and API gateway URLs |
| `VOLTRA_STUDIO_API_URL`, `VOLTRA_PLATFORM_API_URL`, `VOLTRA_ASSETS_API_URL` | Override one service root |
| `VOLTRA_MCP_ARTIFACT_DIR` | Where large outputs and exports are written (default `~/.voltra/studio-mcp/artifacts`) |
| `VOLTRA_MCP_READ_ONLY` or `--read-only` | Set the variable to `1`, `true` or `yes` (case-insensitive) to refuse writes and restrict Code Mode requests to GET and HEAD |
| `VOLTRA_MCP_PACKS` or `--packs` | Tool packs to enable (default `core`) |
| `VOLTRA_MCP_REQUEST_TIMEOUT_MS` | Per-request timeout to the APIs (default 30000; anything that is not a positive number is ignored) |
| `VOLTRA_SESSION_ID` | Session shared by presence and Studio writes (one UUID per server run by default) |
| `VOLTRA_AGENT_NAME` | Override the host name from MCP initialize for presence and Studio writes. Defaults to Voltra Studio MCP when no host is known. |

Every HTTP request carries `x-voltra-mcp-version` from the installed package.
A server upgrade advisory adds a separate text note once per MCP server session.
Update the installed package or plugin pin and restart the client to use the new version.

The output redactor filters configured secrets, API key patterns and bearer tokens before measuring or spilling responses.

## Architecture

```text
src/server.ts              StudioMCPServer: protocol-agnostic assembly (config, clients, registry, context)
src/transports/stdio.ts    Phase 1: stdio CLI (bin/voltra-studio-mcp)
src/transports/http-worker.ts  Phase 2 non-production Streamable HTTP prototype
src/middleware/
  registry.ts              pack-gated MCPToolRegistry + the per-call pipeline
  argument-aliases.ts      designId/design/id → design_id (per-schema canonical key), unknown keys rejected
  name-resolver.ts         names, tags and codes → ids with cached lookups and didYouMean
  bounded-output.ts        16 KiB inline cap; larger payloads spill to the artifact dir with a summary
  presence.ts              fire-and-forget POST /v2/designs/:design_id/presence reports {session_id, actor, status, place, target_id, caption}; 403/404/405/501 disables for the session, --read-only sends none, close() reports idle
src/tools/                 the six core tools
src/sandbox/vm.ts          Code Mode sandbox (worker thread with an empty env, node:vm inside it, bridges passed to the prelude, strings-only crossing, terminated at the time limit)
src/studio/                deep links, design loading, map entity edits, version tags and forks
src/geometry/              ring validation, WGS84 metres, inward offset, solar panel fill
src/search/index.ts        operation index loader + keyword search
scripts/build-openapi-index.ts   spec → index/openapi-index.json (plus scripts/extra-operations.json for Platform/DeviceAsset)
```

Only stdio is intended for local use today. The **Phase 2 HTTP Worker is non-production**.
Deployment requires Worker-native execution, export storage and output spilling, plus
an explicit set of supported tools and a verified per-caller identity contract.

Tool calls go through alias normalization, validation, read-only enforcement, name
resolution, validation of resolved arguments, execution, redaction and output bounding.
The 16 KiB UTF-8 budget includes the serialized artifact notice. Large payloads
remain available in full on disk after redaction.

Follow Agent requires design write access and a deployed presence endpoint. Read-only
servers suppress presence. The default actor is “Voltra Studio MCP”. Long calls renew
every five seconds after the design loads. On stdin EOF, transport close, SIGINT or
SIGTERM, the CLI allows up to two seconds to finish outstanding reports and send
`idle` for each project and design in the session.

### Deep links

Studio is a single page at `/studio` with its state in the query string. Links are written
the way Studio's `buildStudioDeepLink` writes them (`Web/Applications/Studio/src/lib/editor-url.ts`):
the editor's address (`org`, `project`, `plan`, `design`, `site`, `context=map|sld|controls|plan`,
`mode`, `building`, `level`, `room`, `drawer`, Plan's `area`/`tab`/`item`, `node`, `edge`,
`topology`, `equipment`, `revision`) and where the link lands (`panel=details|analyze|deliver|collaborate`,
`subtab`, a Map `entity`, a `cabinet` with its `surface=plate|door`, a drawing `sheet`, a
`finding`). An area alone selects Plan. The first available destination wins in the
order node, edge, finding, cabinet, sheet, entity. A destination suppresses sub-tabs.
Use each finding's typed `target` or `studio_url`. Only a node or edge carries a
topology. A surface requires a cabinet. The cabinet view selects a design's only
cabinet automatically. For multiple cabinets, pass `cabinet_id` to open a specific
surface. Use raw sheet keys for previews and downloads.

### Customer documents and floor plans

Use `studio_inspect({view: "documents", project_id})` before designing. A configured
project or a `design_id` can supply the project. Use `next_after` as `after` for more files.
Pass `document_id` to inspect a file.
The default is page 1 with up to 16,000 characters. Set `page` and `max_chars` to read
a specific page or shorten the excerpt. DXF files can return a `dxf_summary`.

After interior edits, run `studio_inspect({view: "interior_render", design_id, building_id})`.
Choose a floor with `level_id`. The default width is 1024 px and both `include_clearances`
and `include_cable_routes` default to true. Compare the floor plan with customer drawings,
check clearances and unplaced equipment, correct the layout and render again.

These views return the image first when present, followed by JSON metadata. Images above
4,000,000 base64 characters are omitted with a warning. A missing rendering or inspection
route returns `available: false`. An inaccessible resource still produces an error.

### Which tools can change the design?

| Tool | Write behavior |
| --- | --- |
| `studio_search` | Discovers API operations, schemas and catalogue items. |
| `studio_inspect` | Reads the design, stable record IDs, versions and findings. |
| `studio_analyze` | Can start studies and simulation jobs. Keeps the source design intact. |
| `studio_export` | Creates deliverables and can write local files. Keeps the source design intact. |
| `studio_mutate` | Edits by target, generates proposals, creates sites and options, and manages tags. Use this for design changes. |
| `studio_execute` | Runs trusted raw requests. Blocks v1 design data replacement and requires a version for SLD generation. Other writes can bypass the checks in `studio_mutate`. |

Roll out the Studio service before the MCP package and plugin. Older endpoints can reject
record edits or ignore a generation pin. Stop on an unsupported edit and check the service
version. Avoid substituting a full save or a regeneration.

### Mutations

MCP checks operation shapes before writing. Some targets depend on earlier writes.
Server-side checks can still fail during execution. Map edits save together. SLD and
controls operations commit separately in order. A later failure returns an MCP error
with `partial_commit: true`, `applied`, `last_committed_version`, `failed_op` and
zero-based `failed_index`. Entries with `version_after` are committed writes. Inspect
the latest state before retrying a failed operation.

- Pin `expected_version` to the version reviewed for the first write. Subsequent
  writes use the returned version. An SLD conflict stops the batch. Inspect the
  latest diagram and review the remaining operations before resubmitting. Unpinned
  map edits can retry once if they preserve concurrent changes. Interior retries
  require unchanged layout, entities and geographic reference.
- Use a separate map batch of `{"op":"patch","id":"roof-1","label":"North roof"}`
  to change display labels while preserving geometry and equipment names.
  Geometry edits send only creates, changed fields, explicitly cleared fields and
  deletions by stable ID. A polygon ring is one field. On building edits, include all
  retained blocks. To deliberately collapse custom blocks into one default block,
  pass `replace_blocks: true` and omit `blocks`. Interior placements, routes
  and their equipment share a single layout PATCH and one design version.
  A failed validation or conflict leaves both sections untouched. Missing section
  routes stop the edit.
- SLD `fit_parts` evaluates candidates without saving, even in a dry run. It returns
  `topology_id`, `node_id` and `parts` without consuming a version pin. Prefer `patch` for
  individual nodes and edges or `place_equipment` to add an existing register item.
  For example, `{"op":"patch","node_updates":[{"id":"n1","label":"Main"}]}` changes
  just the label. Send only the fields that changed. Within node or edge `properties`,
  a value of `null` removes that key.
  Use `{"op":"patch","service_voltage_v":12470}` to change only the service voltage.
  This preserves the diagram and other service fields. Review the validations for
  equipment and connections that may now need adjustment. A live voltage patch
  checks the preview first so older servers cannot silently ignore it.
  `generate` rebuilds the diagram from the service and register. Its dry run only
  describes the request. A live rebuild requires the reviewed `expected_version` on the batch.
  A dry-run patch calls `:validate`. Sync control power accepts a service dry run.
- On the controls tab, inspect `controls.records` or the cabinet view's `cabinets`,
  `panels` and `wire_list`. Pass the reviewed design version as top-level `expected_version`.
  For example, `{"op":"patch","section":"controls","edits":[{"collection":"devices","id":"plc-1","label":"Main PLC"}]}`.
  Labels also work for networks, signals, functions, cabinets and panels. Use section
  `cabinets` with `{"collection":"wires","id":"w1","note":"Spare"}` to edit a note.
  Wire numbers may only fill an unassigned number. Each ID must match exactly once.
- `generate`, `cabinets_generate` and `wiring_number` return proposals by default.
  Review the change count and the first 20 changes. Save each proposal separately
  with `persist: true` and top-level `expected_version`. Generation replaces one section.
  Numbering sends only proposed wire numbers by ID. Custom numbering inputs are
  preview-only. Inspect again on conflict. A proposal does not change the stored
  inputs to the next generator.

### Sites and protection settings

- Create a site without a design using `studio_mutate({tab: "site", dry_run: true,
  operations: [{op: "create_site", project_id, name, address, latitude, longitude}]})`.
  Only the project UUID and name are required. Inline location fields become a Platform
  `location`. You can also provide a nested `location` or an existing `location_id`.
  Review the preview, then omit `dry_run` to save. Read `site_id` from `applied`.
- Call `studio_inspect({view: "protection", design_id})` for devices and library fields.
  Use `{op: "patch_protection_settings", node_id, settings, expected_version}` to change
  selected settings. Pin the **device** version on each operation. MCP merges the patch,
  checks required trip inputs and sends one versioned device PUT. Preview with `dry_run: true`.
  Use `set_protection_device` with family, library_id and complete settings for a new
  device (version 0) or an explicit replacement (requires its reviewed version).
  `{op: "delete_protection_device", node_id, expected_version}` clears the reviewed
  device version. A stale delete fails with 409. Reinspect before retrying.
  Verify saved settings and rerun the protection check.
- Both tabs commit each operation separately. Check `partial_commit`, `applied` and
  `failed_index` before retrying. Neither tab takes a top-level design version.

### Design tags and Option forks

Use `studio_inspect` with a `design_id` and either view, including in read-only mode.

- `tags` lists tags newest first. Pass `next_after` back as `after` for the next
  page (up to 100 per request). Each tag includes its timeline `version` and a
  `studio_url` that opens Deliver → Revisions without selecting a sealed revision.
- `tag_diff` compares `from` to `to`. Each can be a tag slug or a decimal version,
  including zero. `semantic_diff.counts` and `by_section` cover the whole diff.
  `limit` bounds the item list, and `truncated` indicates omitted items.

Use `studio_mutate` with `tab: "tags"` to name a version and fork it in order.

```json
{
  "design_id": "Garlic Solar Package",
  "tab": "tags",
  "operations": [
    { "op": "tag_version", "slug": "client-baseline", "label": "Client baseline" },
    { "op": "fork_option", "tag": "client-baseline", "name": "Option B" }
  ]
}
```

- `tag_version` defaults to the version loaded at the start of the call, the slug
  as its label and `pinned: true` to protect the version from pruning. Slugs use
  1–100 lowercase letters or digits with single internal separators (`.`, `_`, `-`).
  All-digit slugs are reserved. A duplicate returns `409 studio.design_tag_exists`.
- `fork_option` takes an optional `name` and either `version` or `tag`. Omit both
  references to fork the current version. Studio reuses the stored sections in a
  new draft Option. Its `applied` entry includes `design_id`, `name`, `version: 0`
  and `studio_url`. A single fork also returns those fields at the top level.
  Both diff and fork require complete versions (`422 studio.design_version_partial`).
- `delete_tag` takes a `slug` and releases its pin. Repeating the deletion is safe.

Tag operations preserve the source version and commit separately. They support
`dry_run` for local validation and reject `expected_version`. On partial failure,
check `applied` and `failed_index` before retrying.

### Map geometry and LayoutModel

Supply world coordinates in `[lng, lat]` order. Polygon anchors use the closed
ring's vertex mean. Child anchors subtract the parent's world longitude, latitude
and elevation. Roof arrays use `parent_id` for the building and `parent_face_id`
for its block. Setbacks that consume the polygon yield zero panels. Invalid pitch
and grids over 250,000 cells are rejected. Saved arrays retain module count,
area and kWdc while omitting computed panels. Pitched roofs require Studio's
roof mesh resolver.

Ground and carport arrays exclude panel centres inside unparented equipment
pads and a 1 m buffer, using stored dimensions and facing or class defaults.
Panel corners can still overlap a pad if they extend more than 1 m from the centre.

A controls check does not evaluate map working-space clearances.

The standalone package mirrors LayoutModel at `5101d90b77` until #11289 lands.
Once its built NodeNext export is available to this package, replace the local
builders and grid code with `buildBuildingEntities`, `buildEquipmentEntity`,
`buildSolarArrayEntity` and `persistedEntity` from `@voltra/layout-model`.
Pass the parent world anchor and site entities, supply the host surface and pad
resolvers, validate computed arrays before stripping panels and keep the Shafter
and rooftop parity tests. The current build needs no Web workspace dependency.

### Exports and analysis

The two PDF presets append distinct `-customer-proposal.pdf` and
`-controls-package.pdf` suffixes. Each result includes the `design_version`
observed when its export began. Compare versions across the packet. Independent
downloads do not lock a shared rendering snapshot. Review failed, skipped, pending
and stale checks separately before handing off deliverables.

### Code Mode

Only run trusted code locally. A worker thread with an empty environment runs
the async function in a Node `vm` context. Host-side bridges apply credentials
and enforce request policy. These controls provide no security boundary for
untrusted code. Hosted execution needs separately enforced isolation.

The worker has a 15-second deadline, 50-request limit and 512 KiB result cap.
Termination aborts outstanding host requests. A server may already have received
a write. If completion is uncertain, `mutated` is `"unknown"`. Inspect the target
before retrying.

## Develop

```bash
pnpm test                               # vitest, mock HTTP, 100+ tests
pnpm run typecheck                      # src
pnpm exec tsc --noEmit -p tsconfig.tests.json
pnpm run build:index && pnpm run build
```

The index builder uses the Studio OpenAPI fragments first. Remove the transitional
`scripts/studio-fallbacks.json` entries and loader once #11288 and #11291 are
available on trunk. Duplicate operation IDs fail the build.

The tests include a tool-definition budget (all six definitions under 10 KB / ~2,500
tokens, input schemas alone under ~2,000), sandbox isolation probes, and mock-server
runs of every tool.
