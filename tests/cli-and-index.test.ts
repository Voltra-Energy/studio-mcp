import { tmpdir } from "node:os";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { buildIndex } from "../scripts/build-openapi-index.js";
import { loadConfig, redact } from "../src/config.js";
import { parseArgs, USAGE } from "../src/transports/stdio.js";

describe("stdio CLI flags", () => {
  it("honors the same read-only values as loadConfig and lets --read-only enable it", () => {
    for (const value of ["1", "true", " TRUE ", "Yes", "0", "false", "no", "", undefined]) {
      const env = { VOLTRA_MCP_READ_ONLY: value };
      expect(parseArgs([], env).readOnly).toBe(loadConfig({ env }).readOnly);
      expect(parseArgs(["--read-only"], env).readOnly).toBe(true);
    }
  });

  it("rejects unsupported flags that would disable read-only mode", () => {
    for (const flag of ["--no-read-only", "--read-only=false"]) {
      expect(() => parseArgs([flag], { VOLTRA_MCP_READ_ONLY: "true" })).toThrow(/unknown flag/);
    }
  });

  it("parses read-only, env, packs and directories without touching credentials", () => {
    const o = parseArgs(["--read-only", "--env", "dev", "--packs", "core,extra", "--artifact-dir", "/tmp/a", "--org", "o1", "--project", "p1"], { VOLTRA_API_KEY: "vk_from_env_only_000000" });
    expect(o.readOnly).toBe(true);
    expect(o.packs).toEqual(["core", "extra"]);
    expect(o.env).toMatchObject({ VOLTRA_ENV: "dev", VOLTRA_MCP_ARTIFACT_DIR: "/tmp/a", VOLTRA_ORG_ID: "o1", VOLTRA_PROJECT_ID: "p1", VOLTRA_API_KEY: "vk_from_env_only_000000" });
    expect(parseArgs(["--help"], {}).help).toBe(true);
    expect(() => parseArgs(["--bogus"], {})).toThrow(/unknown flag/);
    expect(USAGE).toContain("--read-only");
  });
});

describe("config", () => {
  it("maps environments to API, service and Studio URLs", () => {
    const ga = loadConfig({ env: { VOLTRA_API_KEY: "vk_abcdefgh12345678", HOME: "/h" } }); // gitleaks:allow
    expect(ga).toMatchObject({ env: "ga", apiBaseUrl: "https://api.voltra.com", studioUrl: "https://studio.voltra.com", artifactDir: "/h/.voltra/studio-mcp/artifacts", readOnly: false, packs: ["core"] });
    expect(ga.serviceUrls).toEqual({ studio: "https://api.voltra.com/voltra-studio", platform: "https://api.voltra.com/platform", assets: "https://api.voltra.com/device-asset" });
    const dev = loadConfig({ env: { VOLTRA_ENV: "dev", VOLTRA_BEARER_TOKEN: "eyJ.token.here", HOME: "/h" } });
    expect(dev.serviceUrls.studio).toBe("https://api.voltra.sh/voltra-studio");
    expect(dev.studioUrl).toBe("https://studio.voltra.sh");
    const local = loadConfig({ env: { VOLTRA_ENV: "local", HOME: "/h" } });
    expect(local.serviceUrls).toEqual({ studio: "http://localhost:4025", platform: "http://localhost:4000", assets: "http://localhost:4027" });
    expect(loadConfig({ env: { VOLTRA_ENV: "dev", VOLTRA_STUDIO_API_URL: "http://127.0.0.1:9", HOME: "/h" } }).serviceUrls.studio).toBe("http://127.0.0.1:9");
  });

  it("rejects malformed keys and env names; redacts keys and bearers", () => {
    expect(() => loadConfig({ env: { VOLTRA_API_KEY: "not-a-key", HOME: "/h" } })).toThrow(/vk_/);
    expect(() => loadConfig({ env: { VOLTRA_ENV: "mars", HOME: "/h" } })).toThrow(/ga\|dev\|local/);
    expect(redact("key vk_abcdefghijklmnop and Authorization: Bearer abcdefghijklmnopqrstuvwxyz0123 and my_secret", ["my_secret"])).toBe("key vk_[REDACTED] and Authorization: Bearer [REDACTED] and [REDACTED]");
  });
});

describe("build-openapi-index", () => {
  const specDir = resolve(import.meta.dirname, "..", "..", "..", "Services", "VoltraStudioService", "openapi");
  it("prefers the live route and rejects duplicate operation IDs", () => {
    const dir = mkdtempSync(resolve(tmpdir(), "studio-spec-"));
    mkdirSync(resolve(dir, "paths"));
    const put = (path: string) => writeFileSync(resolve(dir, "paths", encodeURIComponent(path) + ".json"),
      JSON.stringify({ post: { operationId: "associateDesignV1", summary: "live" } }));
    put("/v1/designs/{id}:associate");
    expect(buildIndex(dir).operations.filter(o => o.id === "associateDesignV1")).toMatchObject([{ summary: "live" }]);
    put("/another");
    expect(() => buildIndex(dir)).toThrow(/Duplicate operationId: associateDesignV1/);
  });

  it.skipIf(!existsSync(specDir))("indexes every operation of the committed Studio spec", () => {
    const index = buildIndex(specDir);
    const studio = index.operations.filter((o) => o.service === "studio");
    expect(studio.length).toBeGreaterThanOrEqual(531);
    expect(new Set(index.operations.map(o => o.id)).size).toBe(index.operations.length);
    expect(studio.find(o => o.id === "associateDesignV1")?.body).toEqual(["organization_id"]);
    for (const section of ["Entities", "Controls", "Cabinets"]) {
      expect(studio.find(o => o.id === "updateDesign" + section + "V2")?.body)
        .toEqual(["edits", section.toLowerCase(), "expected_version"].sort());
    }
    expect(studio.find(o => o.id === "updateDesignLayoutV2")?.body).toEqual(["edits", "expected_version", "layout", "layout_origin"]);
    expect(studio.find(o => o.id === "reportDesignPresenceV2")?.body).toContain("session_id");
    const gen = index.operations.find((o) => o.id === "generateSingleLineDiagramV2")!;
    expect(gen).toMatchObject({ method: "POST", path: "/v2/designs/{design_id}/single-line-diagram:generate", effect: "command", domain: "single-line-diagram" });
    expect(gen.body).toEqual(["expected_version", "layout_version", "replace_hand_edits", "service"]);
    for (const id of ["updateSingleLineDiagramV2", "validateSingleLineDiagramV2"]) {
      expect(index.operations.find(o => o.id === id)!.body).toEqual(expect.arrayContaining(["expected_version", "service_voltage_v"]));
    }
    for (const op of index.operations) {
      expect(["read", "write", "command", "irreversible"]).toContain(op.effect);
      expect(op.summary.length).toBeGreaterThan(0);
    }
    const sld = index.schemas.sld as Record<string, unknown>;
    expect(JSON.stringify(sld)).not.toContain("x-struct");
    expect(Object.keys(sld)).toContain("SingleLineDiagramResource");
  });
});
