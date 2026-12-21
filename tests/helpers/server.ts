import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { StudioMCPServer, type StudioMCPServerOptions } from "../../src/server.js";
import { BASE, MockApi, ORG } from "./mock-api.js";

export const TEST_API_KEY = "vk_test_secret_key_0123456789abcdef"; // gitleaks:allow

/** A server over the mock API; presence is off unless `presence` is given, or `realPresence` asks for the server's own reporter. */
export function testServer(api: MockApi, opts: Partial<StudioMCPServerOptions> & { env?: Record<string, string | undefined>; realPresence?: boolean } = {}): { server: StudioMCPServer; artifactDir: string } {
  const artifactDir = mkdtempSync(join(tmpdir(), "studio-mcp-"));
  const { realPresence, env, ...rest } = opts;
  const server = new StudioMCPServer({
    fetch: api.fetch,
    ...(realPresence ? {} : { presence: opts.presence ?? false }),
    ...rest,
    env: { VOLTRA_ENV: "dev", VOLTRA_API_URL: BASE, VOLTRA_STUDIO_URL: "https://studio.voltra.test", VOLTRA_API_KEY: TEST_API_KEY, VOLTRA_ORG_ID: ORG, VOLTRA_MCP_ARTIFACT_DIR: artifactDir, HOME: artifactDir, ...(env ?? {}) },
  });
  return { server, artifactDir };
}

export async function call(server: StudioMCPServer, name: string, args: unknown): Promise<{ json: Record<string, unknown>; text: string; isError: boolean }> {
  const res = await server.callTool(name, args);
  const text = res.content.find(c => c.type === "text")!.text;
  let json: Record<string, unknown> = {};
  try {
    json = JSON.parse(text) as Record<string, unknown>;
  } catch {
    json = { text };
  }
  return { json, text, isError: res.isError === true };
}
