#!/usr/bin/env node
/**
 * Phase 1 transport: stdio, for Claude Code / Claude Desktop / Cursor.
 *
 *   voltra-studio-mcp [--read-only] [--env ga|dev|local] [--packs core,...]
 *                     [--artifact-dir <dir>] [--org <id>] [--project <id>]
 *
 * Credentials come only from the environment (VOLTRA_API_KEY or
 * VOLTRA_BEARER_TOKEN); there is no flag for them so they never show in
 * process listings.
 */
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { parseBoolFlag } from "../config.js";
import { StudioMCPServer } from "../server.js";

export interface CliOptions {
  readOnly: boolean;
  packs: string[] | undefined;
  env: Record<string, string | undefined>;
  help: boolean;
}

export function parseArgs(argv: string[], baseEnv: Record<string, string | undefined> = process.env): CliOptions {
  const env: Record<string, string | undefined> = { ...baseEnv };
  let readOnly = parseBoolFlag(env.VOLTRA_MCP_READ_ONLY);
  let packs: string[] | undefined;
  let help = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    const next = (): string => {
      const v = argv[++i];
      if (v === undefined) throw new Error(`${a} needs a value`);
      return v;
    };
    switch (a) {
      case "--read-only":
        readOnly = true;
        break;
      case "--env":
        env.VOLTRA_ENV = next();
        break;
      case "--packs":
        packs = next().split(",").map((p) => p.trim()).filter(Boolean);
        break;
      case "--artifact-dir":
        env.VOLTRA_MCP_ARTIFACT_DIR = next();
        break;
      case "--org":
        env.VOLTRA_ORG_ID = next();
        break;
      case "--project":
        env.VOLTRA_PROJECT_ID = next();
        break;
      case "--studio-url":
        env.VOLTRA_STUDIO_URL = next();
        break;
      case "--api-url":
        env.VOLTRA_API_URL = next();
        break;
      case "-h":
      case "--help":
        help = true;
        break;
      default:
        if (a.startsWith("--")) throw new Error(`unknown flag ${a}`);
    }
  }
  return { readOnly, packs, env, help };
}

export const USAGE = `voltra-studio-mcp — MCP server for Voltra Studio (stdio)

Flags:
  --read-only           refuse writes and restrict Code Mode to GET/HEAD
  --env ga|dev|local    which Voltra environment (default ga)
  --packs core,...      tool packs to enable (default core)
  --artifact-dir <dir>  where large outputs and exports are written
  --org <id>            default organization UUID or workspace name
  --project <id>        default project id
  --studio-url <url>    override the Studio web URL used in deep links
  --api-url <url>       override the API gateway URL

Environment:
  VOLTRA_API_KEY=vk_...        or VOLTRA_BEARER_TOKEN=<jwt>
  VOLTRA_MCP_READ_ONLY         1, true or yes (case-insensitive)
  VOLTRA_ENV, VOLTRA_ORG_ID, VOLTRA_PROJECT_ID, VOLTRA_STUDIO_URL, VOLTRA_MCP_ARTIFACT_DIR
`;

async function shutdown(server: StudioMCPServer): Promise<void> {
  process.stdin.pause();
  const deadline = setTimeout(() => {
    process.stderr.write("voltra-studio-mcp: shutdown timed out\n");
    process.exit(0);
  }, 2_000).unref();
  try {
    await server.close();
  } catch {
    process.stderr.write("voltra-studio-mcp: failed to close cleanly\n");
  } finally {
    clearTimeout(deadline);
  }
  process.exit(0);
}

export async function main(argv = process.argv.slice(2)): Promise<void> {
  const cli = parseArgs(argv);
  if (cli.help) {
    process.stdout.write(USAGE);
    return;
  }
  const server = new StudioMCPServer({ readOnly: cli.readOnly, ...(cli.packs ? { packs: cli.packs } : {}), env: cli.env, log: (line) => process.stderr.write(`${line}\n`) });
  const transport = new StdioServerTransport();
  let closing: Promise<void> | undefined;
  const close = (): Promise<void> => closing ??= shutdown(server);
  // connect() wraps the existing onclose. The SDK doesn't close the transport on EOF.
  transport.onclose = close;
  process.stdin.once("end", close);
  process.stdin.once("close", close);
  process.on("SIGINT", close);
  process.on("SIGTERM", close);
  await server.mcp.connect(transport);
  process.stderr.write(`voltra-studio-mcp ${server.config.env} ${server.config.readOnly ? "(read-only) " : ""}tools: ${server.registry.list().map((t) => t.name).join(", ")}\n`);
}

const invokedDirectly = process.argv[1] !== undefined && /transports\/stdio\.(js|ts)$/.test(process.argv[1]);
if (invokedDirectly) {
  main().catch((err: unknown) => {
    process.stderr.write(`voltra-studio-mcp: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  });
}
