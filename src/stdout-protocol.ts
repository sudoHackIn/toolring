import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult, RequestId } from "@modelcontextprotocol/sdk/types.js";
import { stdoutExtension, stdoutNotification } from "./module-contract.js";

export function stdoutToken(meta?: Record<string, unknown>) {
  const opt = meta?.[stdoutExtension];
  if (typeof opt === "object" && opt !== null && "version" in opt && opt.version === 1
    && "token" in opt && typeof opt.token === "string" && opt.token.length) return opt.token;
}

export async function sendStdout(server: McpServer["server"], requestId: RequestId, token: string,
  source: AsyncIterable<Buffer>, signal: AbortSignal): Promise<CallToolResult> {
  let seq = 0;
  for await (const chunk of source) {
    // At most 64 KiB of base64 per notification.
    for (let offset = 0; offset < chunk.length; offset += 48 * 1024) {
      signal.throwIfAborted();
      const data = chunk.subarray(offset, offset + 48 * 1024).toString("base64");
      await server.notification({ method: stdoutNotification, params: { token, seq, data } }, { relatedRequestId: requestId });
      seq++;
    }
  }
  return { content: [], _meta: { [stdoutExtension]: { version: 1, token, chunks: seq } } };
}
