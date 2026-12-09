import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createServer as httpServer } from "node:http";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { CallToolResultSchema, type CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { callConfiguredTool } from "../src/call.js";
import { parseConfig } from "../src/config.js";
import { createServer } from "../src/server.js";

function text(result: CallToolResult) {
  const [block] = result.content;
  assert.equal(block.type, "text");
  return block.text;
}

async function localClient(t: TestContext, profile: object) {
  const server = await createServer(parseConfig(JSON.stringify(profile)));
  const client = new Client({ name: "local", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  await client.connect(b);
  t.after(() => client.close());
  return client;
}

test("remote tools use the unpublished catalog, caller, policies and pipeline", async t => {
  const dir = await mkdtemp(join(tmpdir(), "mcp-upstream-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const log = join(dir, "calls");
  const profile = {
    "mcp-servers": { pod: { command: process.execPath, args: [resolve("test/fixtures/mcp-upstream.mjs"), log] } },
    modules: { services: resolve("examples/tools/status.mjs") },
    "allow-unpublished-tools": true, "enabled-modules": ["pod", "services"],
    "bash-policy": { "external-commands": [] },
    "tool-policy": { default: "allow", rules: [{ call: "pod.find-files.v1", action: "deny", when: { value: "forbidden" } }] },
    tools: [],
  };
  const client = await localClient(t, profile);
  const call = (name: string, args = {}) => client.request({ method: "tools/call", params: { name, arguments: args } }, CallToolResultSchema);
  const remote = (op: string, value: string) => call("toolring_call", { call: op, args: { value } });
  assert.ok(!(await client.listTools()).tools.some(tool => tool.name.startsWith("pod.")));
  assert.deepEqual(JSON.parse(text(await call("toolring_catalog"))).modules, ["pod", "services"]);
  assert.equal((await remote("pod.find-files.v1", "forbidden")).isError, true);
  assert.equal((await call("run_bash", { script: "pod.find-files.v1 --value forbidden" })).isError, true);
  assert.equal((await call("run_bash", { script: "pod.find-files.v1 --value ok", dryRun: true })).isError, undefined);
  await assert.rejects(readFile(log), { code: "ENOENT" });

  const [catalog, direct] = await Promise.all([
    call("toolring_catalog", { module: "pod" }), remote("pod.find-files.v1", "direct"),
  ]);
  assert.deepEqual(direct.structuredContent, { value: "direct" });
  assert.deepEqual(direct.content, [{ type: "text", text: "display text" }]);
  const ops = JSON.parse(text(catalog)).operations;
  assert.equal(ops.length, 3);
  assert.equal(ops[0].inputSchema.properties.value.type, "string");
  assert.deepEqual((await remote(ops[1].call, "spaced")).structuredContent, { value: "spaced" });
  const result = await call("run_bash", { script: "pod.find-files.v1 --value api --field value | services.status --service @stdin" });
  assert.equal(text(result), "api: ready");
  const failed = await call("run_bash", { script: "pod.fail | pod.find-files.v1" });
  assert.ok(failed.isError);
  assert.match(text(failed), /fixture failed/);
  assert.deepEqual((await readFile(log, "utf8")).trim().split("\n"), ["connected", "find-files.v1", "tool with spaces", "find-files.v1", "fail"]);

  const disabled = await localClient(t, {
    ...profile, "allow-unpublished-tools": false,
    tools: [{ name: "find", description: "Published search", call: "pod.find-files.v1", params: [{ name: "value" }] }],
  });
  assert.ok(!(await disabled.listTools()).tools.some(tool => tool.name === "toolring_call"));
  const denied = await disabled.request({ method: "tools/call", params: { name: "run_bash", arguments: { script: "pod.find-files.v1" } } }, CallToolResultSchema);
  assert.match(text(denied), /allow-unpublished-tools/);
  assert.deepEqual((await disabled.callTool({ name: "find", arguments: { value: "published" } })).structuredContent, { value: "published" });
  assert.equal((await disabled.callTool({ name: "find", arguments: { value: "forbidden" } })).isError, true);

  const excluded = await localClient(t, { ...profile, "enabled-modules": ["services"] });
  assert.equal((await excluded.callTool({ name: "toolring_catalog", arguments: { module: "pod" } })).isError, true);
  assert.equal((await excluded.callTool({ name: "toolring_call", arguments: { call: "pod.find-files.v1" } })).isError, true);
});

test("CLI calls a Streamable HTTP upstream and closes the session", async t => {
  const upstream = new McpServer({ name: "sources", version: "1" });
  upstream.registerTool("echo", { inputSchema: { text: z.string() } }, ({ text }) => ({ content: [{ type: "text", text }] }));
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: () => "test-session" });
  await upstream.connect(transport);
  const methods: string[] = [];
  const http = httpServer((req, res) => {
    methods.push(req.method!);
    void transport.handleRequest(req, res);
  });
  await new Promise<void>((resolve, reject) => {
    http.once("error", reject);
    http.listen(0, "127.0.0.1", resolve);
  });
  t.after(async () => { await upstream.close(); http.closeAllConnections(); await new Promise<void>(resolve => http.close(() => resolve())); });
  const address = http.address();
  assert.ok(address && typeof address === "object");
  const config = parseConfig(JSON.stringify({
    "allow-unpublished-tools": true, "mcp-servers": { pod: { url: `http://127.0.0.1:${address.port}/mcp` } }, tools: [],
  }));
  const result = await callConfiguredTool(config, "pod.echo", ["text=hello"]);
  assert.deepEqual(result.content, [{ type: "text", text: "hello" }]);
  assert.ok(methods.includes("DELETE"));
});

test("upstream aliases are unique and require an unambiguous transport", () => {
  const parse = (alias: string, settings: object) => parseConfig(JSON.stringify({ tools: [], modules: { text: "./local.mjs" }, "mcp-servers": { [alias]: settings } }));
  assert.throws(() => parse("text", { command: "test" }), /conflicts/);
  assert.throws(() => parse("pod", { command: "test", url: "https://example.org/mcp" }), /Invalid config/);
  assert.throws(() => parse("pod", { url: "file:///tmp/example" }), /Invalid config/);
});
