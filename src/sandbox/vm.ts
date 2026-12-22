/**
 * Local Code Mode runs an async function inside node:vm in a time-limited
 * worker thread with an empty environment. The prelude exposes JSON bridges
 * to host-side clients, where authentication and read-only policy are applied.
 * These measures limit accidental access. Node vm and worker threads share
 * a process and provide no security boundary for untrusted code. Hosted
 * execution requires separately enforced isolation.
 */
import { MessageChannel, Worker } from "node:worker_threads";

export interface BridgeRequest {
  service: "studio" | "platform" | "assets";
  method: string;
  path: string;
  body?: unknown;
  query?: Record<string, string | number | boolean | undefined>;
  headers?: Record<string, string>;
}

export interface BridgeResponse {
  status: number;
  headers: Record<string, string>;
  body: unknown;
}

export interface SandboxHost {
  /** Performs an authenticated request. Throws (any Error) on failure. */
  request(req: BridgeRequest, signal?: AbortSignal): Promise<BridgeResponse>;
  /** Builds a Studio deep link from a plain params object. */
  deepLink(params: Record<string, unknown>): string;
}

export interface SandboxRunOptions {
  timeoutMs?: number;
  /** Maximum number of bridge requests one run may make. */
  maxRequests?: number;
  /** Maximum serialised size of the run's return value. */
  maxResultBytes?: number;
}

export interface SandboxRunResult {
  ok: boolean;
  result?: unknown;
  error?: { name: string; message: string };
  logs: string[];
  requests: { method: string; path: string; status: number | undefined; ms: number; interrupted?: boolean }[];
  duration_ms: number;
  timed_out: boolean;
}

export const DEFAULT_SANDBOX_TIMEOUT_MS = 15_000;
export const DEFAULT_SANDBOX_MAX_REQUESTS = 50;
export const DEFAULT_SANDBOX_MAX_RESULT_BYTES = 512 * 1024;

const MAX_LOG_LINES = 200;
const MAX_LOG_LINE_CHARS = 2_000;
const DEEP_LINK_WAIT_MS = 2_000;
const WORKER_HEAP_MB = 256;

const USER_PARAMS = "studio, platform, assets, deepLink, console";

const PRELUDE = `
"use strict";
const __hostLog = [];
function __fmt(v) {
  if (typeof v === "string") return v;
  try { return JSON.stringify(v); } catch { return String(v); }
}
const console = Object.freeze({
  log: (...a) => { __hostLog.push(a.map(__fmt).join(" ")); },
  info: (...a) => { __hostLog.push(a.map(__fmt).join(" ")); },
  warn: (...a) => { __hostLog.push("[warn] " + a.map(__fmt).join(" ")); },
  error: (...a) => { __hostLog.push("[error] " + a.map(__fmt).join(" ")); },
  debug: () => {},
});
function __call(service, method, path, body, opts) {
  const req = { service, method: String(method).toUpperCase(), path: String(path), body, query: opts && opts.query, headers: opts && opts.headers };
  const reqJson = JSON.stringify(req);
  return new Promise((resolve, reject) => {
    __bridge(reqJson, (errJson, resJson) => {
      try {
        if (typeof errJson === "string") {
          const e = JSON.parse(errJson);
          const err = new Error(String(e.message));
          err.name = typeof e.name === "string" ? e.name : "RequestError";
          if (e.status !== undefined) err.status = e.status;
          if (e.code !== undefined) err.code = e.code;
          if (e.body !== undefined) err.body = e.body;
          reject(err);
          return;
        }
        resolve(JSON.parse(String(resJson)));
      } catch (e) {
        reject(e);
      }
    });
  });
}
function __client(service) {
  const request = async (method, path, body, opts) => {
    const res = await __call(service, method, path, body, opts);
    if (opts && opts.raw) return res;
    return res.body && typeof res.body === "object" && "data" in res.body ? res.body.data : res.body;
  };
  return Object.freeze({
    request,
    get: (path, opts) => request("GET", path, undefined, opts),
    post: (path, body, opts) => request("POST", path, body, opts),
    patch: (path, body, opts) => request("PATCH", path, body, opts),
    put: (path, body, opts) => request("PUT", path, body, opts),
    delete: (path, opts) => request("DELETE", path, undefined, opts),
  });
}
const studio = __client("studio");
const platform = __client("platform");
const assets = __client("assets");
const deepLink = (params) => {
  const url = __deepLink(JSON.stringify(params || {}));
  return typeof url === "string" ? url : "error: deep link unavailable";
};
function __settle(r) {
  r.logs = __hostLog.slice();
  let json;
  try { json = JSON.stringify(r); } catch { json = JSON.stringify({ ok: false, name: "Error", message: "result could not be serialised", logs: [] }); }
  __done(json);
}
return function run(userFn) {
  Promise.resolve()
    .then(() => userFn(${USER_PARAMS}))
    .then(
      (v) => {
        try { return { ok: true, json: JSON.stringify(v === undefined ? null : v) }; }
        catch (e) { return { ok: false, name: "TypeError", message: "return value is not JSON-serialisable: " + (e && e.message ? e.message : String(e)) }; }
      },
      (e) => ({ ok: false, name: e && e.name ? String(e.name) : "Error", message: e && e.message ? String(e.message) : String(e), status: e && e.status, code: e && e.code }),
    )
    .then(__settle, (e) => __settle({ ok: false, name: "Error", message: String(e) }));
};
`;

const WORKER_SOURCE = `
"use strict";
const { parentPort, workerData, receiveMessageOnPort } = require("node:worker_threads");
const vm = require("node:vm");
const PRELUDE = ${JSON.stringify(PRELUDE)};
const USER_PARAMS = ${JSON.stringify(USER_PARAMS)};
const DEEP_LINK_WAIT_MS = ${DEEP_LINK_WAIT_MS};
const flag = new Int32Array(workerData.sab);
const linkPort = workerData.port;
const pending = new Map();
let seq = 0;
let finished = false;

function nullProtoFn(fn) {
  Object.setPrototypeOf(fn, null);
  Object.defineProperty(fn, "constructor", { value: undefined, writable: false, configurable: false, enumerable: false });
  return Object.freeze(fn);
}

function done(result) {
  if (finished) return;
  finished = true;
  let json;
  try { json = typeof result === "string" ? result : JSON.stringify(result); } catch { json = JSON.stringify({ ok: false, name: "Error", message: "result could not be serialised", logs: [] }); }
  parentPort.postMessage({ t: "done", json });
}

const bridge = nullProtoFn(function __bridge(reqJson, cb) {
  try {
    if (typeof reqJson !== "string" || typeof cb !== "function") return;
    const id = ++seq;
    pending.set(id, cb);
    parentPort.postMessage({ t: "bridge", id, req: reqJson });
  } catch {}
});

const deepLink = nullProtoFn(function __deepLink(paramsJson) {
  try {
    if (typeof paramsJson !== "string") return "error: deep link params must be a JSON string";
    const before = Atomics.load(flag, 0);
    linkPort.postMessage({ params: paramsJson });
    Atomics.wait(flag, 0, before, DEEP_LINK_WAIT_MS);
    const msg = receiveMessageOnPort(linkPort);
    const url = msg && msg.message ? msg.message.url : undefined;
    return typeof url === "string" ? url : "error: deep link timed out";
  } catch (e) {
    return "error: " + (e && e.message ? String(e.message) : String(e));
  }
});

const doneBridge = nullProtoFn(function __done(json) {
  if (typeof json === "string") done(json);
});

parentPort.on("message", (msg) => {
  if (!msg || msg.t !== "bridge_result") return;
  const cb = pending.get(msg.id);
  if (!cb) return;
  pending.delete(msg.id);
  const err = typeof msg.err === "string" ? msg.err : null;
  const res = typeof msg.res === "string" ? msg.res : null;
  try { cb(err, res); } catch {}
});

try {
  const context = vm.createContext(Object.create(null), { codeGeneration: { strings: false, wasm: false }, name: "voltra-studio-mcp-sandbox" });
  const makeRun = vm.compileFunction(PRELUDE, ["__bridge", "__deepLink", "__done"], { parsingContext: context });
  const run = makeRun(bridge, deepLink, doneBridge);
  const fnSource = "async (" + USER_PARAMS + ") => {\\n" + String(workerData.code) + "\\n}";
  const script = new vm.Script("(" + fnSource + ")", { filename: "studio_execute.js" });
  const fn = script.runInContext(context);
  if (typeof fn !== "function" || Function.prototype.toString.call(fn) !== fnSource) {
    done({ ok: false, name: "SyntaxError", message: "code must be the body of one async function; it may not close the function it runs in", logs: [] });
  } else {
    run(fn);
  }
} catch (e) {
  done({ ok: false, name: e && e.name ? String(e.name) : "Error", message: e && e.message ? String(e.message) : String(e), logs: [] });
}
`;

interface WorkerDone {
  ok?: unknown;
  json?: unknown;
  name?: unknown;
  message?: unknown;
  logs?: unknown;
}

function clampLogs(logs: unknown): string[] {
  if (!Array.isArray(logs)) return [];
  return logs.slice(0, MAX_LOG_LINES).map((l) => String(l).slice(0, MAX_LOG_LINE_CHARS));
}

export async function runInSandbox(code: string, host: SandboxHost, opts: SandboxRunOptions = {}): Promise<SandboxRunResult> {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_SANDBOX_TIMEOUT_MS;
  const maxRequests = opts.maxRequests ?? DEFAULT_SANDBOX_MAX_REQUESTS;
  const maxResultBytes = opts.maxResultBytes ?? DEFAULT_SANDBOX_MAX_RESULT_BYTES;
  const started = Date.now();
  const requests: SandboxRunResult["requests"] = [];
  const controller = new AbortController();
  const pending = new Map<number, { method: string; path: string; started: number }>();
  let requestCount = 0;
  let finished = false;

  const { port1, port2 } = new MessageChannel();
  const sab = new SharedArrayBuffer(4);
  const flag = new Int32Array(sab);
  let worker: Worker;
  try {
    worker = new Worker(WORKER_SOURCE, {
      eval: true,
      env: {},
      execArgv: [],
      stdout: false,
      stderr: false,
      workerData: { code: String(code), port: port2, sab },
      transferList: [port2],
      resourceLimits: { maxOldGenerationSizeMb: WORKER_HEAP_MB },
    });
  } catch (err) {
    port1.close();
    return { ok: false, error: { name: "Error", message: `sandbox worker could not start: ${err instanceof Error ? err.message : String(err)}` }, logs: [], requests, duration_ms: Date.now() - started, timed_out: false };
  }

  return new Promise<SandboxRunResult>((resolve) => {
    const finish = (partial: { ok: boolean; result?: unknown; error?: { name: string; message: string }; timed_out: boolean }, logs: string[] = []): void => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      // An abort is a cancellation request, not confirmation of a rollback.
      // Snapshot pending calls before resolving, even on an early user return.
      for (const { method, path, started } of pending.values()) {
        requests.push({ method, path, status: undefined, ms: Date.now() - started, interrupted: true });
      }
      pending.clear();
      controller.abort();
      port1.close();
      void worker.terminate().catch(() => undefined);
      const out: SandboxRunResult = { ok: partial.ok, logs, requests, duration_ms: Date.now() - started, timed_out: partial.timed_out };
      if (partial.ok) out.result = partial.result;
      else out.error = partial.error ?? { name: "Error", message: "unknown error" };
      resolve(out);
    };
    const fail = (name: string, message: string, logs: string[] = []): void => finish({ ok: false, error: { name, message }, timed_out: false }, logs);
    const timer = setTimeout(() => finish({ ok: false, error: { name: "TimeoutError", message: `sandbox run exceeded ${timeoutMs} ms` }, timed_out: true }), timeoutMs);

    const post = (msg: unknown): void => {
      if (finished) return;
      try {
        worker.postMessage(msg);
      } catch {
        return;
      }
    };

    const onBridge = (id: unknown, reqJson: unknown): void => {
      if (finished || typeof id !== "number" || typeof reqJson !== "string") return;
      const reply = (err: string | null, res: string | null): void => post({ t: "bridge_result", id, err, res });
      let req: BridgeRequest;
      try {
        const parsed = JSON.parse(reqJson) as unknown;
        if (!parsed || typeof parsed !== "object") throw new Error("not an object");
        req = parsed as BridgeRequest;
      } catch {
        reply(JSON.stringify({ name: "RequestError", message: "malformed bridge request" }), null);
        return;
      }
      if (++requestCount > maxRequests) {
        reply(JSON.stringify({ name: "LimitError", message: `sandbox request limit of ${maxRequests} reached` }), null);
        return;
      }
      const method = String(req.method ?? "GET");
      const path = String(req.path ?? "");
      const t0 = Date.now();
      pending.set(id, { method, path, started: t0 });
      void host
        .request(req, controller.signal)
        .then((res) => {
          if (!pending.delete(id)) return;
          requests.push({ method, path, status: res.status, ms: Date.now() - t0 });
          let json: string;
          try {
            json = JSON.stringify(res);
          } catch (err) {
            reply(JSON.stringify({ name: "RequestError", message: `response is not serialisable: ${err instanceof Error ? err.message : String(err)}` }), null);
            return;
          }
          reply(null, json);
        })
        .catch((err: unknown) => {
          if (!pending.delete(id)) return;
          const e = err as { name?: string; message?: string; status?: number; code?: string; body?: unknown };
          requests.push({ method, path, status: e.status, ms: Date.now() - t0 });
          let errJson: string;
          try {
            errJson = JSON.stringify({ name: e.name ?? "RequestError", message: e.message ?? String(err), status: e.status, code: e.code, body: e.body });
          } catch {
            errJson = JSON.stringify({ name: e.name ?? "RequestError", message: e.message ?? String(err), status: e.status, code: e.code });
          }
          reply(errJson, null);
        });
    };

    const onDone = (json: unknown): void => {
      if (finished || typeof json !== "string") return;
      let r: WorkerDone;
      try {
        const parsed = JSON.parse(json) as unknown;
        if (!parsed || typeof parsed !== "object") throw new Error("not an object");
        r = parsed as WorkerDone;
      } catch {
        fail("Error", "sandbox returned an unreadable result");
        return;
      }
      const logs = clampLogs(r.logs);
      if (r.ok !== true) {
        fail(typeof r.name === "string" && r.name ? r.name : "Error", typeof r.message === "string" && r.message ? r.message : "unknown error", logs);
        return;
      }
      const resultJson = typeof r.json === "string" ? r.json : "null";
      const bytes = Buffer.byteLength(resultJson);
      if (bytes > maxResultBytes) {
        fail("LimitError", `result is ${bytes} bytes; the limit is ${maxResultBytes}. Return a summary instead.`, logs);
        return;
      }
      let result: unknown;
      try {
        result = JSON.parse(resultJson);
      } catch {
        fail("Error", "sandbox returned an unreadable result", logs);
        return;
      }
      finish({ ok: true, result, timed_out: false }, logs);
    };

    worker.on("message", (msg: unknown) => {
      const m = msg as { t?: unknown; id?: unknown; req?: unknown; json?: unknown } | null;
      if (!m || typeof m !== "object") return;
      if (m.t === "bridge") onBridge(m.id, m.req);
      else if (m.t === "done") onDone(m.json);
    });

    port1.on("message", (msg: unknown) => {
      const params = (msg as { params?: unknown } | null)?.params;
      let url: string;
      try {
        if (typeof params !== "string") throw new Error("deep link params must be a JSON string");
        const parsed = JSON.parse(params) as unknown;
        url = String(host.deepLink(parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {}));
      } catch (err) {
        url = `error: ${err instanceof Error ? err.message : String(err)}`;
      }
      try {
        port1.postMessage({ url });
      } catch {
        return;
      }
      Atomics.add(flag, 0, 1);
      Atomics.notify(flag, 0);
    });

    worker.on("error", (err: unknown) => fail("Error", `sandbox worker failed: ${err instanceof Error ? err.message : String(err)}`));
    worker.on("exit", (exitCode: number) => fail("Error", `sandbox worker exited with code ${exitCode} before returning`));
  });
}
