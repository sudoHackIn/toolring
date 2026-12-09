import { test } from "node:test";
import assert from "node:assert/strict";
import { parseConfig, ConfigError } from "../src/config.js";

const minimal = `
tools:
  - name: echo
    description: Echo a message
    command: echo
    params:
      - name: message
        type: string
        required: true
`;

test("parses a minimal valid config", () => {
  const cfg = parseConfig(minimal);
  assert.equal(cfg.tools.length, 1);
  const tool = cfg.tools[0];
  assert.ok(tool.command !== undefined);
  assert.equal(tool.name, "echo");
  assert.deepEqual(tool.args, []);
  assert.equal(tool.timeoutMs, 30_000);
});

test("applies defaults (timeout, jsonOutput, required)", () => {
  const tool = parseConfig(minimal).tools[0];
  assert.ok(tool.command !== undefined);
  assert.equal(tool.jsonOutput, false);
  assert.equal(tool.includeStderr, false);
  assert.equal(tool.params[0].required, true);
});

test("rejects non-snake_case tool names", () => {
  const bad = minimal.replace("name: echo", "name: Echo Tool");
  assert.throws(() => parseConfig(bad), ConfigError);
});

test("rejects duplicate tool names", () => {
  const dup = `
tools:
  - { name: a, description: x, command: ls }
  - { name: a, description: x, command: ls }
`;
  assert.throws(() => parseConfig(dup), ConfigError);
});

test("rejects boolean param without flag or trueFlag", () => {
  const bad = `
tools:
  - name: t
    description: x
    command: ls
    params:
      - { name: verbose, type: boolean }
`;
  assert.throws(() => parseConfig(bad), ConfigError);
});

test("rejects positional boolean param", () => {
  const bad = `
tools:
  - name: t
    description: x
    command: ls
    params:
      - { name: file, type: boolean, positional: true, trueFlag: "-v" }
`;
  assert.throws(() => parseConfig(bad), ConfigError);
});

test("rejects invalid env var names", () => {
  const bad = `
env:
  "bad-name": "1"
tools:
  - { name: t, description: x, command: ls }
`;
  assert.throws(() => parseConfig(bad), ConfigError);
});

test("rejects malformed YAML", () => {
  assert.throws(() => parseConfig("tools: [unclosed"), ConfigError);
});

test("accepts JSON config too", () => {
  const json = JSON.stringify({
    tools: [{ name: "t", description: "x", command: "ls" }],
  });
  const cfg = parseConfig(json);
  assert.equal(cfg.tools[0].command, "ls");
});

test("enum values are preserved for string params", () => {
  const cfg = parseConfig(`
tools:
  - name: t
    description: x
    command: ls
    params:
      - name: format
        type: string
        enum: [json, table]
`);
  assert.deepEqual(cfg.tools[0].params[0].enum, ["json", "table"]);
});

test("empty tools array is valid (auto-discovery server mode)", () => {
  const cfg = parseConfig("tools: []");
  assert.deepEqual(cfg.tools, []);
});

test("allow-unpublished-tools accepts only a YAML boolean", () => {
  for (const value of ['"true"', '1', 'null']) {
    assert.throws(() => parseConfig(`allow-unpublished-tools: ${value}\ntools: []`), /allow-unpublished-tools/);
  }
});

test("enabled-modules must resolve, including references from tools, steps and connections", () => {
  assert.throws(() => parseConfig("enabled-modules: [missing]\ntools: []"), /enabled-modules.*unknown module alias "missing"/);
  for (const tool of [{ call: "json.format" }, { steps: [{ call: "json.format" }] }]) {
    assert.throws(() => parseConfig(JSON.stringify({
      modules: { json: "./fixture.mjs" }, "enabled-modules": [], tools: [{ name: "format", description: "Format", ...tool }],
    })), /Tool "format".*module "json" is not enabled/);
  }
  assert.throws(() => parseConfig("enabled-modules: []\nconnections: {db: {module: json}}\ntools: []"),
    /connections.db.module.*not enabled/);
});
