import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport, StreamableHTTPError } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { CallToolResultSchema, type Tool } from "@modelcontextprotocol/sdk/types.js";
import { ensureWebCrypto } from "./web-crypto.js";
import type { ToolringConfig } from "./config.js";

type Settings = NonNullable<ToolringConfig["mcp-servers"]>[string];

// Keep ordinary MCP names readable, with a reversible spelling for other servers' names.
const escaped = "__mcp_hex_";
export function operationName(name: string): string {
  if (/^[A-Za-z0-9_.-]+$/.test(name) && !name.startsWith(escaped)) return name;
  return escaped + Buffer.from(name).toString("hex");
}

function toolName(operation: string): string {
  const name = operation.startsWith(escaped) ? Buffer.from(operation.slice(escaped.length), "hex").toString() : operation;
  if (operationName(name) !== operation) throw new Error(`Invalid MCP tool reference "${operation}". Use the call from toolring_catalog.`);
  return name;
}

export class McpUpstream {
  private session?: { client: Client; ready: Promise<void>; transport: StdioClientTransport | StreamableHTTPClientTransport };

  constructor(private readonly settings: Settings, private readonly cwd: string, private readonly version: string) {}

  private connect() {
    if (this.session) return this.session;
    if ("url" in this.settings) ensureWebCrypto();
    const transport = "url" in this.settings
      ? new StreamableHTTPClientTransport(new URL(this.settings.url))
      : new StdioClientTransport({ ...this.settings, cwd: this.cwd });
    const client = new Client({ name: "toolring", version: this.version });
    const forget = () => { if (this.session?.client === client) this.session = undefined; };
    client.onclose = forget;
    const ready = client.connect(transport).catch(async error => {
      forget();
      await client.close();
      throw error;
    });
    return this.session = { transport, client, ready };
  }

  private async use<T>(fn: (client: Client) => Promise<T>) {
    const session = this.connect();
    await session.ready;
    try {
      return await fn(session.client);
    } catch (error) {
      // A stateful HTTP server may have expired this session. Never replay a tools/call.
      if (error instanceof StreamableHTTPError && error.code === 404 && session.transport instanceof StreamableHTTPClientTransport && session.transport.sessionId) {
        await session.client.close();
      }
      throw error;
    }
  }

  list(signal?: AbortSignal) {
    return this.use(async client => {
      const tools: Tool[] = [];
      const cursors = new Set<string>();
      let cursor: string | undefined;
      do {
        signal?.throwIfAborted();
        const page = await client.listTools({ cursor }, { signal });
        tools.push(...page.tools);
        cursor = page.nextCursor;
        if (cursor !== undefined && cursors.has(cursor)) throw new Error("MCP server repeated a tools/list cursor.");
        if (cursor !== undefined) cursors.add(cursor);
      } while (cursor !== undefined);
      return tools;
    });
  }

  call(operation: string, args: Record<string, unknown>, signal: AbortSignal) {
    const name = toolName(operation);
    return this.use(async client => {
      signal.throwIfAborted();
      return client.request({ method: "tools/call", params: { name, arguments: args } }, CallToolResultSchema, { signal });
    });
  }

  async close() {
    const session = this.session;
    if (!session) return;
    this.session = undefined;
    try {
      if (session.transport instanceof StreamableHTTPClientTransport && session.transport.sessionId) {
        const timeout = setTimeout(() => { void session.client.close(); }, 2000);
        try { await session.transport.terminateSession(); }
        finally { clearTimeout(timeout); }
      }
    } finally {
      await session.client.close();
    }
  }
}

export function prepareMcpServers(cfg: ToolringConfig, cwd: string, version: string) {
  return new Map(Object.entries(cfg["mcp-servers"] ?? {}).map(([alias, settings]) => [alias, new McpUpstream(settings, cwd, version)]));
}

export async function closeMcpServers(servers: ReadonlyMap<string, McpUpstream>) {
  await Promise.allSettled([...servers.values()].map(server => server.close()));
}
