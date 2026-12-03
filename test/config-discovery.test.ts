import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("../../bin/toolring.js", import.meta.url));

function run(cwd: string, args: string[], configEnv = "") {
  return spawnSync(process.execPath, [cli, ...args], {
    cwd, encoding: "utf8", timeout: 5000,
    env: { ...process.env, TOOLRING_CONFIG: configEnv, CONFIG2MCP_CONFIG: "" },
  });
}

test("CLI selects the nearest project profile, then honors env and explicit overrides", t => {
  const repo = mkdtempSync(path.join(tmpdir(), "toolring-project-"));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const service = path.join(repo, "service");
  const cwd = path.join(service, "src");
  mkdirSync(cwd, { recursive: true });
  mkdirSync(path.join(repo, ".git"));
  writeFileSync(path.join(repo, "toolring.yaml"), "tools: []");
  assert.match(run(cwd, ["validate"]).stdout, /valid — 0 tool/);

  writeFileSync(path.join(service, "toolring.yaml"), JSON.stringify({
    tools: [{ name: "status", description: "Print status", handler: "./status.mjs",
      params: [{ name: "service" }] }],
  }));
  writeFileSync(path.join(service, "status.mjs"), 'export default ({service}) => service ?? "ready";');
  for (const [args, expected] of [
    [[], "ready"], [["service=api"], "api"], [[' {"service":"web"}'], "web"],
  ] as const) {
    const result = run(cwd, ["call", "status", ...args]);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.trim(), expected);
  }
  const rootProfile = "../../toolring.yaml";
  assert.match(run(cwd, ["validate"], rootProfile).stdout, /valid — 0 tool/);
  assert.match(run(cwd, ["-f", "../toolring.yaml", "inspect"], rootProfile).stdout, /status\.mjs/);
  assert.match(run(cwd, ["-f", rootProfile, "validate"]).stdout, /valid — 0 tool/);
  assert.match(run(cwd, ["-f", "missing.yaml", "validate"]).stderr, /cannot read missing.yaml/);
  writeFileSync(path.join(cwd, "toolring.yaml"), "invalid");
  assert.match(run(cwd, ["validate"]).stderr, /invalid config in toolring.yaml/);
});

test("discovery stops at a nested worktree and only checks cwd outside Git", t => {
  const dir = mkdtempSync(path.join(tmpdir(), "toolring-boundary-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const worktree = path.join(dir, "checkout");
  const cwd = path.join(worktree, "src");
  mkdirSync(cwd, { recursive: true });
  writeFileSync(path.join(dir, "toolring.yaml"), "tools: []");
  assert.match(run(cwd, ["validate"]).stderr, /No toolring.yaml found/);
  assert.match(run(dir, ["validate"]).stdout, /valid — 0 tool/);

  mkdirSync(path.join(dir, ".git"));
  writeFileSync(path.join(worktree, ".git"), "gitdir: ../.git/worktrees/checkout\n");
  assert.match(run(cwd, ["validate"]).stderr, /No toolring.yaml found/);
  writeFileSync(path.join(worktree, "toolring.yaml"), "tools: []");
  assert.match(run(cwd, ["validate"]).stdout, /valid — 0 tool/);
});
