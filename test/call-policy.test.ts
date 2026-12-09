import assert from "node:assert/strict";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ElicitRequestSchema, type ElicitResult } from "@modelcontextprotocol/sdk/types.js";
import { callConfiguredTool } from "../src/call.js";
import { moduleCallSchema, parseConfig } from "../src/config.js";
import { moduleAction } from "../src/call-policy.js";
import { createServer } from "../src/server.js";

test("direct calls, published aliases and sequences enforce the same policy before side effects", async t => {
  const trace: string[] = [];
  const registry = new Map([["demo", async () => ({
    connection: {
      schema: { safeParse: () => ({ success: true, data: {} }) },
      connect() { trace.push("connect"); return {}; },
    },
    read() { trace.push("read"); return "ok"; },
    write() { trace.push("write"); return "ok"; },
    list() { return "listed"; },
  })]]);
  const cfg = parseConfig(`
allow-unpublished-tools: true
connections:
  prod: { module: demo }
call-policy:
  scope: all
  default: deny
  rules:
    - { call: demo.*, action: allow }
    - { call: demo.read, action: allow, allowed-args: [selector], when: { selector: { ids: [1, 2] } } }
    - { call: demo.write, connection: prod, action: allow }
    - { call: demo.write, connection: prod, action: confirm }
    - { call: demo.write, connection: prod, action: deny, when: { mode: forbidden } }
tools:
  - name: write_alias
    description: Write
    call: demo.write
    connection: prod
    params: [{ name: mode, default: forbidden }]
  - name: sequence
    description: Read then write
    steps: [{ call: demo.write, connection: prod }, { call: demo.read }]
`, registry);
  const server = await createServer(cfg, { registry });
  const client = new Client({ name: "test", version: "1" }, { capabilities: { elicitation: { form: {} } } });
  const prompts: string[] = [];
  let response: ElicitResult = { action: "decline" };
  client.setRequestHandler(ElicitRequestSchema, ({ params }) => {
    prompts.push(params.message);
    return response;
  });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  await client.connect(b);
  t.after(() => client.close());
  const direct = (call: string, args: Record<string, unknown>, connection?: string) =>
    client.callTool({ name: "toolring_call", arguments: { call, args, connection } });

  assert.deepEqual((await direct("demo.list", {})).content, [{ type: "text", text: "listed" }]);
  for (const args of [{}, { selector: { ids: [2, 1] } }, { selector: { ids: ["1", 2] } },
    { selector: { ids: [1, 2] }, extra: true }]) {
    assert.ok((await direct("demo.read", args)).isError);
  }
  assert.ok((await direct("demo.write", {})).isError);
  assert.ok((await client.callTool({ name: "write_alias", arguments: {} })).isError);
  assert.ok((await client.callTool({ name: "sequence", arguments: {} })).isError);
  assert.deepEqual(trace, []);
  assert.deepEqual(prompts, []);
  assert.ok(!(await direct("demo.read", { selector: { ids: [1, 2] } })).isError);
  for (const decision of [
    { action: "decline" }, { action: "cancel" }, { action: "accept", content: { approve: false } },
  ] as const) {
    response = decision;
    assert.ok((await direct("demo.write", { approve: true }, "prod")).isError);
  }
  assert.deepEqual(trace, ["read"]);
  response = { action: "accept", content: { approve: true } };
  assert.ok(!(await client.callTool({ name: "write_alias", arguments: { mode: "manual" } })).isError);
  assert.ok(!(await direct("demo.write", { mode: "manual" }, "prod")).isError);
  assert.deepEqual(trace, ["read", "connect", "write", "write"]);
  assert.equal(prompts.length, 5);
  assert.match(prompts[4], /demo\.write[\s\S]*prod[\s\S]*manual/);

  const cli = await callConfiguredTool(cfg, "write_alias", ["mode=manual"], { registry });
  assert.ok(cli.isError);
  assert.match(JSON.stringify(cli.content), /requires user confirmation/);
  assert.deepEqual(trace, ["read", "connect", "write", "write"]);
});

test("the default scope restricts the generic caller while published tools enforce their own schemas", async t => {
  const cfg = parseConfig(`
modules: { text: ./test/fixtures/text.mjs }
allow-unpublished-tools: true
call-policy:
  default: deny
  rules:
    - { call: text.normalizeWhitespace, action: allow, when: { text: public } }
tools:
  - name: normalize
    description: Normalize text
    call: text.normalizeWhitespace
    params: [{ name: text, required: true, enum: [private] }]
  - name: sequence
    description: Normalize in a step
    steps: [{ call: text.normalizeWhitespace }]
    params: [{ name: text, required: true }]
`);
  const server = await createServer(cfg);
  const client = new Client({ name: "test", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  await client.connect(b);
  t.after(() => client.close());
  const direct = (text: string) => client.callTool({ name: "toolring_call",
    arguments: { call: "text.normalizeWhitespace", args: { text } } });
  const denied = await direct("private");
  assert.ok(denied.isError);
  assert.match(JSON.stringify(denied.content), /policy denied/);
  assert.ok(!(await direct("public")).isError);
  for (const name of ["normalize", "sequence"]) {
    assert.ok(!(await client.callTool({ name, arguments: { text: "private" } })).isError);
  }
  assert.ok((await client.callTool({ name: "normalize", arguments: { text: "public" } })).isError);
  assert.ok(!(await callConfiguredTool(cfg, "normalize", ["text=private"], {})).isError);
});

test("a client without elicitation cannot execute a confirm-by-default call", async t => {
  const cfg = parseConfig("modules: { text: ./test/fixtures/text.mjs }\nallow-unpublished-tools: true\ncall-policy: {default: confirm}\ntools: []");
  const server = await createServer(cfg);
  const client = new Client({ name: "test", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  await client.connect(b);
  t.after(() => client.close());
  const result = await client.callTool({ name: "toolring_call", arguments: {
    call: "text.normalizeWhitespace", args: { text: "hello" },
  } });
  assert.ok(result.isError);
  assert.match(JSON.stringify(result.content), /form elicitation/);
});

test("invalid policy fields and bindings fail configuration validation", () => {
  for (const rule of [
    { action: "prompt" }, { action: "allow", typo: true }, { action: "deny", connection: "missing" },
    { action: "allow", "allowed-args": [], when: { text: "x" } },
    { action: "allow", when: { ["__proto__"]: "required" } },
    ...["*", "*.*", "text.norm*", "text.*.sub"].map(call => ({ call, action: "allow" })),
    { call: "text.*", action: "allow", connection: "missing" },
  ]) {
    assert.throws(() => parseConfig(JSON.stringify({
      modules: { text: "./test/fixtures/text.mjs" }, tools: [], "call-policy": { rules: [{ call: "text.normalizeWhitespace", ...rule }] },
    })), /call-policy/);
  }
  assert.equal(moduleCallSchema.safeParse({ call: "text.*" }).success, false);
});

test("module wildcard conditions and exact exceptions are independent of rule order", () => {
  const rules = [
    { call: "text.*", action: "allow" },
    { call: "text.*", when: { restricted: true }, action: "confirm" },
    { call: "text.normalizeWhitespace", "allowed-args": ["text"], when: { text: "public" }, action: "allow" },
  ];
  for (const ordered of [rules, [...rules].reverse()]) {
    const policy = parseConfig(JSON.stringify({ tools: [], "call-policy": { rules: ordered } }))["call-policy"]!;
    assert.equal(moduleAction(policy, { call: "text.other" }, {}), "allow");
    assert.equal(moduleAction(policy, { call: "text.other" }, { restricted: true }), "confirm");
    assert.equal(moduleAction(policy, { call: "text_extra.other" }, {}), "deny");
    const exact = { call: "text.normalizeWhitespace" };
    assert.equal(moduleAction(policy, exact, {}, new Set(["text"])), "allow");
    assert.equal(moduleAction(policy, exact, { text: "public" }), "allow");
    assert.equal(moduleAction(policy, exact, { text: "private" }), "deny");
    assert.equal(moduleAction(policy, exact, { text: "public", restricted: true }), "deny");
  }
});
