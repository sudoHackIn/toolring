import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../", import.meta.url));
const cli = path.join(root, "bin", "toolring.js");

function call(...args: string[]) {
  return spawnSync(process.execPath, [cli, "call", ...args], {
    cwd: root, encoding: "utf8", timeout: 5000,
    env: { ...process.env, TOOLRING_DEMO_TOKEN: "demo" },
  });
}

test("call runs the published command with its env, defaults and exact string arguments", t => {
  const dir = mkdtempSync(path.join(tmpdir(), "toolring-call-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const config = path.join(dir, "tools.yaml");
  writeFileSync(config, JSON.stringify({
    prefix: "demo", env: { DEMO_ENV: "from config" },
    tools: [{
      name: "echo", description: "Echo inputs", command: process.execPath, cwd: dir,
      args: ["-e", "require('node:fs').writeFileSync('ran', 'yes'); console.log(JSON.stringify([process.env.DEMO_ENV, ...process.argv.slice(1)]))", "--"],
      params: [{ name: "text", positional: true, default: "001" }], jsonOutput: true,
    }, {
      name: "fail", description: "Fail", command: process.execPath,
      args: ["-e", "console.error('command diagnostic'); process.exit(3)"],
    }],
  }));
  const dry = call(config, "demo_echo", "--dry-run");
  assert.equal(dry.status, 0, dry.stderr);
  assert.match(dry.stdout, /DRY RUN.*"001"/s);
  for (const [name, ...input] of [
    ["echo"], ["demo_echo", "missing=value"], ["demo_echo", '{"missing":true}'],
    ["demo_echo", "text=a", "text=b"], ["demo_echo", "--dryrun"],
  ]) {
    const invalid = call(config, name, ...input);
    assert.ok(invalid.status !== null && invalid.status !== 0);
    assert.equal(invalid.stdout, "");
    assert.ok(invalid.stderr);
  }
  assert.equal(existsSync(path.join(dir, "ran")), false);
  for (const [expected, ...input] of [
    ["001"], ["", "text="], ["--flag=a b", "text=--flag=a b"],
  ]) {
    const result = call(config, "demo_echo", ...input);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), ["from config", expected]);
  }
  const failed = call(config, "demo_fail");
  assert.equal(failed.status, 1);
  assert.equal(failed.stdout, "");
  assert.match(failed.stderr, /exit code: 3[\s\S]*command diagnostic/);
});

test("call validates typed input and flushes the result even when the handler holds a timer", t => {
  const dir = mkdtempSync(path.join(tmpdir(), "toolring-call-handler-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const config = path.join(dir, "tools.yaml");
  writeFileSync(config, JSON.stringify({ tools: [{
    name: "summarize", description: "Summarize inputs", handler: "./handler.mjs",
    params: [
      { name: "count", type: "number", required: true },
      { name: "verbose", type: "boolean", default: true },
      { name: "mode", enum: ["brief", "full"], default: "brief" },
    ],
  }] }));
  writeFileSync(path.join(dir, "handler.mjs"), `
    console.log("loaded handler");
    export default function(args) {
      setInterval(() => {}, 60000);
      return { ...args, payload: "x".repeat(50000) };
    }
  `);
  for (const input of [["count=-2.5", "verbose=false"], ['{"count":-2.5,"verbose":false}']]) {
    const result = call(config, "summarize", ...input);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), { count: -2.5, verbose: false, mode: "brief", payload: "x".repeat(50000) });
    assert.match(result.stderr, /loaded handler/);
  }
  for (const input of [
    [], ["count="], ["count=NaN"], ["count=2", "verbose=no"], ["count=2", "mode=unknown"],
    ['{"count":"2"}'], ["{"], ["{}", "count=1"],
  ]) {
    const invalid = call(config, "summarize", ...input);
    assert.equal(invalid.status, 1);
    assert.equal(invalid.stdout, "");
    assert.ok(invalid.stderr);
    assert.doesNotMatch(invalid.stderr, /loaded handler/);
  }
});

test("call resolves sequences, connections and externally registered module calls", () => {
  const sequence = call("examples/steps.yaml", "refresh_status", "service=worker");
  assert.equal(sequence.status, 0, sequence.stderr);
  assert.deepEqual(JSON.parse(sequence.stdout), { service: "worker", status: "ready" });

  const connected = call("examples/connections.yaml", "service_status", "service=api");
  assert.equal(connected.status, 0, connected.stderr);
  assert.equal(JSON.parse(connected.stdout).endpoint, "https://status.company.example");

  const registered = call("examples/preloaded.yaml", "service_status", "service=api", "--registry", "examples/registry.mjs");
  assert.equal(registered.status, 0, registered.stderr);
  assert.equal(registered.stdout.trim(), "api: ready");
});

test("inspect warns about dormant rules and direct CLI calls enforce enabled modules and policies", t => {
  const dir = mkdtempSync(path.join(tmpdir(), "toolring-modules-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const config = path.join(dir, "toolring.yaml");
  const profile = {
    "enabled-modules": ["services"],
    "allow-unpublished-tools": true,
    modules: { services: path.join(root, "examples/tools/demo-service.mjs") },
    connections: { read: { module: "services", url: "https://demo.example", tokenEnv: "TOOLRING_DEMO_TOKEN" } },
    "call-policy": { default: "deny", rules: [
      { call: "services.status", connection: "read", action: "allow", when: { service: "api" } },
      { call: "postgres.*", action: "allow" },
    ] },
    "bash-policy": { rules: [{ command: "postgres.describe_objects", action: "allow" }] },
    tools: [],
  };
  writeFileSync(config, JSON.stringify(profile));
  const inspect = spawnSync(process.execPath, [cli, "inspect", config], { encoding: "utf8" });
  assert.equal(inspect.status, 0, inspect.stderr);
  assert.equal(inspect.stdout, "");
  assert.match(inspect.stderr, /warning: call-policy.rules\[1\].*postgres/);
  assert.match(inspect.stderr, /warning: bash-policy.rules\[0\].*postgres.describe_objects/);
  const allowed = call(config, "services.status", "--connection", "read", "service=api");
  assert.equal(allowed.status, 0, allowed.stderr);
  assert.equal(JSON.parse(allowed.stdout).endpoint, "https://demo.example");
  for (const [message, ...args] of [
    [/policy denied/, "services.status", "--connection=read", '{"service":"other"}'],
    [/policy denied/, "services.status", "service=api"],
    [/not enabled/, "postgres.describe_objects"],
    [/not enabled/, "json.format", "text={}"],
  ] as const) {
    const denied = call(config, ...args);
    assert.equal(denied.status, 1);
    assert.equal(denied.stdout, "");
    assert.match(denied.stderr, message);
  }
  writeFileSync(config, JSON.stringify({ ...profile, "allow-unpublished-tools": false }));
  assert.match(call(config, "services.status", "--connection", "read", "service=api").stderr, /allow-unpublished-tools/);
});

test("call streams exact bytes before the producer finishes and cancels on a closed pipe", async t => {
  const dir = mkdtempSync(path.join(tmpdir(), "toolring-call-stream-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const config = path.join(dir, "tools.yaml");
  writeFileSync(config, JSON.stringify({ tools: [{
    name: "logs", description: "Stream logs", handler: "./logs.mjs", params: [{ name: "mode" }],
  }] }));
  writeFileSync(path.join(dir, "logs.mjs"), `
    import { once } from "node:events";
    import { writeFileSync } from "node:fs";
    export default async function* ({mode}, {signal}) {
      if (mode === "empty") return;
      try {
        yield "ready\\n";
        if (mode === "fail") throw new Error("lost source");
        await once(process.stdin, "data", {signal});
        do {
          yield new Uint8Array(300 * 1024).fill(255);
        } while (mode === "tail");
      } finally {
        if (signal.aborted) writeFileSync(new URL("./cancelled", import.meta.url), "yes");
      }
    }
  `);
  for (const mode of ["finite", "tail"]) {
    const child = spawn(process.execPath, [cli, "call", config, "logs", `mode=${mode}`], { timeout: 5000 });
    t.after(() => child.kill());
    const done = once(child, "close");
    const chunks: Buffer[] = [];
    const diagnostics: Buffer[] = [];
    child.stderr.on("data", chunk => diagnostics.push(chunk));
    child.stdout.on("data", chunk => {
      chunks.push(chunk);
      if (chunks.length === 1) {
        if (mode === "tail") child.stdout.destroy();
        child.stdin.end("continue");
      }
    });
    const [code] = await done;
    assert.equal(code, 0, Buffer.concat(diagnostics).toString());
    assert.equal(Buffer.concat(diagnostics).length, 0);
    assert.deepEqual(Buffer.concat(chunks), mode === "finite"
      ? Buffer.concat([Buffer.from("ready\n"), Buffer.alloc(300 * 1024, 255)])
      : Buffer.from("ready\n"));
  }
  assert.equal(readFileSync(path.join(dir, "cancelled"), "utf8"), "yes");
  const empty = call(config, "logs", "mode=empty");
  assert.equal(empty.status, 0, empty.stderr);
  assert.equal(empty.stdout, "");
  const failed = call(config, "logs", "mode=fail");
  assert.equal(failed.status, 1);
  assert.equal(failed.stdout, "ready\n");
  assert.match(failed.stderr, /lost source/);
});
