import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { ConfigError, parseConfig } from "../src/config.js";

const cli = fileURLToPath(new URL("../src/index.js", import.meta.url));

test("rejects invalid handler declarations", () => {
  for (const fields of [
    {},
    { handler: "./status.mjs", command: "echo" },
    { handler: "./status.js" },
    { handler: "./status.mjs", args: [] },
    { handler: "./status.mjs", params: [{ name: "flag", type: "boolean", default: "false" }] },
    { handler: "./status.mjs", params: [{ name: "mode", enum: ["on"], default: "off" }] },
  ]) {
    const config = JSON.stringify({ tools: [{ name: "status", description: "Status", ...fields }] });
    assert.throws(() => parseConfig(config), ConfigError);
  }
});

test("validates module references without loading their code", () => {
  function config(fields: Record<string, unknown>, modules?: Record<string, string>) {
    return JSON.stringify({ modules, tools: [{ name: "status", description: "Status", ...fields }] });
  }
  const modules = { local: "./status.mjs" };
  assert.equal(parseConfig(config({ call: "local.getStatus" }, modules)).tools[0].call, "local.getStatus");
  assert.throws(() => parseConfig(config({ call: "local.getStatus" })), /unknown module alias "local"/);
  assert.throws(() => parseConfig(config({ call: "constructor.getStatus" })), /unknown module alias/);
  assert.throws(() => parseConfig(config({ call: "text.normalizeWhitespace" }, { text: "./status.mjs" })), /reserved/);
  assert.throws(() => parseConfig(config({ call: "local.default" }, modules)), /named module export/);
  for (const fields of [
    { call: "local.nested.getStatus" },
    { call: "local.getStatus", handler: "./status.mjs" },
    { call: "local.getStatus", command: "echo" },
  ]) {
    assert.throws(() => parseConfig(config(fields, modules)), ConfigError);
  }
});

test("Module, handler, and command tools work together over MCP stdio", { timeout: 20_000 }, async t => {
  const cwd = mkdtempSync(path.join(tmpdir(), "toolring-"));
  const dir = path.join(cwd, "config #1");
  const packageDir = path.join(dir, "node_modules", "status-fixture");
  const clients: Client[] = [];
  t.after(async () => {
    await Promise.all(clients.map(client => client.close()));
    rmSync(cwd, { recursive: true, force: true });
  });
  mkdirSync(packageDir, { recursive: true });
  writeFileSync(path.join(packageDir, "package.json"), '{"exports":"./index.mjs"}');
  writeFileSync(path.join(packageDir, "index.mjs"), 'export const state = "ready";');
  writeFileSync(path.join(dir, "status #1.mjs"), `
    import { appendFileSync } from "node:fs";
    import { state } from "status-fixture";
    appendFileSync(new URL("./loaded.txt", import.meta.url), "loaded\\n");
    console.log("status fixture loaded");
    export default async function (args) {
      await Promise.resolve();
      if (args.service === "fail") throw new Error("fixture failure");
      return { ...args, state };
    }
    export async function summary({ limit }) { return { limit, state }; }
    export const metadata = { state };
    export function unpublished() { return "registry result"; }
  `);
  writeFileSync(path.join(dir, "bad.mjs"), "export default {};");

  const configPath = path.join("config #1", "tools.yaml");
  writeFileSync(path.join(cwd, configPath), JSON.stringify({
    prefix: "demo",
    modules: { fixture: "./status #1.mjs" },
    tools: [
      {
        name: "status", description: "Read demo status", handler: "./status #1.mjs",
        params: [
          { name: "service", required: true, enum: ["api", "fail"] },
          { name: "details", type: "boolean", default: false },
        ],
      },
      { name: "missing", description: "Missing module", handler: "./missing.mjs" },
      { name: "bad", description: "Invalid export", handler: "./bad.mjs" },
      {
        name: "summary", description: "Read a summary", call: "fixture.summary",
        params: [{ name: "limit", type: "number", default: 3 }],
      },
      { name: "absent", description: "Missing named export", call: "fixture.absent" },
      { name: "metadata", description: "Non-function export", call: "fixture.metadata" },
      {
        name: "normalize", description: "Normalize whitespace", call: "text.normalizeWhitespace",
        params: [{ name: "text", required: true }],
      },
      {
        name: "format", description: "Format JSON", call: "json.format",
        params: [{ name: "text", required: true }],
      },
      {
        name: "command", description: "Run a CLI tool", command: process.execPath,
        args: ["-e", "process.stdout.write('cli ok')"],
      },
    ],
  }));

  const loaded = path.join(dir, "loaded.txt");
  for (const command of ["validate", "inspect"]) {
    const result = spawnSync(process.execPath, [cli, command, configPath], { cwd, encoding: "utf8", timeout: 5000 });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, command === "validate" ? /9 tool\(s\)/ : /demo_status.*status #1\.mjs/);
    if (command === "inspect") assert.match(result.stdout, /demo_summary.*fixture\.summary/);
  }

  async function connect(args: string[], env?: Record<string, string>) {
    const client = new Client({ name: "node-runtime-test", version: "1" });
    const transport = new StdioClientTransport({ command: process.execPath, args: [cli, ...args], cwd, env, stderr: "pipe" });
    const protocolErrors: Error[] = [];
    client.onerror = error => protocolErrors.push(error);
    let stderr = "";
    transport.stderr?.on("data", chunk => { stderr += chunk.toString(); });
    clients.push(client);
    await client.connect(transport);
    return { client, protocolErrors, readStderr: () => stderr };
  }

  const dry = await connect(["serve", configPath, "--dry-run"]);
  const preview = await dry.client.callTool({ name: "demo_status", arguments: { service: "api" } });
  assert.match(textOf(preview), /\[DRY RUN\].*status #1\.mjs/);
  const modulePreview = await dry.client.callTool({ name: "demo_summary" });
  assert.match(textOf(modulePreview), /\[DRY RUN\].*fixture\.summary/);
  const cliPreview = await dry.client.callTool({ name: "demo_command" });
  assert.match(textOf(cliPreview), /\[DRY RUN\].*-e/s);
  assert.throws(() => readFileSync(loaded), { code: "ENOENT" });

  const { client, protocolErrors, readStderr } = await connect(["serve", configPath]);
  const { tools } = await client.listTools();
  const status = tools.find(tool => tool.name === "demo_status");
  assert.equal(status?.description, "Read demo status");
  assert.deepEqual(Object.keys(status.inputSchema.properties ?? {}), ["service", "details"]);
  assert.deepEqual(status.inputSchema.required, ["service"]);
  assert.equal(status.inputSchema.additionalProperties, false);
  assert.ok(!JSON.stringify(status).includes(".mjs"));
  const summary = tools.find(tool => tool.name === "demo_summary");
  assert.ok(summary);
  assert.deepEqual(Object.keys(summary.inputSchema.properties ?? {}), ["limit"]);
  assert.equal(summary.inputSchema.additionalProperties, false);
  assert.ok(!JSON.stringify(tools).includes("fixture.summary"));
  assert.ok(!JSON.stringify(tools).includes("unpublished"));

  for (const args of [{}, { service: "other" }, { service: "api", details: "false" }, { service: "api", handler: "./bad.mjs" }]) {
    const result = await client.callTool({ name: "demo_status", arguments: args });
    assert.equal(result.isError, true);
  }
  const redirect = await client.callTool({ name: "demo_summary", arguments: { call: "fixture.unpublished" } });
  assert.equal(redirect.isError, true);
  assert.throws(() => readFileSync(loaded), { code: "ENOENT" });

  const named = await client.callTool({ name: "demo_summary" });
  assert.deepEqual(JSON.parse(textOf(named)), { limit: 3, state: "ready" });
  const call = await client.callTool({ name: "demo_status", arguments: { service: "api" } });
  assert.deepEqual(JSON.parse(textOf(call)), { service: "api", details: false, state: "ready" });
  for (const [name, message] of [
    ["demo_status", /fixture failure/],
    ["demo_missing", /missing\.mjs/],
    ["demo_bad", /default export/],
    ["demo_absent", /function export named "absent"/],
    ["demo_metadata", /function export named "metadata"/],
  ] as const) {
    const result = await client.callTool({ name, arguments: name === "demo_status" ? { service: "fail" } : {} });
    assert.equal(result.isError, true);
    assert.match(textOf(result), message);
  }
  const normalized = await client.callTool({ name: "demo_normalize", arguments: { text: "  hello\nworld " } });
  assert.equal(textOf(normalized), "hello world");
  const formatted = await client.callTool({ name: "demo_format", arguments: { text: '{"hello":true}' } });
  assert.equal(textOf(formatted), '{\n  "hello": true\n}');
  const invalidJson = await client.callTool({ name: "demo_format", arguments: { text: "{" } });
  assert.equal(invalidJson.isError, true);
  assert.equal(textOf(await client.callTool({ name: "demo_command" })), "cli ok");
  assert.equal(readFileSync(loaded, "utf8"), "loaded\n");
  assert.match(readStderr(), /status fixture loaded/);
  assert.deepEqual(protocolErrors, []);

  const auto = await connect([], { TOOLRING_CONFIG: configPath });
  const discovered = await auto.client.callTool({ name: "demo_status", arguments: { service: "api", details: true } });
  assert.deepEqual(JSON.parse(textOf(discovered)), { service: "api", details: true, state: "ready" });
});

test("YAML loads file and npm modules from the profile project without a registry", async t => {
  const root = mkdtempSync(path.join(tmpdir(), "toolring-yaml-modules-"));
  const project = path.join(root, "project");
  const cwd = path.join(project, "nested");
  const pkg = path.join(project, "node_modules", "@demo", "services");
  const other = path.join(cwd, "node_modules", "@demo", "services");
  const client = new Client({ name: "yaml-modules-test", version: "1" });
  t.after(async () => {
    await client.close();
    rmSync(root, { recursive: true, force: true });
  });
  mkdirSync(pkg, { recursive: true });
  mkdirSync(other, { recursive: true });
  mkdirSync(path.join(project, ".git"));
  writeFileSync(path.join(other, "package.json"), '{"exports":"./wrong.mjs"}');
  writeFileSync(path.join(pkg, "package.json"), '{"exports":{".":{"import":"./service.mjs","require":"./wrong.cjs"}}}');
  writeFileSync(path.join(pkg, "service.mjs"), `
    export const connection = {
      schema: { safeParse: settings => ({ success: true, data: settings }) },
      connect: ({ label }) => label,
    };
    export function status(_, { connection }) { return connection; }
  `);
  const file = path.join(project, "status #1.cjs");
  writeFileSync(file, 'exports.status = () => "local file";');
  writeFileSync(path.join(project, "toolring.yaml"), JSON.stringify({
    modules: { services: "@demo/services", relative: "./status #1.cjs", absolute: file, disabled: "missing-package" },
    "enabled-modules": ["services", "relative", "absolute"],
    connections: { live: { module: "services", label: "project package" } },
    "allow-unpublished-tools": true, "bash-policy": { default: "allow" },
    tools: [{ name: "status", description: "Published status", call: "services.status", connection: "live" }],
  }));
  const env = { ...process.env, TOOLRING_CONFIG: "", CONFIG2MCP_CONFIG: "" };
  for (const [expected, ...args] of [
    ["valid", "validate"], ["services.status", "inspect"], ["project package", "call", "status"],
    ["project package", "call", "services.status", "--connection", "live"],
    ["local file", "call", "relative.status"], ["local file", "call", "absolute.status"],
  ]) {
    const result = spawnSync(process.execPath, [cli, ...args], { cwd, env, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    assert.ok(result.stdout.includes(expected), result.stdout);
  }
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: [cli, "serve"], cwd, env: { TOOLRING_CONFIG: "", CONFIG2MCP_CONFIG: "" },
  }));
  const catalog = await client.callTool({ name: "toolring_catalog", arguments: { module: "services" } });
  assert.match(textOf(catalog), /services\.status/);
  const stage = await client.callTool({ name: "run_bash", arguments: { script: "services.status --connection live" } });
  assert.equal(textOf(stage), "project package");
});

test("YAML package lookup prefers the project and falls back to npm's configured global root", t => {
  const dir = mkdtempSync(path.join(tmpdir(), "toolring global modules "));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const project = path.join(dir, "project");
  const prefix = path.join(dir, "npm-prefix");
  const root = process.platform === "win32" ? path.join(prefix, "node_modules") : path.join(prefix, "lib", "node_modules");
  const name = "@fixture/global-tool";
  const localPackage = path.join(project, "node_modules", name);
  const globalPackage = path.join(root, name);
  mkdirSync(project);
  mkdirSync(globalPackage, { recursive: true });
  writeFileSync(path.join(globalPackage, "package.json"), '{"exports":{".":{"import":"./entry.mjs"}}}');
  writeFileSync(path.join(globalPackage, "entry.mjs"), 'export const origin = () => "global";');
  const config = path.join(project, "toolring.yaml");
  writeFileSync(config, JSON.stringify({ modules: { demo: name }, "allow-unpublished-tools": true, tools: [] }));
  function call() {
    return spawnSync(process.execPath, [cli, "-f", config, "call", "demo.origin"], {
      cwd: dir, env: { ...process.env, npm_config_prefix: prefix }, encoding: "utf8",
    });
  }
  const global = call();
  assert.equal(global.status, 0, global.stderr);
  assert.equal(global.stdout.trim(), "global");

  mkdirSync(localPackage, { recursive: true });
  writeFileSync(path.join(localPackage, "package.json"), '{"exports":"./local.mjs"}');
  const brokenEntry = call();
  assert.equal(brokenEntry.status, 1);
  assert.match(brokenEntry.stderr, /local\.mjs/);
  writeFileSync(path.join(localPackage, "local.mjs"), 'import "missing-toolring-dependency";');
  const brokenImport = call();
  assert.equal(brokenImport.status, 1);
  assert.match(brokenImport.stderr, /missing-toolring-dependency/);
  writeFileSync(path.join(localPackage, "local.mjs"), 'export const origin = () => "local";');
  const local = call();
  assert.equal(local.status, 0, local.stderr);
  assert.equal(local.stdout.trim(), "local");
});

test("preloads a separately installed npm registry for profiles without modules", { timeout: 20_000 }, async t => {
  const cwd = mkdtempSync(path.join(tmpdir(), "toolring-registry-"));
  const registryDir = path.join(cwd, "install", "node_modules", "@company", "mcp-modules");
  const dependencyDir = path.join(registryDir, "node_modules", "@company", "service-tools");
  const profileDir = path.join(cwd, "profiles");
  const registryPath = path.join(registryDir, "registry.mjs");
  const clients: Client[] = [];
  t.after(async () => {
    await Promise.all(clients.map(client => client.close()));
    rmSync(cwd, { recursive: true, force: true });
  });
  mkdirSync(dependencyDir, { recursive: true });
  mkdirSync(profileDir);
  writeFileSync(registryPath, `
    console.log("registry loaded");
    export default { services: () => import("@company/service-tools") };
  `);
  writeFileSync(path.join(dependencyDir, "package.json"), '{"exports":{"import":"./index.mjs"}}');
  writeFileSync(path.join(dependencyDir, "index.mjs"), `
    import { writeFileSync } from "node:fs";
    writeFileSync(new URL("./loaded.txt", import.meta.url), "loaded");
    export function status({ service }) { return service + ": ready"; }
    export function unpublished() { return "registry result"; }
    export const operationMetadata = {
      unpublished: { description: "Read fixture data", params: [], example: {} },
    };
  `);

  const profile = `allow-unpublished-tools: true
tools:
  - name: app_status
    description: Read app status
    call: services.status
    params:
      - { name: service, required: true }
`;
  writeFileSync(path.join(profileDir, "tools.yaml"), profile);
  writeFileSync(path.join(profileDir, "collision.yaml"), `modules: { services: ./shadow.mjs }\n${profile}`);
  writeFileSync(path.join(registryDir, "collision.mjs"), 'export default { text: () => import("./elsewhere.mjs") };');
  writeFileSync(path.join(registryDir, "bad.mjs"), 'export default { services: "@company/service-tools" };');

  function cliResult(...args: string[]) {
    return spawnSync(process.execPath, [cli, ...args], { cwd: profileDir, encoding: "utf8", timeout: 5000 });
  }
  const validate = cliResult("validate", "tools.yaml", "--registry", registryPath);
  assert.equal(validate.status, 0, validate.stderr);
  assert.equal(validate.stdout.trim(), "✓ valid — 1 tool(s)");
  assert.match(validate.stderr, /registry loaded/);
  const inspect = cliResult(`--registry=${registryPath}`, "inspect", "tools.yaml");
  assert.equal(inspect.status, 0, inspect.stderr);
  assert.match(inspect.stdout, /app_status.*services\.status/);

  for (const [message, ...args] of [
    [/unknown module alias "services"/, "validate", "tools.yaml"],
    [/reserved for a preloaded module/, "validate", "collision.yaml", "--registry", registryPath],
    [/reserved for a built-in module/, "validate", "tools.yaml", "--registry", path.join(registryDir, "collision.mjs")],
    [/loader function/, "validate", "tools.yaml", "--registry", path.join(registryDir, "bad.mjs")],
    [/Cannot load module registry/, "validate", "tools.yaml", "--registry", path.join(registryDir, "missing.mjs")],
    [/requires a file path/, "validate", "tools.yaml", "--registry"],
  ] as const) {
    const result = cliResult(...args);
    assert.ok(result.status && result.status > 0, result.stdout);
    assert.match(result.stderr, message);
  }

  async function connect(...args: string[]) {
    const client = new Client({ name: "registry-test", version: "1" });
    const errors: Error[] = [];
    client.onerror = error => errors.push(error);
    clients.push(client);
    await client.connect(new StdioClientTransport({
      command: process.execPath, args: [cli, "--registry", registryPath, ...args],
      cwd: profileDir, env: { TOOLRING_CONFIG: "tools.yaml" }, stderr: "ignore",
    }));
    return { client, errors };
  }
  const loaded = path.join(dependencyDir, "loaded.txt");
  const dry = await connect("serve", "tools.yaml", "--dry-run");
  const request = { name: "app_status", arguments: { service: "api" } };
  assert.match(textOf(await dry.client.callTool(request)), /\[DRY RUN\].*services\.status/);
  const direct = { name: "toolring_call", arguments: { call: "services.unpublished" } };
  assert.match(textOf(await dry.client.callTool(direct)), /\[DRY RUN\].*services\.unpublished/);
  const live = await connect();
  assert.deepEqual((await live.client.listTools()).tools.map(tool => tool.name).sort(), ["app_status", "toolring_call", "toolring_catalog", "toolring_reload"]);
  const catalog = (args: Record<string, unknown>) => live.client.callTool({ name: "toolring_catalog", arguments: args });
  assert.deepEqual(JSON.parse(textOf(await catalog({}))), { modules: ["json", "services", "text"] });
  assert.ok((await catalog({ module: "./registry.mjs" })).isError);
  assert.throws(() => readFileSync(loaded), { code: "ENOENT" });
  assert.deepEqual(JSON.parse(textOf(await catalog({ module: "services" }))), {
    module: "services", connections: [], operations: [
      { call: "services.status", publishedAs: ["app_status"], usedInSteps: [] },
      { call: "services.unpublished", description: "Read fixture data", params: [], example: {}, publishedAs: [], usedInSteps: [] },
    ],
  });
  assert.ok((await live.client.callTool({ name: "services.unpublished" })).isError);
  assert.equal(textOf(await live.client.callTool(direct)), "registry result");
  assert.equal(textOf(await live.client.callTool(request)), "api: ready");
  assert.equal(readFileSync(loaded, "utf8"), "loaded");
  assert.deepEqual(live.errors, []);
  assert.deepEqual(dry.errors, []);
});

function textOf(result: Record<string, unknown>): string {
  assert.ok(Array.isArray(result.content));
  const first = result.content[0];
  assert.equal(first?.type, "text");
  assert.equal(typeof first.text, "string");
  return first.text;
}
