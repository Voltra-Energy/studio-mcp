import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer, type ServerResponse } from "node:http";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { CallToolResultSchema, ListToolsResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { expect, it, onTestFinished, vi } from "vitest";
import type { PresenceReport } from "../src/middleware/presence.js";
import { DESIGN, envelope } from "./helpers/mock-api.js";

// Control stdin directly. The SDK client's close() can fall back to SIGTERM and mask a missing EOF handler.
async function startCli({ env = {}, holdWorking = false }: { env?: Record<string, string>; holdWorking?: boolean } = {}) {
  const requests: string[] = [];
  const reports: PresenceReport[] = [];
  let idleResponse: ServerResponse | undefined;
  const api = createServer((req, res) => {
    requests.push(`${req.method} ${req.url}`);
    if (req.method === "GET" && req.url === `/voltra-studio/v1/designs/${DESIGN}`) {
      const data = { entities: [{ id: "b1", kind: "building" }] };
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(envelope(DESIGN, "design", { data })));
    } else if (req.method === "POST" && req.url === `/voltra-studio/v2/designs/${DESIGN}/presence`) {
      let body = "";
      req.setEncoding("utf8").on("data", chunk => { body += chunk; });
      req.on("end", () => {
        const report = JSON.parse(body) as PresenceReport;
        reports.push(report);
        if (report.status === "idle") idleResponse = res;
        else if (!holdWorking) res.writeHead(204).end();
      });
    } else {
      res.writeHead(404).end();
    }
  });
  api.listen(0, "127.0.0.1");
  await once(api, "listening");
  const address = api.address();
  if (!address || typeof address === "string") throw new Error("Expected a TCP listener");
  const child = spawn(process.execPath, ["--import", "tsx", "src/transports/stdio.ts"], {
    env: { VOLTRA_API_URL: `http://127.0.0.1:${address.port}`, VOLTRA_SESSION_ID: "cli-test", ...env },
  });
  const exited = once(child, "close");
  onTestFinished(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    api.close();
    api.closeAllConnections();
    await exited;
  });
  let stderr = "";
  child.stderr.setEncoding("utf8").on("data", chunk => { stderr += chunk; });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  let id = 0;
  async function request(method: string, params: object = {}) {
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }) + "\n");
    const line = await lines.next();
    if (line.done) throw new Error(`CLI exited during ${method}: ${stderr}`);
    const response = JSON.parse(line.value);
    expect(response).toMatchObject({ id, result: expect.any(Object) });
    return response.result as unknown;
  }
  await request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } });
  child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
  const call = async (name: string, args: object) => CallToolResultSchema.parse(await request("tools/call", { name, arguments: args }));
  return { child, exited, request, call, requests, reports, stderr: () => stderr, idle: () => idleResponse };
}

it("runs the stdio CLI read-only for VOLTRA_MCP_READ_ONLY=true and refuses delete_entity before any API call", async () => {
  const cli = await startCli({ env: { VOLTRA_MCP_READ_ONLY: "true" } });
  const { tools } = ListToolsResultSchema.parse(await cli.request("tools/list"));
  const result = await cli.call("studio_mutate", { design_id: DESIGN, tab: "map", operations: [{ op: "delete_entity", id: "b1" }] });
  cli.child.stdin.end();
  expect(await cli.exited).toEqual([0, null]);
  expect(result.isError).toBe(true);
  expect(result.content[0]).toMatchObject({ type: "text", text: expect.stringMatching(/"error":\s*"read_only"/) });
  expect(cli.requests).toEqual([]);
  expect(cli.stderr()).toContain("(read-only)");
  expect(tools.find(t => t.name === "studio_analyze")?.annotations?.readOnlyHint).toBe(true);
});

it("waits for the final idle response on clean stdin EOF before exiting", async () => {
  const cli = await startCli();
  expect((await cli.call("studio_inspect", { view: "map", design_id: DESIGN })).isError).toBeFalsy();
  cli.child.stdin.end();
  await vi.waitFor(() => expect(cli.idle()).toBeDefined());
  expect(await Promise.race([cli.exited, delay(100, "running")])).toBe("running");
  cli.idle()!.writeHead(204).end();
  expect(await cli.exited).toEqual([0, null]);
  expect(cli.stderr()).not.toContain("shutdown timed out");
  expect(cli.reports).toMatchObject([
    { session_id: "cli-test", status: "working" },
    { session_id: "cli-test", status: "idle" },
  ]);
});

it("attempts idle once and exits on deadline despite stalled heartbeats and overlapping signals", async () => {
  const cli = await startCli({ holdWorking: true });
  expect((await cli.call("studio_inspect", { view: "map", design_id: DESIGN })).isError).toBeFalsy();
  await vi.waitFor(() => expect(cli.reports).toHaveLength(1));
  cli.child.stdin.end();
  cli.child.kill("SIGINT");
  cli.child.kill("SIGTERM");
  expect(await cli.exited).toEqual([0, null]);
  expect(cli.reports.map(report => report.status)).toEqual(["working", "idle"]);
  expect(cli.stderr()).toContain("shutdown timed out");
}, 5_000);
