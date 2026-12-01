import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { getDefaultEnvironment, StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { z } from "zod";
import { parseConfig } from "../src/config.js";
import { prepareConnections } from "../src/connections.js";
import type { ConnectionContext, ConnectionDefinition } from "../src/module-contract.js";
import { builtinModules, type ModuleRegistry } from "../src/modules.js";

const cli = fileURLToPath(new URL("../src/index.js", import.meta.url));
const example = new URL("../../examples/connections.yaml", import.meta.url);
const exampleText = readFileSync(example, "utf8");

test("connection aliases and their provider modules must exist", () => {
  assert.throws(() => parseConfig(exampleText.replace("connection: demo_read", "connection: missing")), /unknown connection "missing"/);
  assert.throws(() => parseConfig(exampleText.replace("module: services", "module: absent")), /connections\.demo_read\.module/);
  assert.throws(() => parseConfig(exampleText.replace("call: services.status", "command: echo")), /Invalid config/);
});

test("validated settings initialize one client per alias and failures can retry", async () => {
  const schema = z.object({ endpoint: z.string(), timeout: z.number().default(1000) }).strict();
  type Settings = z.infer<typeof schema>;
  type DemoClient = { settings: Settings };
  let loads = 0;
  let attempts = 0;
  const connection: ConnectionDefinition<Settings, DemoClient> = {
    schema,
    async connect(settings) {
      attempts++;
      if (attempts === 1) throw new Error("fixture detail");
      return { settings };
    },
  };
  function status(_params: object, context: ConnectionContext<DemoClient>) {
    return context.connection.settings;
  }
  const registry: ModuleRegistry = new Map([...builtinModules, ["services", async () => {
    loads++;
    return { connection, status };
  }]]);
  const cfg = parseConfig(`
connections:
  primary: { module: services, endpoint: primary }
  secondary: { module: services, endpoint: secondary, timeout: 50 }
tools:
  - { name: status, description: Read status, call: services.status, connection: primary }
`, registry);
  const bindings = await prepareConnections(cfg, { registry });
  assert.equal(loads, 1);
  assert.equal(attempts, 0);
  const primary = bindings.get("primary")!;
  await assert.rejects(primary.getClient(), { message: 'Connection "primary" failed to initialize.' });
  const [first, second] = await Promise.all([primary.getClient(), primary.getClient()]);
  assert.equal(first, second);
  assert.equal(attempts, 2);
  assert.deepEqual(first, { settings: { endpoint: "primary", timeout: 1000 } });
  assert.deepEqual(await bindings.get("secondary")!.getClient(), { settings: { endpoint: "secondary", timeout: 50 } });
  assert.equal(attempts, 3);
});

test("CLI and MCP use connection schemas and keep connection settings off the tool input", { timeout: 20_000 }, async t => {
  const cwd = mkdtempSync(path.join(tmpdir(), "toolring-connections-"));
  const clients: Client[] = [];
  t.after(async () => {
    await Promise.all(clients.map(client => client.close()));
    rmSync(cwd, { recursive: true, force: true });
  });
  const moduleUrl = new URL("./tools/demo-service.mjs", example).href;
  const profile = "allow-unpublished-tools: true\n" + exampleText.slice(exampleText.indexOf("connections:"));
  writeFileSync(path.join(cwd, "registry.mjs"), `export default { services: () => import(${JSON.stringify(moduleUrl)}) };`);
  writeFileSync(path.join(cwd, "tools.yaml"), profile);
  writeFileSync(path.join(cwd, "invalid.yaml"), profile
    .replace("https://status.company.example", "bad-url")
    .replace("TOOLRING_DEMO_TOKEN", "not-an-env-var"));
  writeFileSync(path.join(cwd, "missing-export.yaml"), profile.replace("services.status", "services.absent"));

  function cliResult(command: string, filename: string) {
    return spawnSync(process.execPath, [cli, "--registry", "registry.mjs", command, filename], {
      cwd, encoding: "utf8", env: { ...getDefaultEnvironment(), TOOLRING_DEMO_TOKEN: "" }, timeout: 5000,
    });
  }
  const validate = cliResult("validate", "tools.yaml");
  assert.equal(validate.status, 0, validate.stderr);
  const inspect = cliResult("inspect", "tools.yaml");
  assert.equal(inspect.status, 0, inspect.stderr);
  assert.match(inspect.stdout, /using connection demo_read/);
  assert.doesNotMatch(inspect.stdout, /TOOLRING_DEMO_TOKEN/);
  for (const command of ["validate", "serve"]) {
    const invalid = cliResult(command, "invalid.yaml");
    assert.equal(invalid.status, 1, invalid.stdout);
    assert.match(invalid.stderr, /connections\.demo_read\.url/);
    assert.match(invalid.stderr, /connections\.demo_read\.tokenEnv/);
  }
  assert.match(cliResult("validate", "missing-export.yaml").stderr, /expected a function export at "services\.absent"/);

  async function connect(token: string, args: string[] = ["serve", "tools.yaml"]) {
    const client = new Client({ name: "connection-test", version: "1" });
    clients.push(client);
    await client.connect(new StdioClientTransport({
      command: process.execPath, args: [cli, "--registry", "registry.mjs", ...args], cwd, stderr: "ignore",
      env: { TOOLRING_DEMO_TOKEN: token, TOOLRING_CONFIG: "tools.yaml" },
    }));
    return client;
  }
  const request = { name: "service_status", arguments: { service: "api" } };
  const dry = await connect("", ["serve", "tools.yaml", "--dry-run"]);
  assert.match(textOf(await dry.callTool(request)), /\[DRY RUN\].*demo_read/);
  const missingToken = await connect("");
  const direct = { name: "toolring_call", arguments: { call: "services.status", connection: "demo_read", args: { service: "api" } } };
  assert.match(textOf(await dry.callTool(direct)), /\[DRY RUN\].*demo_read/);
  const authError = await missingToken.callTool(request);
  assert.equal(authError.isError, true);
  assert.match(textOf(authError), /Connection "demo_read" failed to initialize/);

  const live = await connect("demo-test-value", []);
  assert.deepEqual((await live.callTool(direct)).content, (await live.callTool(request)).content);
  for (const [call, connection] of [
    ["services.status", "missing"], ["services.default", "demo_read"],
    ["services.absent", "demo_read"], ["services.connection", "demo_read"], ["services.toString", "demo_read"],
    ["./demo-service.mjs", "demo_read"], ["missing.status", "demo_read"],
  ]) {
    assert.ok((await live.callTool({ ...direct, arguments: { ...direct.arguments, call, connection } })).isError, call);
  }
  const { tools: [tool] } = await live.listTools();
  assert.deepEqual(Object.keys(tool.inputSchema.properties ?? {}), ["service"]);
  assert.equal((await live.callTool({ ...request, arguments: { service: "unknown" } })).isError, true);
  assert.equal((await live.callTool({ ...request, arguments: { service: "api", connection: "other" } })).isError, true);
  assert.deepEqual(JSON.parse(textOf(await live.callTool(request))), {
    service: "api", endpoint: "https://status.company.example", status: "ready",
  });

  writeFileSync(path.join(cwd, "reports.mjs"), `
    export function status({ service }, { connection }) {
      return { ...connection.status(service), source: "reports" };
    }
  `);
  const crossModule = `modules: { reports: ./reports.mjs }
bash-policy:
  rules: [{ command: reports.status, action: allow }]
call-policy:
  default: deny
  rules: [{ call: reports.status, connection: demo_read, action: allow }]
` + profile.replace("call: services.status", "call: reports.status") + `
  - name: status_sequence
    description: Read and decorate the status
    params: [{ name: service, required: true }]
    steps:
      - { call: services.status, connection: demo_read }
      - { call: reports.status, connection: demo_read }
`;
  writeFileSync(path.join(cwd, "tools.yaml"), crossModule.replace("call: reports.status\n", "call: reports.absent\n"));
  const rejected = await live.callTool({ name: "toolring_reload" });
  assert.ok(rejected.isError);
  assert.match(textOf(rejected), /expected a function export at "reports\.absent"/);
  assert.ok(!JSON.parse(textOf(await live.callTool(request))).source);

  writeFileSync(path.join(cwd, "tools.yaml"), crossModule);
  assert.ok(!(await live.callTool({ name: "toolring_reload" })).isError);
  const expected = { service: "api", endpoint: "https://status.company.example", status: "ready", source: "reports" };
  for (const result of [
    await live.callTool(request),
    await live.callTool({ ...request, name: "status_sequence" }),
    await live.callTool({ ...direct, arguments: { ...direct.arguments, call: "reports.status" } }),
    await live.callTool({ name: "run_bash", arguments: { script: "reports.status --connection demo_read --service api" } }),
  ]) {
    assert.ok(!result.isError, textOf(result));
    assert.deepEqual(JSON.parse(textOf(result)), expected);
  }
  const cliCall = spawnSync(process.execPath, [cli, "--registry", "registry.mjs", "call", "tools.yaml", "service_status", "service=api"], {
    cwd, encoding: "utf8", env: { ...getDefaultEnvironment(), TOOLRING_DEMO_TOKEN: "demo-test-value" }, timeout: 5000,
  });
  assert.equal(cliCall.status, 0, cliCall.stderr);
  assert.deepEqual(JSON.parse(cliCall.stdout), expected);
});

function textOf(result: Record<string, unknown>): string {
  assert.ok(Array.isArray(result.content));
  const first = result.content[0];
  assert.equal(first?.type, "text");
  assert.equal(typeof first.text, "string");
  return first.text;
}
