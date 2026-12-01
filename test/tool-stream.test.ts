import assert from "node:assert/strict";
import { readFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { z } from "zod";
import { createServer } from "../src/server.js";
import { parseConfig } from "../src/config.js";
import { stdoutExtension, stdoutNotification, type ToolContext } from "../src/module-contract.js";

async function setup(t: TestContext, operations: Record<string, unknown>, processRule?: { command: string; argv: string[] }) {
  const registry = new Map([["demo", async () => operations]]);
  const cfg = parseConfig(JSON.stringify({
    tools: Object.keys(operations).map(name => ({ name, description: name, call: "demo." + name })),
    "bash-policy": { rules: [
      ...Object.keys(operations).map(command => ({ command, action: "allow" })),
      ...(processRule ? [{ ...processRule, action: "allow" }] : []),
    ] },
  }), registry);
  const server = await createServer(cfg, { registry });
  const client = new Client({ name: "test-stream", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  await client.connect(b);
  t.after(() => client.close());
  return client;
}

test("Bash reads bytes before the producer finishes, and preflight still precedes iteration", { skip: process.platform === "win32" }, async t => {
  const dir = await mkdtemp(join(tmpdir(), "stdout-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "ack");
  let reads = 0;
  async function* logs() {
    reads++;
    yield Uint8Array.of(0xff, 0x00);
    // The consumer acknowledges the first chunk while the source is still open.
    for (let i = 0; i < 250; i++) {
      if ((await readFile(file, "utf8").catch(() => "")) === "ff00") {
        yield "done";
        return;
      }
      await delay(10);
    }
    throw new Error("Bash did not consume the first chunk before EOF");
  }
  const consumer = 'process.stdin.once("data", b => require("node:fs").writeFileSync(process.argv[1], b.toString("hex"))); process.stdin.pipe(process.stdout)';
  const client = await setup(t, { logs }, { command: "node", argv: ["-e", consumer, file] });
  const run = (script: string) => client.callTool({ name: "run_bash", arguments: { script, vars: { CODE: consumer, FILE: file } } });
  assert.ok((await run('logs | node -e "$CODE" "$FILE" | missing')).isError);
  assert.equal(reads, 0);
  const result = await run('logs | node -e "$CODE" "$FILE"');
  assert.deepEqual(result.content, [{ type: "text", text: "\uFFFD\0done" }]);
  assert.equal(reads, 1);
});

test("source failure, invalid chunks and a closed reader clean up the producer", { skip: process.platform === "win32" }, async t => {
  let cleaned!: () => void;
  const closed = new Promise<void>(resolve => { cleaned = resolve; });
  async function* follow(_: unknown, { signal }: ToolContext) {
    try {
      yield "first\n";
      await delay(30_000, undefined, { signal });
    } finally { cleaned(); }
  }
  async function* broken() { yield "partial"; throw new Error("source failed"); }
  async function* invalid() { yield { invalid: true }; }
  const early = await setup(t, { follow }, { command: "head", argv: ["-n", "1"] });
  const result = await early.callTool({ name: "run_bash", arguments: { script: "follow | head -n 1" } });
  assert.deepEqual(result.content, [{ type: "text", text: "first\n" }]);
  await closed;
  const client = await setup(t, { broken, invalid }, { command: "cat", argv: [] });
  for (const [name, error] of [["broken", /source failed/], ["invalid", /must yield/]] as const) {
    const r = await client.callTool({ name: "run_bash", arguments: { script: name + " | cat" } });
    assert.ok(r.isError);
    assert.match(JSON.stringify(r.content), error);
  }
});

test("stdout v1 negotiates per call, frames binary and empty streams, and keeps ordinary results", async t => {
  const bytes = Buffer.alloc(55_000, 0xfe);
  async function* binary() { yield bytes; yield "€"; }
  async function* empty() {}
  async function* split() { yield Uint8Array.of(0xe2); yield Uint8Array.of(0x82, 0xac); }
  async function* broken() { yield "partial"; throw new Error("lost source"); }
  const client = await setup(t, { binary, empty, split, broken, plain: () => "ok" });
  assert.deepEqual(client.getServerCapabilities()?.experimental?.[stdoutExtension], { version: 1 });
  const events = new Map<string, Buffer[]>();
  client.setNotificationHandler(z.object({ method: z.literal(stdoutNotification), params: z.object({
    token: z.string(), seq: z.number(), data: z.string(),
  }) }), ({ params }) => {
    const chunks = events.get(params.token) ?? [];
    assert.equal(params.seq, chunks.length);
    chunks.push(Buffer.from(params.data, "base64"));
    events.set(params.token, chunks);
  });
  const call = (name: string, token: string) => client.callTool({ name, arguments: {},
    _meta: { [stdoutExtension]: { version: 1, token } } });
  const results = await Promise.all(["a", "b"].map(token => call("binary", token)));
  for (const [i, token] of ["a", "b"].entries()) {
    assert.deepEqual(Buffer.concat(events.get(token)!), Buffer.concat([bytes, Buffer.from("€")]));
    assert.deepEqual(results[i]._meta, { [stdoutExtension]: { version: 1, token, chunks: 3 } });
    assert.deepEqual(results[i].content, []);
  }
  assert.deepEqual((await call("empty", "c"))._meta, { [stdoutExtension]: { version: 1, token: "c", chunks: 0 } });
  assert.deepEqual((await call("plain", "d")).content, [{ type: "text", text: "ok" }]);
  assert.deepEqual((await client.callTool({ name: "split", arguments: {} })).content, [{ type: "text", text: "€" }]);
  assert.ok((await call("broken", "e")).isError);
  assert.equal(Buffer.concat(events.get("e")!).toString(), "partial");
  assert.deepEqual([...events.keys()].sort(), ["a", "b", "e"]);
});

test("marked arguments buffer a complete line and validate the resolved bytes", { skip: process.platform === "win32" }, async t => {
  async function* good() { yield "safe"; yield " job\n"; }
  async function* other() { yield "another job\n"; }
  async function* invalid() { yield Uint8Array.of(0xff); }
  const client = await setup(t, { good, other, invalid }, { command: "printf", argv: ["%s", "safe job"] });
  const run = (name: string) => client.callTool({ name: "run_bash", arguments: { script: name + " | printf %s @stdin" } });
  assert.deepEqual((await run("good")).content, [{ type: "text", text: "safe job" }]);
  assert.match(JSON.stringify((await run("other")).content), /denied the resolved arguments/);
  assert.match(JSON.stringify((await run("invalid")).content), /encoded data/);
});

test("a live process can filter more input than a buffered call accepts", { skip: process.platform === "win32" }, async t => {
  async function* many() {
    for (let i = 0; i < 10; i++) yield Buffer.alloc(32 * 1024);
  }
  const client = await setup(t, { many }, { command: "wc", argv: ["-c"] });
  const result = await client.callTool({ name: "run_bash", arguments: { script: "many | wc -c" } });
  assert.match(JSON.stringify(result.content), /327680/);
  assert.ok((await client.callTool({ name: "many", arguments: {} })).isError);
});

test("MCP cancellation reaches the producer while Bash waits for more output", { skip: process.platform === "win32", timeout: 5000 }, async t => {
  let started!: () => void, cleaned!: () => void;
  const reading = new Promise<void>(resolve => { started = resolve; });
  const closed = new Promise<void>(resolve => { cleaned = resolve; });
  async function* follow(_: unknown, { signal }: ToolContext) {
    try {
      yield "ready\n";
      started();
      await delay(30_000, undefined, { signal });
    } finally { cleaned(); }
  }
  const client = await setup(t, { follow }, { command: "cat", argv: [] });
  const controller = new AbortController();
  const result = client.callTool({ name: "run_bash", arguments: { script: "follow | cat" } }, undefined, { signal: controller.signal });
  await reading;
  controller.abort();
  await assert.rejects(result);
  await closed;
});
