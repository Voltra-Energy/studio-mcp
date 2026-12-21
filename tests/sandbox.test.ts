import { call, testServer } from "./helpers/server.js";
import { describe, expect, it } from "vitest";
import { ApiLookups } from "../src/client/lookups.js";
import { createClients } from "../src/client/http.js";
import { loadConfig, secretsOf } from "../src/config.js";
import { NameResolver } from "../src/middleware/name-resolver.js";
import { NoopPresenceReporter } from "../src/middleware/presence.js";
import { runInSandbox, type SandboxHost } from "../src/sandbox/vm.js";
import { createSandboxHost, hasPathTraversal } from "../src/tools/studio_execute.js";
import type { ToolContext } from "../src/types.js";
import { BASE, MockApi, ORG, PROJECT } from "./helpers/mock-api.js";

const SECRET = "vk_super_secret_1234567890";
const ENV_SECRET = "vk_leak_test_0123456789"; // gitleaks:allow

function host(overrides: Partial<SandboxHost> = {}): SandboxHost & { calls: unknown[] } {
  const calls: unknown[] = [];
  return {
    calls,
    async request(req) {
      calls.push(req);
      if (req.path === "/v2/fail") {
        const e = new Error("studio GET /v2/fail -> 404 studio.not_found") as Error & { status?: number; code?: string };
        e.name = "ApiError";
        e.status = 404;
        e.code = "studio.not_found";
        throw e;
      }
      return { status: 200, headers: { "content-type": "application/json" }, body: { data: { echo: req.path, method: req.method, body: req.body }, meta: {} } };
    },
    deepLink(params) {
      return `https://studio.test/studio?design=${String(params.design_id ?? params.design)}`;
    },
    ...overrides,
  };
}

describe("sandbox isolation", () => {
  it("hides process, require, fetch, module and globalThis escapes", async () => {
    const r = await runInSandbox(
      `return {
        process: typeof process, require: typeof require, fetch: typeof fetch, module: typeof module,
        Buffer: typeof Buffer, setTimeout: typeof setTimeout, importMeta: (() => { try { return typeof __filename } catch { return "err" } })(),
        env: (() => { try { return globalThis.process?.env } catch (e) { return "err" } })(),
      };`,
      host(),
    );
    expect(r.ok).toBe(true);
    expect(r.result).toEqual({ process: "undefined", require: "undefined", fetch: "undefined", module: "undefined", Buffer: "undefined", setTimeout: "undefined", importMeta: "undefined", env: undefined });
  });

  it("exposes no bridge global and blocks host-realm reach through results and constructors", async () => {
    const r = await runInSandbox(
      `const probes = {};
       probes.bridgeType = typeof __bridge;
       probes.deepLinkType = typeof __deepLink;
       probes.bridgeGlobal = typeof globalThis.__bridge;
       try { __bridge.constructor("return process")(); probes.viaCtor = "ran"; } catch (e) { probes.viaCtor = "blocked:" + e.constructor.name; }
       const res = await studio.get("/v2/x");
       try { probes.viaResult = res.constructor.constructor("return typeof process")(); } catch (e) { probes.viaResult = "blocked"; }
       try { probes.viaFn = (function(){}).constructor("return typeof process")(); } catch (e) { probes.viaFn = "blocked"; }
       try { probes.viaAsync = (async () => {}).constructor("return typeof process")(); } catch (e) { probes.viaAsync = "blocked"; }
       try { probes.viaHelper = studio.get.constructor("return typeof process")(); } catch (e) { probes.viaHelper = "blocked"; }
       return probes;`,
      host(),
    );
    expect(r.ok).toBe(true);
    const p = r.result as Record<string, unknown>;
    expect(p.bridgeType).toBe("undefined");
    expect(p.deepLinkType).toBe("undefined");
    expect(p.bridgeGlobal).toBe("undefined");
    expect(String(p.viaCtor)).toMatch(/^blocked:ReferenceError/);
    expect(["blocked", "undefined"]).toContain(p.viaResult);
    expect(["blocked", "undefined"]).toContain(p.viaFn);
    expect(["blocked", "undefined"]).toContain(p.viaAsync);
    expect(["blocked", "undefined"]).toContain(p.viaHelper);
  });

  it("refuses eval-style code generation", async () => {
    const r = await runInSandbox(`return eval("1+1")`, host());
    expect(r.ok).toBe(false);
    expect(r.error?.message).toMatch(/Code generation from strings disallowed/);
  });

  it("never sees credentials and strips auth headers the code tries to set", async () => {
    const h = host();
    const r = await runInSandbox(
      `const a = await studio.request("GET", "/v2/designs/d1/health", undefined, { headers: { Authorization: "Bearer stolen", "x-api-key": "${SECRET}", "x-custom": "ok" } });
       return { a, hasSecret: JSON.stringify(globalThis).includes("${SECRET}") };`,
      h,
    );
    expect(r.ok).toBe(true);
    const req = h.calls[0] as { headers: Record<string, string> };
    expect(req.headers).toEqual({ Authorization: "Bearer stolen", "x-api-key": SECRET, "x-custom": "ok" });
    expect(JSON.stringify(r.result)).not.toContain(SECRET);
    expect((r.result as { hasSecret: boolean }).hasSecret).toBe(false);
  });

  it("runs studio/platform/assets helpers, unwraps data, supports raw and logs", async () => {
    const h = host();
    const r = await runInSandbox(
      `console.log("hello", { n: 1 });
       const d = await studio.get("/v2/designs/d1/health");
       const p = await platform.post("/v1/sites", { name: "x" });
       const raw = await assets.request("GET", "/v2/devices", undefined, { raw: true, query: { search: "sma" } });
       return { d, p, status: raw.status, link: deepLink({ design_id: "d1" }) };`,
      h,
    );
    expect(r.ok).toBe(true);
    expect(r.result).toEqual({ d: { echo: "/v2/designs/d1/health", method: "GET" }, p: { echo: "/v1/sites", method: "POST", body: { name: "x" } }, status: 200, link: "https://studio.test/studio?design=d1" });
    expect(r.logs).toEqual(['hello {"n":1}']);
    expect(r.requests).toHaveLength(3);
    expect((h.calls[2] as { service: string; query: unknown }).service).toBe("assets");
    expect((h.calls[2] as { query: unknown }).query).toEqual({ search: "sma" });
  });

  it("reports a deep link the host rejects as an error string, not an exception", async () => {
    const r = await runInSandbox(`return deepLink({ design_id: "nope" })`, host({ deepLink: () => { throw new Error("no such design"); } }));
    expect(r.ok).toBe(true);
    expect(r.result).toBe("error: no such design");
  });

  it("surfaces request errors with status and code", async () => {
    const r = await runInSandbox(`try { await studio.get("/v2/fail") } catch (e) { return { name: e.name, status: e.status, code: e.code, msg: e.message } }`, host());
    expect(r.result).toEqual({ name: "ApiError", status: 404, code: "studio.not_found", msg: "studio GET /v2/fail -> 404 studio.not_found" });
  });

  it("reports syntax and runtime errors without crashing", async () => {
    expect((await runInSandbox(`return (`, host())).error?.name).toBe("SyntaxError");
    const rt = await runInSandbox(`throw new TypeError("boom")`, host());
    expect(rt.ok).toBe(false);
    expect(rt.error).toEqual({ name: "TypeError", message: "boom" });
  });

  it("times out a hanging run and a tight loop", async () => {
    const hanging = await runInSandbox(`await new Promise(() => {}); return 1;`, host(), { timeoutMs: 300 });
    expect(hanging.timed_out).toBe(true);
    expect(hanging.error?.name).toBe("TimeoutError");
    const loop = await runInSandbox(`while (true) {}`, host(), { timeoutMs: 1500 });
    expect(loop.ok).toBe(false);
    expect(loop.timed_out).toBe(true);
  });

  it("caps the number of requests and the result size", async () => {
    const many = await runInSandbox(`for (let i = 0; i < 5; i++) await studio.get("/v2/x"); return "done"`, host(), { maxRequests: 3 });
    expect(many.ok).toBe(false);
    expect(many.error?.message).toContain("request limit");
    const big = await runInSandbox(`return "x".repeat(5000)`, host(), { maxResultBytes: 1000 });
    expect(big.ok).toBe(false);
    expect(big.error?.name).toBe("LimitError");
  });
});

describe("sandbox regressions", () => {
  it("leaks nothing from process.env through a malformed bridge call or a caught error", async () => {
    const before = process.env.VOLTRA_API_KEY;
    process.env.VOLTRA_API_KEY = ENV_SECRET;
    try {
      const r = await runInSandbox(
        `const probes = {};
         try { __bridge("{bad", null); probes.bad = "ran"; } catch (e) {
           probes.bad = e.constructor.name;
           try { probes.leak = e.constructor.constructor("return process.env.VOLTRA_API_KEY")(); } catch (e2) { probes.leak = "blocked"; }
         }
         try { __bridge("{}", null); probes.empty = "ran"; } catch (e) { probes.empty = e.constructor.name; }
         probes.global = typeof globalThis.__bridge;
         probes.env = (() => { try { return process.env.VOLTRA_API_KEY } catch (e) { return "err:" + e.constructor.name } })();
         try { await studio.get("/v2/fail") } catch (e) {
           try { probes.viaApiError = e.constructor.constructor("return process.env.VOLTRA_API_KEY")(); } catch (e2) { probes.viaApiError = "blocked"; }
         }
         console.log("probe", probes);
         return probes;`,
        host(),
      );
      expect(r.ok).toBe(true);
      const p = r.result as Record<string, unknown>;
      expect(p.bad).toBe("ReferenceError");
      expect(p.leak).toBe("blocked");
      expect(p.empty).toBe("ReferenceError");
      expect(p.global).toBe("undefined");
      expect(p.env).toBe("err:ReferenceError");
      expect(p.viaApiError).toBe("blocked");
      expect(JSON.stringify(r)).not.toContain(ENV_SECRET);
    } finally {
      if (before === undefined) delete process.env.VOLTRA_API_KEY;
      else process.env.VOLTRA_API_KEY = before;
    }
  });

  it("terminates an infinite loop after an await within the timeout", async () => {
    const t0 = Date.now();
    const r = await runInSandbox(`await studio.get("/v2/designs"); while (true) {}`, host(), { timeoutMs: 500 });
    const elapsed = Date.now() - t0;
    expect(r.ok).toBe(false);
    expect(r.timed_out).toBe(true);
    expect(r.error?.name).toBe("TimeoutError");
    expect(r.requests).toHaveLength(1);
    expect(elapsed).toBeLessThan(3000);
  });

  it("rejects code that closes the function it runs in", async () => {
    const withReturn = await runInSandbox(`})(); return 1; (async () => {`, host());
    expect(withReturn.ok).toBe(false);
    expect(withReturn.error?.name).toBe("SyntaxError");
    const h = host();
    const noReturn = await runInSandbox(`})(); globalThis.pwned = 1; (async () => { await studio.get("/v2/escaped");`, h);
    expect(noReturn.ok).toBe(false);
    expect(noReturn.error?.name).toBe("SyntaxError");
    expect(h.calls).toHaveLength(0);
    const comment = await runInSandbox(`}) /* `, host());
    expect(comment.ok).toBe(false);
    expect(comment.error?.name).toBe("SyntaxError");
  });
});

describe("createSandboxHost", () => {
  const LEAK_KEY = "vk_test_secret_key_0123456789abcdef"; // gitleaks:allow
  const LEAK_BEARER = "Bearer abcdefghijklmnopqrstuvwxyz";

  function sandboxHost(api: MockApi, readOnly = false): { ctx: ToolContext; host: SandboxHost } {
    const config = loadConfig({ env: { VOLTRA_ENV: "dev", VOLTRA_API_URL: BASE, VOLTRA_API_KEY: LEAK_KEY, VOLTRA_ORG_ID: ORG, HOME: "/tmp" } });
    const clients = createClients(config, api.fetch);
    const ctx = { config, clients, resolver: new NameResolver(new ApiLookups(clients)), presence: new NoopPresenceReporter(), index: { operations: [], schemas: {} } as never, readOnly, secrets: secretsOf(config) } as ToolContext;
    return { ctx, host: createSandboxHost(ctx, { orgId: ORG, projectId: PROJECT }) };
  }

  it("strips credential, session, tenant and proxy headers the sandbox sets", async () => {
    const api = new MockApi();
    api.on("GET", "/voltra-studio/v2/probe", () => ({ data: { ok: true } }));
    const { host: h } = sandboxHost(api);
    const res = await h.request({
      service: "studio",
      method: "GET",
      path: "/v2/probe",
      headers: {
        Authorization: "Bearer stolen",
        "X-Api-Key": "vk_attacker_00000000",
        cookie: "session=abc",
        "x-session-token": "tok",
        "x-session-id": "sid",
        "x-organization-id": "org_attacker",
        "x-project-id": "proj_attacker",
        host: "evil.example",
        "x-forwarded-for": "1.2.3.4",
        "x-forwarded-host": "evil.example",
        "x-forwarded-proto": "https",
        "x-custom": "ok",
      },
    });
    expect(res.status).toBe(200);
    const sent = api.calls.find((c) => c.path === "/voltra-studio/v2/probe")!;
    expect(sent.headers["x-custom"]).toBe("ok");
    expect(sent.headers["x-api-key"]).toBe(LEAK_KEY);
    expect(sent.headers["x-organization-id"]).toBe(ORG);
    expect(sent.headers["x-project-id"]).toBe(PROJECT);
    for (const k of ["authorization", "cookie", "x-session-token", "x-session-id", "host", "x-forwarded-for", "x-forwarded-host", "x-forwarded-proto"]) expect(sent.headers[k]).toBeUndefined();
  });

  it("prevents whole-design replacement or unpinned regeneration through raw requests", async () => {
    const api = new MockApi();
    const { host: h } = sandboxHost(api);
    await expect(h.request({ service: "studio", method: "DELETE", path: "/v2/designs/d1/protection-devices/n1" })).rejects.toThrow(/expected_version/);
    await expect(h.request({ service: "studio", method: "PATCH", path: "/v1/designs/d1?fields=minimal", body: { data: {}, expected_version: 2 } })).rejects.toThrow(/section/);
    await expect(h.request({ service: "studio", method: "POST", path: "/v2/designs/d1/single-line-diagram:generate", body: {} })).rejects.toThrow(/expected_version/);
    expect(api.calls).toHaveLength(0);
  });

  it("rejects path traversal, raw and percent-encoded", async () => {
    const api = new MockApi();
    const { host: h } = sandboxHost(api);
    for (const path of ["/v2/../platform/v1/x", "/v2/%2e%2e/x", "/v2/%2E%2E/x", "/v2/..%2fx", "/v2/.%2e/x"]) {
      await expect(h.request({ service: "studio", method: "GET", path })).rejects.toThrow(/traversal/);
      expect(hasPathTraversal(path)).toBe(true);
    }
    expect(hasPathTraversal("/v2/designs/d1/health")).toBe(false);
    expect(hasPathTraversal("/v2/designs/a..b")).toBe(false);
    expect(api.calls.filter((c) => c.path.startsWith("/voltra-studio"))).toHaveLength(0);
  });

  it("redacts secrets inside an error body before it reaches the sandbox", async () => {
    const api = new MockApi();
    api.on("GET", "/voltra-studio/v2/leaky", () => Response.json({ error: { type: "invalid_request_error", code: "studio.leaky", message: `key ${LEAK_KEY}`, details: { key: LEAK_KEY, auth: LEAK_BEARER, nested: [LEAK_KEY] } } }, { status: 400 }));
    const { host: h } = sandboxHost(api);
    let caught: { name: string; status?: number; code?: string; body?: unknown; message: string } | undefined;
    try {
      await h.request({ service: "studio", method: "GET", path: "/v2/leaky" });
    } catch (err) {
      caught = err as typeof caught;
    }
    expect(caught).toBeDefined();
    expect(caught!.name).toBe("ApiError");
    expect(caught!.status).toBe(400);
    expect(caught!.code).toBe("studio.leaky");
    const serialised = JSON.stringify({ body: caught!.body, message: caught!.message });
    expect(serialised).not.toContain(LEAK_KEY);
    expect(serialised).not.toContain("abcdefghijklmnopqrstuvwxyz");
    expect(serialised).toContain("[REDACTED]");
    expect((caught!.body as { error: { details: { nested: string[] } } }).error.details.nested[0]).toBe("[REDACTED]");
  });

  it("enforces read-only on the host side of the bridge", async () => {
    const api = new MockApi();
    const { host: h } = sandboxHost(api, true);
    await expect(h.request({ service: "studio", method: "POST", path: "/v2/designs", body: {} })).rejects.toMatchObject({ name: "ReadOnlyViolation", status: 403 });
    expect(api.calls).toHaveLength(0);
  });
});

it("aborts host writes at timeout and reports the outcome as unknown", async () => {
  const signals: AbortSignal[] = [];
  const { server } = testServer(new MockApi(), {
    fetch: async (_url, init) => new Promise((_resolve, reject) => {
      signals.push(init.signal!);
      init.signal!.addEventListener("abort", () => reject(new Error("cancelled")));
    }),
  });
  const r = await call(server, "studio_execute", { timeout_ms: 1000, code: 'await Promise.all([studio.patch("/v1/a", {}), platform.post("/v1/b", {}), assets.delete("/v2/c")])' });
  expect(signals).toHaveLength(3);
  expect(signals.every(s => s.aborted)).toBe(true);
  expect(r.json).toMatchObject({ timed_out: true, mutated: "unknown", requests: Array(3).fill({ interrupted: true }) });
});

it("cancels unawaited requests and freezes the result even if a host ignores cancellation", async () => {
  let resolve!: (response: Response) => void;
  const late = new Promise<Response>(done => { resolve = done; });
  const { server } = testServer(new MockApi(), { fetch: () => late });
  const r = await call(server, "studio_execute", { code: 'studio.post("/v1/a", {}); return "done";' });
  expect(r.json).toMatchObject({ mutated: "unknown", timed_out: false, requests: [{ interrupted: true }] });
  resolve(Response.json({}));
});
