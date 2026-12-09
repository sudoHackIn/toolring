import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { ConfigError, parseConfig } from "../src/config.js";

const cli = fileURLToPath(new URL("../src/index.js", import.meta.url));

test("sequence configuration requires a nonempty list of module calls", () => {
  const steps = [{ call: "fixture.first" }];
  function config(fields: Record<string, unknown>) {
    return JSON.stringify({ modules: { fixture: "./fixture.mjs" }, tools: [{ name: "sequence", description: "Sequence", ...fields }] });
  }
  for (const fields of [
    { steps: [] },
    { steps, command: "echo" },
    { steps, handler: "./handler.mjs" },
    { steps, call: "fixture.first" },
    { steps, connection: "wrong_level" },
    { steps: [{ call: "fixture.first", args: [] }] },
  ]) {
    assert.throws(() => parseConfig(config(fields)), ConfigError);
  }
  assert.throws(() => parseConfig(config({ steps: [...steps, { call: "missing.run" }] })), /step 2.*unknown module alias/);
  assert.throws(() => parseConfig(config({ steps: [{ ...steps[0], connection: "missing" }] })), /step 1.*unknown connection/);
});

test("MCP sequences await calls in order, return the last result and stop on error", { timeout: 20_000 }, async t => {
  const cwd = mkdtempSync(path.join(tmpdir(), "toolring-steps-"));
  const clients: Client[] = [];
  t.after(async () => {
    await Promise.all(clients.map(client => client.close()));
    rmSync(cwd, { recursive: true, force: true });
  });
  writeFileSync(path.join(cwd, "fixture.mjs"), `
    import { appendFileSync } from "node:fs";
    import { setTimeout } from "node:timers/promises";
    const trace = new URL("./trace.txt", import.meta.url);
    const record = value => appendFileSync(trace, value + "\\n");
    export const connection = {
      schema: { safeParse: data => ({ success: true, data }) },
      connect(settings) { record("connect"); return settings; },
    };
    export async function first(params) {
      await setTimeout(10);
      record("first " + params.service);
      params.service = "changed";
      return 1n;
    }
    export function second({ service, fail }, { connection }) {
      record("second " + service + " " + connection.endpoint);
      if (fail) throw new Error("fixture failure");
    }
    export function last({ service }) { record("last " + service); return { service, status: "ready" }; }
  `);
  const profile = `modules: { fixture: ./fixture.mjs }
connections:
  demo: { module: fixture, endpoint: local }
tools:
  - name: sequence
    description: Run an ordered sequence
    params:
      - { name: service, enum: [api], required: true }
      - { name: fail, type: boolean, default: false }
    steps:
      - call: fixture.first
      - { call: fixture.second, connection: demo }
      - call: fixture.last
`;
  writeFileSync(path.join(cwd, "tools.yaml"), profile);
  writeFileSync(path.join(cwd, "missing.yaml"), profile.replace("fixture.last", "fixture.absent"));
  writeFileSync(path.join(cwd, "bad-binding.yaml"), profile.replace("fixture.second", "fixture.absent"));

  function cliResult(command: string, config: string) {
    return spawnSync(process.execPath, [cli, command, config], { cwd, encoding: "utf8", timeout: 5000 });
  }
  assert.equal(cliResult("validate", "tools.yaml").status, 0);
  const inspect = cliResult("inspect", "tools.yaml");
  assert.equal(inspect.status, 0, inspect.stderr);
  assert.match(inspect.stdout, /1\. fixture\.first\s+2\. fixture\.second using connection demo\s+3\. fixture\.last/);
  const badBinding = cliResult("validate", "bad-binding.yaml");
  assert.equal(badBinding.status, 1);
  assert.match(badBinding.stderr, /step 2.*fixture\.absent/);

  async function connect(config: string, ...flags: string[]) {
    const client = new Client({ name: "steps-test", version: "1" });
    clients.push(client);
    await client.connect(new StdioClientTransport({
      command: process.execPath, args: [cli, "serve", config, ...flags], cwd, stderr: "ignore",
    }));
    return client;
  }

  const trace = path.join(cwd, "trace.txt");
  const request = { name: "sequence", arguments: { service: "api" } };
  const dry = await connect("tools.yaml", "--dry-run");
  assert.match(textOf(await dry.callTool(request)), /DRY RUN[\s\S]*1\..*fixture\.first[\s\S]*2\..*fixture\.second[\s\S]*3\..*fixture\.last/);
  const broken = await connect("missing.yaml");
  const missing = await broken.callTool(request);
  assert.equal(missing.isError, true);
  assert.match(textOf(missing), /step 3.*fixture\.absent/);
  const live = await connect("tools.yaml");
  const { tools: [tool] } = await live.listTools();
  assert.equal(tool.name, "sequence");
  assert.deepEqual(Object.keys(tool.inputSchema.properties ?? {}), ["service", "fail"]);
  assert.equal((await live.callTool({ ...request, arguments: { ...request.arguments, steps: [] } })).isError, true);
  assert.throws(() => readFileSync(trace), { code: "ENOENT" });

  assert.deepEqual(JSON.parse(textOf(await live.callTool(request))), { service: "api", status: "ready" });
  const failed = await live.callTool({ ...request, arguments: { ...request.arguments, fail: true } });
  assert.equal(failed.isError, true);
  assert.match(textOf(failed), /step 2.*fixture\.second.*fixture failure/);
  assert.equal(readFileSync(trace, "utf8"), "first api\nconnect\nsecond api local\nlast api\nfirst api\nsecond api local\n");
});

function textOf(result: Record<string, unknown>): string {
  assert.ok(Array.isArray(result.content));
  const first = result.content[0];
  assert.equal(first?.type, "text");
  assert.equal(typeof first.text, "string");
  return first.text;
}
