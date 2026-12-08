import assert from "node:assert/strict";
import { test } from "node:test";
import { ElicitRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { z } from "zod";
import { callConfiguredTool } from "../src/call.js";
import { parseConfig } from "../src/config.js";
import { createServer } from "../src/server.js";
import type { CommandAdapter, CommandValidation } from "../src/module-contract.js";

test("command policies plan raw argv and published command tools on every entry point", async t => {
  let calls = 0;
  let validations = 0;
  let connections = 0;
  const adapter: CommandAdapter<string, string> = {
    parse({ argv }) {
      if (argv.length !== 1) throw new Error("expected one argument");
      return argv[0];
    },
    bind(value, settings) {
      if (value !== settings?.value) throw new Error("connection mismatch");
      return value;
    },
    transform(value) { return { kind: "module", call: "read", args: { name: value } }; },
  };
  const registry = new Map([["local", async () => ({
    connection: {
      schema: z.object({ value: z.string() }),
      connect() { connections++; return {}; },
    },
    commandAdapters: { lookup: adapter },
    commandValidators: {
      check({ parsed }: CommandValidation<string>) {
        validations++;
        return { action: parsed === "sample" ? "allow" : "deny" };
      },
      generic({ parsed }: CommandValidation<{ argv: string[] }>) {
        return { action: parsed.argv.includes("blocked") ? "deny" : "allow" };
      },
    },
    read({ name }: { name: string }) { calls++; return name; },
  })]]);
  const cfg = parseConfig(JSON.stringify({
    connections: { staging: { module: "local", value: "sample" } },
    "command-policies": {
      lookup: { parser: "local", connection: "staging", backend: "module", validators: ["local.check"] },
      printf: { validators: ["local.generic"] },
    },
    "bash-policy": { default: "deny", rules: ["lookup", "read_alias", "printf", "cat", "read"].map(command => ({ command, action: "allow" })) },
    tools: [
      { name: "read", description: "read", call: "local.read", connection: "staging", params: [{ name: "name", required: true }] },
      { name: "read_alias", description: "lookup alias", command: "lookup", params: [{ name: "value", positional: true, required: true }] },
    ],
  }), registry);
  const server = await createServer(cfg, { registry });
  const client = new Client({ name: "test", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  await client.connect(b);
  t.after(() => client.close());
  const pipe = (script: string, dryRun = false) => client.callTool({ name: "run_bash", arguments: { script, dryRun } });

  const preview = await pipe("lookup sample", true);
  const { stages } = preview.structuredContent as { stages: { destination: { tool: string }; parsed: string }[] };
  assert.equal(stages[0].destination.tool, "read");
  assert.equal(stages[0].parsed, "sample");
  assert.equal(connections, 0);
  assert.equal(validations, 1);
  for (const script of ["read --name sample | lookup other", "read --name sample | printf blocked"]) {
    assert.ok((await pipe(script)).isError);
    assert.equal(calls, 0);
  }
  assert.equal(validations, 1, "binding conflicts stop before custom validators");
  assert.ok((await client.callTool({ name: "read_alias", arguments: { value: "other" } })).isError);
  for (const script of ["lookup sample", "printf sample | lookup @stdin", "lookup sample | cat"]) {
    assert.deepEqual((await pipe(script)).content, [{ type: "text", text: "sample" }]);
  }
  assert.equal(connections, 1);
  assert.ok((await pipe("printf other | lookup @stdin")).isError);
  assert.ok((await pipe("lookup $(printf other)")).isError);
  assert.ok((await pipe("printf $(read --name blocked)")).isError);
  assert.deepEqual((await callConfiguredTool(cfg, "lookup", ["sample"], { registry })).content, [{ type: "text", text: "sample" }]);
  assert.ok((await callConfiguredTool(cfg, "read_alias", ["value=other"], { registry })).isError);
  assert.equal(calls, 5);
});

test("process stages execute transformed argv and validators can require confirmation", async t => {
  const registry = new Map([["policy", async () => ({
    commandAdapters: {
      printf: {
        parse(input: { argv: string[] }) { return input.argv.join(" "); },
        bind(value: string) { return value.toUpperCase(); },
        transform(value: string) { return { kind: "process", argv: ["%s", value] }; },
      },
    },
    commandValidators: {
      gate({ parsed }: CommandValidation<string>) {
        if (parsed === "DENIED") return { action: "deny" };
        return { action: parsed === "REVIEW" ? "confirm" : "allow" };
      },
    },
  })]]);
  const cfg = parseConfig(JSON.stringify({
    "bash-policy": { default: "deny", rules: [{ command: "printf", action: "allow" }, { command: "cat", action: "allow" }] },
    "command-policies": { printf: { parser: "policy", validators: ["policy.gate"] } },
    tools: [{ name: "print", description: "Print one argument", command: "printf", params: [{ name: "value", positional: true }] }],
  }), registry);
  const server = await createServer(cfg, { registry });
  const client = new Client({ name: "test", version: "1" }, { capabilities: { elicitation: { form: {} } } });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  await client.connect(b);
  t.after(() => client.close());
  let prompts = 0;
  client.setRequestHandler(ElicitRequestSchema, () => {
    prompts++;
    return { action: "accept", content: { approve: true } };
  });
  const call = (script: string) => client.callTool({ name: "run_bash", arguments: { script } });
  for (const [script, expected] of [
    ["printf one | cat", "ONE"], ["printf '' | printf two", "TWO"], ["printf one | printf @stdin", "ONE"],
    ["printf review | cat", "REVIEW"],
  ]) {
    assert.deepEqual((await call(script)).content, [{ type: "text", text: expected }]);
  }
  assert.equal(prompts, 1);
  assert.ok((await call("printf denied")).isError);
  assert.ok((await callConfiguredTool(cfg, "printf", ["review"], { registry })).isError);
  assert.deepEqual((await client.callTool({ name: "print", arguments: { value: "review" } })).content,
    [{ type: "text", text: "REVIEW" }]);
  assert.equal(prompts, 2);
  const restricted = structuredClone(cfg);
  restricted["bash-policy"]!.rules.push({ command: "printf", argv: ["%s", "ONE"], action: "deny" });
  await assert.rejects(callConfiguredTool(restricted, "printf", ["one"], { registry }), /denied transformed argv/);

});

test("a module owns its command even when the external allow-list includes the same name", async t => {
  let reads = 0;
  const registry = new Map([["service", async () => ({
    commandAdapters: {
      printf: {
        parse({ argv }: { argv: string[] }) {
          if (argv.length !== 1) throw new Error("expected one key");
          return argv[0];
        },
        bind(key: string) { return key; },
        operation(key: string) { return { call: "read", args: { key } }; },
      },
    },
    read({ key }: { key: string }) { reads++; return "value-" + key; },
  })]]);
  const profile = {
    "bash-policy": { "allowed-commands": ["printf", "cat"] },
    "tool-policy": {
      default: "allow", rules: [{ call: "service.read", when: { key: "private" }, action: "deny" }],
      operations: { "service.read": { validators: ["./test/fixtures/read-policy.mjs#check"] } },
    },
    tools: [{ name: "lookup", call: "service.read", description: "Lookup", params: [{ name: "key", required: true }] }],
  };
  const cfg = parseConfig(JSON.stringify(profile), registry);
  const server = await createServer(cfg, { registry });
  const client = new Client({ name: "test", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  await client.connect(b);
  t.after(() => client.close());
  const pipe = (script: string) => client.callTool({ name: "run_bash", arguments: { script } });
  assert.deepEqual((await pipe("printf ok | cat")).content, [{ type: "text", text: "value-ok" }]);
  assert.deepEqual((await callConfiguredTool(cfg, "printf", ["ok"], { registry })).content, [{ type: "text", text: "value-ok" }]);
  for (const key of ["hidden", "private"]) {
    assert.ok((await pipe("printf " + key)).isError);
    assert.ok((await client.callTool({ name: "lookup", arguments: { key } })).isError);
  }
  assert.ok((await pipe("printf too many")).isError);
  assert.ok((await pipe("printf ok | wc")).isError);
  assert.equal(reads, 2);
  const external = parseConfig(JSON.stringify({ ...profile, "enabled-modules": [], tools: [], "tool-policy": undefined }), registry);
  assert.deepEqual((await callConfiguredTool(external, "printf", ["%s:%s", "raw", "argv"], { registry })).content,
    [{ type: "text", text: "raw:argv" }]);
});

test("ambiguous command ownership and connection selection have no implicit winner", async () => {
  const service = async () => ({
    connection: { schema: z.object({}), connect() { throw new Error("unexpected connect"); } },
    commandAdapters: { inspect: { requiresConnection: true, parse() {}, bind() {},
      operation() { return { call: "read", args: {} }; } } },
    read() {},
  });
  const registry = new Map([["first", service], ["second", service]]);
  const base = {
    "enabled-modules": ["first"],
    connections: { blue: { module: "first" }, green: { module: "first" } },
    tools: [{ name: "read", description: "Read", call: "first.read", connection: "blue" }],
  };
  const cfg = (extra: object) => parseConfig(JSON.stringify({ ...base, ...extra }), registry);
  const opts = { registry, dryRun: true };
  await assert.rejects(callConfiguredTool(cfg({}), "inspect", [], opts), /command-connections.inspect/);
  const selected = await callConfiguredTool(cfg({ "command-connections": { inspect: "blue" } }), "inspect", [], opts);
  assert.match(JSON.stringify(selected.content), /first.read/);
  await assert.rejects(callConfiguredTool(cfg({ "command-connections": { inspect: "green" } }), "inspect", [], opts), /published tool/);
  await assert.rejects(createServer(cfg({ "enabled-modules": ["first", "second"] }), opts), /Ambiguous.*inspect/);
});
