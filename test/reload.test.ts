import assert from "node:assert/strict";
import { mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { setTimeout } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { ToolListChangedNotificationSchema } from "@modelcontextprotocol/sdk/types.js";

const cli = fileURLToPath(new URL("../src/index.js", import.meta.url));

test("the built-in reload tool updates the same MCP session on demand", { timeout: 15_000 }, async t => {
  const cwd = mkdtempSync(path.join(tmpdir(), "toolring-reload-"));
  const client = new Client({ name: "reload-test", version: "1" });
  const finishPath = path.join(cwd, "finish");
  t.after(async () => {
    writeFileSync(finishPath, "");
    await client.close();
    rmSync(cwd, { recursive: true, force: true });
  });
  const configPath = path.join(cwd, "tools.yaml");
  writeFileSync(path.join(cwd, "work.mjs"), `
    import { existsSync } from "node:fs";
    import { setTimeout } from "node:timers/promises";
    export function version() { return "staged version"; }
    export default async function (_args, { reportProgress }) {
      await reportProgress({ progress: 1 });
      while (!existsSync(new URL("./finish", import.meta.url))) await setTimeout(20);
      return "original handler finished";
    }
  `);
  writeFileSync(configPath, `
tools:
  - name: work
    description: Wait for the finish signal
    handler: ./work.mjs
`);

  let notifications = 0;
  client.setNotificationHandler(ToolListChangedNotificationSchema, () => { notifications++; });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [cli, "serve", configPath],
    cwd,
  });
  await client.connect(transport);
  const reload = () => client.callTool({ name: "toolring_reload" });
  const toolNames = async () => (await client.listTools()).tools.map(tool => tool.name).sort();
  assert.equal(client.getServerCapabilities()?.tools?.listChanged, true);
  assert.deepEqual(await toolNames(), ["toolring_catalog", "toolring_reload", "work"]);

  const direct = { name: "toolring_call", arguments: { call: "text.normalizeWhitespace", args: { text: " x " } } };
  assert.ok((await client.callTool(direct)).isError);

  let started = false;
  const inFlight = client.callTool({ name: "work" }, undefined, { onprogress: () => { started = true; } });
  void inFlight.catch(() => {});
  while (!started) await setTimeout(20, undefined, { signal: t.signal });

  writeFileSync(configPath, "tools: [");
  const invalid = await reload();
  assert.equal(invalid.isError, true);
  assert.match(JSON.stringify(invalid.content), /Failed to parse config/);
  assert.equal(notifications, 0);
  assert.deepEqual(await toolNames(), ["toolring_catalog", "toolring_reload", "work"]);

  const replacementPath = path.join(cwd, "replacement.yaml");
  writeFileSync(replacementPath, `
allow-unpublished-tools: true
prefix: demo
modules: { staged: ./work.mjs }
env: { RELOAD_TEST: updated }
tools:
  - name: work
    description: Print the supplied value
    command: ${JSON.stringify(process.execPath)}
    args: ["-e", "console.log(process.env.RELOAD_TEST + ':' + process.argv[1])"]
    params:
      - { name: message, positional: true, required: true }
`);
  renameSync(replacementPath, configPath);
  assert.deepEqual(await toolNames(), ["toolring_catalog", "toolring_reload", "work"]);
  assert.ok(!(await reload()).isError);
  const { tools } = await client.listTools();
  assert.equal(notifications, 1);
  assert.deepEqual(tools.map(tool => tool.name).sort(), ["demo_work", "toolring_call", "toolring_catalog", "toolring_reload"]);
  const work = tools.find(tool => tool.name === "demo_work");
  assert.equal(work?.description, "Print the supplied value");
  const catalog = await client.callTool({ name: "toolring_catalog" });
  assert.deepEqual(catalog.content, [{ type: "text", text: JSON.stringify({ modules: ["json", "staged", "text"] }) }]);
  const staged = await client.callTool({ name: "toolring_call", arguments: { call: "staged.version" } });
  assert.deepEqual(staged.content, [{ type: "text", text: "staged version" }]);
  assert.deepEqual(work.inputSchema.required, ["message"]);
  assert.equal((await client.callTool({ name: "work" })).isError, true);
  const result = await client.callTool({ name: "demo_work", arguments: { message: "hello" } });
  assert.deepEqual(result.content, [{ type: "text", text: "updated:hello\n" }]);

  writeFileSync(finishPath, "");
  assert.deepEqual((await inFlight).content, [{ type: "text", text: "original handler finished" }]);

  assert.deepEqual((await reload()).content, [{ type: "text", text: "Configuration is already up to date." }]);
  assert.equal(notifications, 1);

  writeFileSync(configPath, `
tools:
  - name: toolring_call
    description: Conflicts with the built-in tool
    command: echo
`);
  const reserved = await reload();
  assert.equal(reserved.isError, true);
  assert.match(JSON.stringify(reserved.content), /reserved/);
  assert.deepEqual(await toolNames(), ["demo_work", "toolring_call", "toolring_catalog", "toolring_reload"]);
  assert.equal(notifications, 1);

  writeFileSync(configPath, "allow-unpublished-tools: false\ntools: []");
  assert.ok(!(await reload()).isError);
  assert.deepEqual(await toolNames(), ["toolring_catalog", "toolring_help", "toolring_reload"]);
  assert.ok((await client.callTool(direct)).isError);
  assert.equal(notifications, 2);
});
