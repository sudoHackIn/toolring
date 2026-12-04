import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ElicitRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { callConfiguredTool } from "../src/call.js";
import { parseConfig } from "../src/config.js";
import { createServer } from "../src/server.js";
import type { OperationValidation } from "../src/module-contract.js";

test("operation policy sees the same finalized call once across MCP, Bash, adapters, sequences and CLI", async t => {
  const dir = await mkdtemp(path.join(tmpdir(), "toolring-logs-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const profile = path.join(dir, "toolring.yaml");
  const policyFile = path.join(dir, "policy.mjs");
  await writeFile(policyFile, `
    import assert from "node:assert/strict";
    export const reviews = [];
    export async function review(op, ctx) {
      reviews.push(op);
      if (op.args.build === "private") return { action: "deny", reason: "private build" };
      assert.deepEqual(await ctx.getClient(), {});
      return { action: op.args.follow ? "confirm" : "allow" };
    }
  `);
  const { reviews }: { reviews: OperationValidation[] } = await import(pathToFileURL(policyFile).href);
  let calls = 0;
  let prompts = 0;
  let connected = false;
  const registry = new Map([["jenkins", async () => ({
    connection: {
      schema: z.object({}),
      connect() { connected = true; return {}; },
    },
    commandAdapters: {
      logs: {
        parse({ argv }: { argv: string[] }) { return { build: argv[0], follow: true }; },
        bind(parsed: unknown) { return parsed; },
        transform(args: unknown) { return { kind: "module", call: "logs", args }; },
      },
    },
    logs() { calls++; return "OK"; },
    touch() { calls++; return "private"; },
  })]]);
  const params = [{ name: "build", required: true }, { name: "follow", type: "boolean", aliases: ["-f"], default: false }];
  const config = {
    connections: { ci: { module: "jenkins" } },
    "operation-policies": { "jenkins.logs": { validators: ["./policy.mjs#review"] } },
    "command-policies": { logs: { parser: "jenkins", backend: "module", connection: "ci" } },
    "allow-unpublished-tools": true,
    "bash-policy": { default: "allow" },
    tools: [
      { name: "jenkins_logs", description: "Logs", call: "jenkins.logs", connection: "ci", params },
      { name: "log_sequence", description: "Sequence", steps: [{ call: "jenkins.touch" }, { call: "jenkins.logs", connection: "ci" }], params },
      { name: "touch", description: "Touch", call: "jenkins.touch" },
    ],
  };
  const server = await createServer(parseConfig(JSON.stringify(config), registry), { registry, configPath: profile });
  const client = new Client({ name: "test", version: "1" }, { capabilities: { elicitation: { form: {} } } });
  let approve = true;
  client.setRequestHandler(ElicitRequestSchema, () => {
    prompts++;
    return { action: "accept", content: { approve } };
  });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  await client.connect(b);
  t.after(() => client.close());
  const pipe = (script: string, dryRun = false) => client.callTool({ name: "run_bash", arguments: { script, dryRun } });
  const named = (build: string, follow?: boolean) => client.callTool({
    name: "jenkins_logs", arguments: { build, ...(follow !== undefined && { follow }) },
  });
  const direct = (build: string) => client.callTool({
    name: "toolring_call", arguments: { call: "jenkins.logs", connection: "ci", args: { build, follow: true } },
  });

  for (const run of [
    () => named("private", true), () => direct("private"), () => pipe("touch | logs private"),
    () => pipe("log_sequence --build private -f"), () => pipe("jenkins_logs --build private --follow"),
  ]) {
    const count = reviews.length;
    assert.ok((await run()).isError);
    assert.equal(reviews.length, count + 1);
    assert.equal(connected, false);
    assert.equal(calls, 0);
  }
  for (const run of [
    () => named("my-build", true), () => direct("my-build"), () => pipe("jenkins_logs --build my-build -f"),
    () => pipe("logs my-build"), () => pipe("printf my-build | jenkins_logs --build @stdin --follow"),
  ]) {
    const count = reviews.length;
    const before = calls;
    assert.ok(!(await run()).isError);
    assert.equal(reviews.length, count + 1);
    assert.deepEqual(reviews.at(-1), { call: "jenkins.logs", connection: "ci", args: { build: "my-build", follow: true } });
    assert.equal(calls, before + 1);
    assert.equal(prompts, calls);
  }
  approve = false;
  assert.ok((await pipe("logs my-build")).isError);
  assert.ok((await pipe("printf private | jenkins_logs --build @stdin")).isError);
  const before = calls;
  assert.ok(!(await pipe("jenkins_logs --build my-build -f", true)).isError);
  assert.equal(calls, before);
  assert.ok(!(await named("my-build")).isError);
  assert.equal(reviews.at(-1)?.args.follow, false);

  // Exercise the real CLI option parser, including the overlapping global -f.
  await writeFile(profile, JSON.stringify({ ...config, modules: { jenkins: "./jenkins.mjs" } }));
  await writeFile(path.join(dir, "jenkins.mjs"), `
    export const connection = { schema: { safeParse: data => ({ success: true, data }) }, connect: () => ({}) };
    export const commandAdapters = { logs: { parse() {}, bind() {}, transform() {} } };
    import { reviews } from "./policy.mjs";
    export function logs(args) { return {args, checked: reviews.length}; }
    export function touch() {}
  `);
  const cli = fileURLToPath(new URL("../../bin/toolring.js", import.meta.url));
  const runCli = (...argv: string[]) => spawnSync(process.execPath, [cli, ...argv], {
    cwd: dir, encoding: "utf8", env: { ...process.env, TOOLRING_CONFIG: profile },
  });
  for (const argv of [
    ["call", "jenkins_logs", "--build", "my-build", "-f"],
    ["-f", profile, "call", "jenkins_logs", "--build=my-build", "--follow"],
    ["call", profile, "jenkins_logs", "build=my-build", "follow=true"],
  ]) {
    const result = runCli(...argv);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /confirmation/);
    assert.equal(result.stdout, "");
  }
  const result = runCli("call", "jenkins_logs", "--build", "my-build", "-f=false");
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), { args: { build: "my-build", follow: false }, checked: 1 });
  assert.ok((await pipe("jenkins_logs --build my-build -f --follow")).isError);
  assert.throws(() => parseConfig(JSON.stringify({ tools: [{ ...config.tools[0],
    params: [{ name: "a", aliases: ["-f"] }, { name: "b", aliases: ["-f"] }],
  }] }), registry), /duplicate flag alias/);
});

test("global, matching rule and published tool validators compose per operation", async t => {
  const dir = await mkdtemp(path.join(tmpdir(), "toolring-policy-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, "checks.mjs");
  await writeFile(file, `
    export const seen = [];
    export function global({call}) { seen.push("global:" + call); return {action: "allow"}; }
    export function rule() { seen.push("rule"); return {action: "allow"}; }
    export function local() { seen.push("local"); return {action: "deny"}; }
  `);
  const { seen }: { seen: string[] } = await import(pathToFileURL(file).href);
  const registry = new Map([["service", async () => ({ read() { return "ok"; }, other() { return "ok"; } })]]);
  const ref = (key: string) => "./checks.mjs#" + key;
  const cfg = parseConfig(JSON.stringify({
    "allow-unpublished-tools": true,
    "tool-policy": {
      default: "allow", validators: [ref("global")],
      rules: [
        {call: "service.read", when: {key: "checked"}, action: "allow", validators: [ref("rule")]},
        {call: "service.read", when: {key: "blocked"}, action: "deny"},
      ],
    },
    tools: [{name: "lookup", call: "service.read", description: "Lookup", params: [{name: "key"}],
      validators: [ref("global"), ref("local")]}],
  }), registry);
  const run = (name: string, key: string) => callConfiguredTool(cfg, name, ["key=" + key],
    {registry, configPath: path.join(dir, "profile.yaml")});
  assert.ok((await run("lookup", "checked")).isError);
  assert.deepEqual(seen.splice(0), ["global:service.read", "rule", "local"]);
  assert.ok((await run("lookup", "other")).isError);
  assert.deepEqual(seen.splice(0), ["global:service.read", "local"]);
  assert.ok((await run("lookup", "blocked")).isError);
  assert.deepEqual(seen, []);
  assert.ok(!(await run("service.read", "checked")).isError);
  assert.deepEqual(seen.splice(0), ["global:service.read", "rule"]);
  assert.ok(!(await run("service.other", "other")).isError);
  assert.deepEqual(seen, ["global:service.other"]);
});
