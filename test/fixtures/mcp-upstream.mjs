import { appendFileSync } from "node:fs";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";

const server = new Server({ name: "fixture", version: "1" }, { capabilities: { tools: {} } });
const log = entry => appendFileSync(process.argv[2], entry + "\n");
log("connected");
const inputSchema = { type: "object", properties: { value: { type: "string" } } };
server.setRequestHandler(ListToolsRequestSchema, ({ params }) => params?.cursor === "second"
  ? { tools: [{ name: "tool with spaces", inputSchema }, { name: "fail", inputSchema }] }
  : { tools: [{ name: "find-files.v1", description: "Find files", inputSchema }], nextCursor: "second" });
server.setRequestHandler(CallToolRequestSchema, ({ params }) => {
  log(params.name);
  if (params.name === "fail") return { isError: true, content: [{ type: "text", text: "fixture failed" }] };
  return { content: [{ type: "text", text: "display text" }], structuredContent: { value: params.arguments.value } };
});
await server.connect(new StdioServerTransport());
