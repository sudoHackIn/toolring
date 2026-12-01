import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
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
