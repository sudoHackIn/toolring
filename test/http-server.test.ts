import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { get } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const cli = fileURLToPath(new URL("../src/index.js", import.meta.url));

test("serve over HTTP isolates client sessions, shares reloads and supports a local Toolring pipeline", { timeout: 20_000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), "toolring-http-"));
  const profile = join(dir, "remote.yaml");
  await writeFile(join(dir, "progress.mjs"), `
    export default async function ({ label }, { reportProgress }) {
      await reportProgress({ progress: 1, message: label });
      return label;
    }
  `);
  const config = {
    "allow-unpublished-tools": true, "bash-policy": { "external-commands": [] },
    tools: [{ name: "progress", description: "Report progress", handler: "./progress.mjs", params: [{ name: "label" }] }],
  };
  await writeFile(profile, JSON.stringify(config));
  const proc = spawn(process.execPath, [cli, "serve", profile, "--transport", "http", "--port=0"], { stdio: ["ignore", "ignore", "pipe"] });
  const exited = once(proc, "exit");
  const lines = createInterface({ input: proc.stderr });
  t.after(async () => {
    if (proc.exitCode === null && proc.signalCode === null) proc.kill();
    await exited;
    await rm(dir, { recursive: true, force: true });
  });
  let url: URL | undefined;
  const diagnostics: string[] = [];
  for await (const line of lines) {
    diagnostics.push(line);
    if (line.startsWith("toolring: listening on ")) {
      url = new URL(line.slice("toolring: listening on ".length));
      break;
    }
  }
  assert.ok(url, diagnostics.join("\n"));
  assert.equal(url.hostname, "127.0.0.1");
  assert.equal(url.pathname, "/mcp");

  assert.equal((await fetch(new URL("/missing", url))).status, 404);
  assert.equal((await fetch(url)).status, 400);
  assert.equal((await fetch(url, { method: "PUT" })).status, 405);
  assert.equal((await fetch(url, { headers: { origin: "https://unrelated.example" } })).status, 403);
  const endpoint = url;
  const hostStatus = await new Promise<number | undefined>((resolve, reject) => {
    get(endpoint, { headers: { host: "unrelated.example" } }, res => {
      res.resume();
      resolve(res.statusCode);
    }).on("error", reject);
  });
  assert.equal(hostStatus, 403);

  const connect = async () => {
    const client = new Client({ name: "http-test", version: "1" });
    const transport = new StreamableHTTPClientTransport(url);
    await client.connect(transport);
    t.after(() => client.close());
    assert.ok(transport.sessionId);
    return { client, transport };
  };
  const [a, b] = await Promise.all([connect(), connect()]);
  assert.notEqual(a.transport.sessionId, b.transport.sessionId);
  async function checkProgress(client: Client, label: string) {
    const messages: string[] = [];
    const result = await client.callTool({ name: "progress", arguments: { label } }, undefined, {
      onprogress: update => { if (update.message) messages.push(update.message); },
    });
    assert.deepEqual(messages, [label]);
    assert.deepEqual(result.content, [{ type: "text", text: label }]);
  }
  await Promise.all([checkProgress(a.client, "first"), checkProgress(b.client, "second")]);

  const local = new Client({ name: "local", version: "1" });
  const localProfile = join(dir, "local.yaml");
  await writeFile(localProfile, JSON.stringify({ ...config, "mcp-servers": { pod: { url: url.href } } }));
  await local.connect(new StdioClientTransport({ command: process.execPath, args: [cli, "serve", localProfile] }));
  t.after(() => local.close());
  const result = await local.callTool({ name: "run_bash", arguments: {
    script: "pod.run_bash --script 'text.normalizeWhitespace --text hello' | text.normalizeWhitespace --text @stdin",
  } });
  assert.deepEqual(result.content, [{ type: "text", text: "hello" }]);

  await writeFile(profile, JSON.stringify({ ...config, "allow-unpublished-tools": false }));
  assert.ok(!(await a.client.callTool({ name: "toolring_reload" })).isError);
  const c = await connect();
  for (const { client } of [a, b, c]) {
    assert.ok(!(await client.listTools()).tools.some(tool => tool.name === "toolring_call"));
  }

  const id = a.transport.sessionId!;
  await a.transport.terminateSession();
  assert.equal((await fetch(url, { headers: { "mcp-session-id": id } })).status, 404);
  assert.ok((await b.client.listTools()).tools.length);
});
