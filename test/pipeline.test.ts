import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { readFile, writeFile, mkdtemp, realpath, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ElicitRequestSchema, type ElicitResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { parseConfig } from "../src/config.js";
import { parsePipeline } from "../src/pipeline-parser.js";
import { parseToolTokens, pipeToolOutput } from "../src/pipeline-io.js";
import { createServer } from "../src/server.js";

test("parse literal argv, including quotes, empty words, escaped whitespace and continued lines", () => {
  assert.deepEqual(parsePipeline("jq -r '.items[] | .name' | c a''b \"\" a\\ b 'x;y' a\\|b"), [
    { command: "jq", argv: ["-r", ".items[] | .name"] }, { command: "c", argv: ["ab", "", "a b", "x;y", "a|b"] },
  ]);
  assert.deepEqual(parsePipeline('c "a\\qb" \\\n d')[0].argv, ["a\\qb", "d"]);
  for (const script of ["", "| c", "c | ", "c || d", "c && d", "; c", "c;; d", "c; | d", "c | ; d", "c > out", 'c "$var"',
    "c *.txt", "c `x`", "c 'open", 'c "open', "c \\", "c\nd", "/bin/c", "A=x cmd", "c \0"]) {
    assert.throws(() => parsePipeline(script), Error, script);
  }
});

test("command substitution parses only argument expressions and shares the stage limit", () => {
  for (const script of ["$(c) arg", 'c "$( )"', "c $(x", "c $(x;; y)", "c $(x > y)", "c $(x && y)", "c `x`"]) {
    assert.throws(() => parsePipeline(script), Error, script);
  }
  assert.throws(() => parsePipeline("c $(".repeat(32) + "c" + ")".repeat(32)), /32 stages/);
  assert.deepEqual(parsePipeline("c '$(literal)' \"$VAR\"", { VAR: "$(literal)" })[0].argv, ["$(literal)", "$(literal)"]);
});

const profile = {
  "bash-policy": { default: "deny", rules: [
    { command: "printf", action: "allow" }, { command: "tr", argv: ["a-z", "A-Z"], action: "allow" },
    { command: "build_job", action: "allow" }, { command: "tap", action: "allow" },
    { command: "approve", action: "confirm" },
  ], stdin: { build_job: "name" } },
  tools: [
    { name: "tap", description: "Test source", call: "demo.tap" },
    { name: "build_job", description: "Record one job", call: "demo.build", params: [{ name: "name", required: true }] },
    { name: "approve", description: "Record approval", call: "demo.tap" },
  ],
  "call-policy": { scope: "all", default: "allow", rules: [
    { call: "demo.build", action: "deny", when: { name: "private" } },
  ] },
};

async function fixture(t: TestContext, config = JSON.stringify(profile), options = {}) {
  const calls: string[] = [];
  const registry = new Map([["demo", async () => ({
    connection: {
      schema: z.object({ label: z.string() }).strict(),
      connect({ label }: { label: string }) { calls.push("connect"); return label; },
    },
    tap() { calls.push("tap"); return "published job"; },
    async *lines() { yield "streamed\n"; },
    build({ name }: { name: string }) { calls.push(name); return name; },
    mark({ name }: { name: string }) { calls.push(`mark: ${name}`); return `[${name}]`; },
    bound(args: Record<string, unknown>, { connection }: { connection: string }) { return { ...args, connection }; },
    details(args: Record<string, unknown>) { calls.push("details"); return { padding: "x".repeat(70_000), args }; },
  })]]);
  const server = await createServer(parseConfig(config, registry), { registry, ...options });
  const client = new Client({ name: "test", version: "1" }, { capabilities: { elicitation: { form: {} } } });
  let response: ElicitResult = { action: "decline" };
  const prompts: string[] = [];
  client.setRequestHandler(ElicitRequestSchema, ({ params }) => { prompts.push(params.message); return response; });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  await client.connect(b);
  t.after(() => client.close());
  const run = (script: string, vars?: Record<string, string>) => client.callTool({ name: "run_bash", arguments: { script, vars } });
  return { calls, prompts, client, run, accept() { response = { action: "accept", content: { approve: true } }; } };
}

test("all static stages, argv rules and published tool policies are checked before the first side effect", async t => {
  const { calls, run } = await fixture(t);
  for (const script of ["tap | tr a-z bad", "tap | missing", "tap | toolring_call", "tap | run_bash", "tap ; missing"]) {
    assert.ok((await run(script)).isError, script);
  }
  const deniedProfile = { ...profile, "call-policy": {
    scope: "all", default: "allow", rules: [{ call: "demo.build", action: "deny" }],
  } };
  const other = await fixture(t, JSON.stringify(deniedProfile));
  assert.ok((await other.run("tap | build_job")).isError);
  assert.deepEqual(other.calls, []);
  assert.deepEqual(calls, []);
});

test("semicolon lists preflight later pipelines and keep each pipeline's stdin separate", async t => {
  const { client, run, calls, prompts } = await fixture(t);
  for (const script of ["tap; build_job --name @stdin", 'tap; build_job --name "$(missing)"', "tap; approve; missing"]) {
    assert.ok((await run(script)).isError, script);
  }
  const preview = await client.callTool({ name: "run_bash", arguments: { script: "tap; approve", dryRun: true } });
  const { stages } = preview.structuredContent as { stages: { command: string; separatorBefore?: string }[] };
  assert.deepEqual(stages.map(s => [s.separatorBefore, s.command]), [[undefined, "tap"], [";", "approve"]]);
  assert.deepEqual(calls, []);
  assert.deepEqual(prompts, []);
  assert.ok((await run("tap; approve")).isError);
  assert.deepEqual(calls, []);
  const result = await run('build_job --name "a;b"; build_job --name c\\;d;');
  assert.deepEqual(result.content, [{ type: "text", text: "a;bc;d" }]);
  assert.deepEqual(calls, ["a;b", "c;d"]);
  assert.throws(() => parsePipeline("tap;".repeat(33)), /32 stages/);
});

test("semicolons join pipeline outputs in order, including inside substitutions", { skip: process.platform === "win32" }, async t => {
  const { run } = await fixture(t);
  for (const [script, expected] of [
    ['printf a | tr a-z A-Z; printf b | tr a-z A-Z', "AB"],
    ['printf X; tr a-z A-Z', "X"],
    ['printf %s "$(printf a; printf b;)"; printf c', "abc"],
  ]) assert.deepEqual((await run(script)).content, [{ type: "text", text: expected }], script);
});

test("semicolon lists continue after process exit but stop on denied resolved arguments", { skip: process.platform === "win32" }, async t => {
  const { calls, run } = await fixture(t, JSON.stringify({ ...profile, "bash-policy": { "allowed-commands": ["false", "printf"] } }));
  const ok = await run('false; printf ok');
  assert.ok(!ok.isError);
  assert.deepEqual(ok.content, [{ type: "text", text: "ok" }]);
  assert.deepEqual((await run('printf %s "$(false; printf inner)"')).content, [{ type: "text", text: "inner" }]);
  const lastFailed = await run("printf before; false");
  assert.ok(lastFailed.isError);
  assert.match(JSON.stringify(lastFailed.content), /exited with 1.*before/);
  assert.ok((await run('build_job --name "$(printf private)"; tap')).isError);
  assert.deepEqual(calls, []);
});

test("stopOnError controls semicolon sequences per call, including in substitutions", { skip: process.platform === "win32" }, async t => {
  const { client, calls } = await fixture(t, JSON.stringify({ ...profile, "bash-policy": { "allowed-commands": ["false", "cat", "printf"] } }));
  const run = (script: string, stopOnError: boolean) => client.callTool({ name: "run_bash", arguments: { script, stopOnError } });
  for (const script of ["printf before; false | cat; tap", 'build_job --name "$(false; tap)"; tap']) {
    const failed = await run(script, true);
    assert.ok(failed.isError);
    assert.match(JSON.stringify(failed.content), /exited with 1/);
  }
  assert.deepEqual(calls, []);
  assert.deepEqual((await run("false; tap", false)).content, [{ type: "text", text: "published job" }]);
  assert.deepEqual((await run("printf ok; tap", true)).content, [{ type: "text", text: "okpublished job" }]);
  assert.deepEqual(calls, ["tap", "tap"]);
});

test("assignments bind once per request and keep substitution scopes and argument boundaries", async t => {
  const { run, calls } = await fixture(t);
  const script = 'X=$(tap); Y="$X; literal"; build_job --name "$Y"; build_job --name "$(X=inner; build_job --name "$X")"; build_job --name "$X"';
  assert.deepEqual((await run(script)).content, [{ type: "text", text: "published job; literalinnerpublished job" }]);
  assert.deepEqual(calls, ["tap", "published job; literal", "inner", "inner", "published job"]);
  assert.ok((await run('build_job --name "$X"')).isError);
  assert.ok((await run('X=$(missing); build_job --name "$X"')).isError);
  assert.ok((await run('X=private; build_job --name "$X"')).isError);
  assert.ok((await run('X=$(build_job --name private); tap')).isError);
  assert.equal(calls.length, 5);
});

test("cd uses the shell's resulting directory and isolates nested and concurrent requests", { skip: process.platform === "win32" }, async t => {
  const root = await mkdtemp(join(tmpdir(), "pipeline cwd "));
  t.after(() => rm(root, { recursive: true, force: true }));
  const physical = await mkdtemp(join(root, "physical "));
  const link = join(root, "logical");
  await symlink(physical, link);
  await writeFile(join(physical, "value"), "from cwd");
  for (const shell of ["bash", "/bin/sh"]) {
    const { run, client } = await fixture(t, JSON.stringify({ ...profile, "bash-policy": { shell, "allowed-commands": ["cd", "cat", "printf", "false"] } }));
    const vars = { DIR: link };
    const script = 'cd "$DIR"; X=$(cat value); printf "%s|%s|%s" "$X" "$(cd ..; printf %s "$PWD")" "$PWD"';
    const [inside, outside] = await Promise.all([run(script, vars), run('printf %s "$PWD"')]);
    assert.deepEqual(inside.content, [{ type: "text", text: "from cwd|" + root + "|" + link }]);
    assert.deepEqual(outside.content, [{ type: "text", text: process.cwd() }]);
    assert.deepEqual((await run('cd -P "$DIR"; printf %s "$PWD"', vars)).content, [{ type: "text", text: await realpath(physical) }]);
    assert.deepEqual((await run('cd "$DIR" | printf x; printf %s "$PWD"', vars)).content, [{ type: "text", text: "x" + process.cwd() }]);
    assert.deepEqual((await run('cd "$DIR"; cd missing; printf %s "$PWD"', vars)).content, [{ type: "text", text: link }]);
    const restored = await run('cd "$DIR"; cd -; printf %s "$PWD"', vars);
    assert.deepEqual(restored.content, [{ type: "text", text: process.cwd() + "\n" + process.cwd() }]);
    const preview = await client.callTool({ name: "run_bash", arguments: { script: 'cd /missing; printf %s "$PWD"', dryRun: true } });
    assert.ok(!preview.isError);
    const strict = await client.callTool({ name: "run_bash", arguments: { script: "cd /missing; tap", stopOnError: true } });
    assert.ok(strict.isError);
    assert.deepEqual((await run('X=$(false); printf "<%s>" "$X"')).content, [{ type: "text", text: "<>" }]);
    assert.ok((await run('X=$(printf private); build_job --name "$X"')).isError);
  }
  const denied = await fixture(t);
  assert.ok((await denied.run('tap; cd "$DIR"', { DIR: link })).isError);
  assert.deepEqual(denied.calls, []);
  const guarded = await fixture(t, JSON.stringify({ ...profile, "bash-policy": { rules: [
    { command: "cd", action: "allow" }, { command: "cat", action: "confirm" },
  ] } }));
  assert.ok((await guarded.run('cd "$DIR"; cat value', { DIR: link })).isError);
  assert.equal(guarded.prompts.length, 1);
  assert.ok(guarded.prompts[0].includes(await realpath(physical)));
});

test("an explicit command denial vetoes the whole request in every position before confirmation", async t => {
  const cfg = structuredClone(profile);
  cfg["bash-policy"].default = "allow";
  cfg["bash-policy"].rules.push(
    { command: "blocked", argv: ["safe"], action: "allow" },
    { command: "blocked", action: "deny" },
  );
  const { run, calls, prompts } = await fixture(t, JSON.stringify(cfg));
  for (const script of ["blocked safe | tap", "tap | blocked safe | approve", "tap | approve | blocked safe"]) {
    const result = await run(script);
    assert.ok(result.isError);
    assert.match(JSON.stringify(result.content), /Pipeline denied at stage \d+ \(blocked\)/);
  }
  assert.deepEqual(calls, []);
  assert.deepEqual(prompts, []);
});

test("argument variables resolve before policy matching and stay literal through execution", async t => {
  const { run, calls } = await fixture(t);
  for (const [script, vars] of [
    ['tap | tr a-z "$TO"', { TO: "0-9" }],
    ['tap | tr a-z "$HOME"', {}],
    ['tap | "$CMD"', { CMD: "build_job" }],
  ] as const) {
    assert.ok((await run(script, { ...vars } as Record<string, string>)).isError);
  }
  assert.deepEqual(calls, []);
  const value = 'job | next; "$HOME"';
  const args = { JOB: value };
  const result = await run('build_job --name="${JOB}"', args);
  assert.deepEqual(result.content, [{ type: "text", text: value }]);
  assert.ok((await run('build_job --name $JOB', args)).isError);
  assert.deepEqual(calls, [value]);
});

test("process receives the exact variable value checked by the policy", { skip: process.platform === "win32" }, async t => {
  const cfg = structuredClone(profile);
  cfg["bash-policy"].rules = [{ command: "printf", argv: ["%s", "a | b"], action: "allow" }];
  const { run } = await fixture(t, JSON.stringify(cfg));
  assert.deepEqual((await run('printf %s "$V"', { V: "a | b" })).content, [{ type: "text", text: "a | b" }]);
  assert.ok((await run('printf %s "$V"', { V: "other" })).isError);
  assert.ok((await run("printf %s '$V'", { V: "a | b" })).isError);
});

test("substitution captures one literal argument, trims final LF and isolates stdin", { skip: process.platform === "win32" }, async t => {
  const { run } = await fixture(t, JSON.stringify({
    ...profile, "bash-policy": { shell: "/bin/sh", "allowed-commands": ["printf", "cat", "grep"] },
    tools: [...profile.tools, { name: "lines", description: "Stream text", call: "demo.lines" }],
  }));
  const literal = 'one\ntwo; "$(unexpanded)" | *';
  const result = await run('build_job --name=pre"$(printf \'%s\\n\\n\' "$VALUE" | cat)"-$(printf end)', { VALUE: literal });
  assert.deepEqual(result.content, [{ type: "text", text: "pre" + literal + "-end" }]);
  const external = await run('printf %s "$(printf %s "$VALUE")"', { VALUE: literal });
  assert.deepEqual(external.content, [{ type: "text", text: literal }]);
  for (const [script, expected] of [
    ['printf "<%s>" "$(printf \'\')"', "<>"],
    ['printf %s "$(printf %s "$(lines)")"', "streamed"],
    ['printf "hello world" | grep "$(printf %s world)"', "hello world\n"],
    ['printf pipe | printf "%s:%s" @stdin "$(cat)"', "pipe:"],
    ['build_job --name "$(printf %s --literal)"', "--literal"],
  ]) assert.deepEqual((await run(script)).content, [{ type: "text", text: expected }], script);
  for (const script of ["printf %s $(tap)", 'printf %s "$(printf \'\\0\')"', 'printf %s "$(printf \'\\377\')"']) {
    assert.ok((await run(script)).isError, script);
  }
});

test("both command list spellings govern external stages inside and outside substitutions", async t => {
  for (const key of ["allowed-commands", "external-commands"]) {
    const { run } = await fixture(t, JSON.stringify({ ...profile, "bash-policy": { [key]: ["ls"] } }), { dryRun: true });
    assert.ok(!(await run('build_job --name "$(ls)"')).isError);
    for (const script of ["cat", 'build_job --name "$(cat)"']) {
      const result = await run(script);
      assert.ok(result.isError);
      assert.match(JSON.stringify(result.structuredContent), new RegExp(key));
    }
    const empty = await fixture(t, JSON.stringify({ ...profile, "bash-policy": { [key]: [] } }), { dryRun: true });
    assert.ok((await empty.run('build_job --name "$(ls)"')).isError);
    assert.ok(!(await empty.run("tap")).isError);
  }
  assert.throws(() => parseConfig('tools: []\nbash-policy: {allowed-commands: [], external-commands: [ls]}'),
    /only one.*allowed-commands.*external-commands/);
});

test("preflight covers every substitution and dry-run never invokes or confirms one", async t => {
  const { client, run, calls, prompts } = await fixture(t);
  for (const script of [
    'tap | printf %s "$(missing)"', 'printf %s "$(tap)" "$(missing)"', 'missing "$(tap)"',
    'printf %s "$(toolring_call)"', 'build_job --field="$(tap)" --name ok',
  ]) assert.ok((await run(script)).isError, script);
  const preview = await client.callTool({ name: "run_bash", arguments: { script: 'build_job --name "$(approve)"', dryRun: true } });
  const { stages } = preview.structuredContent as { stages: { command: string; action: string; argv: string[] }[] };
  assert.deepEqual(stages.map(s => [s.command, s.action]), [["approve", "confirm"], ["build_job", "pending"]]);
  assert.match(stages[1].argv[0], /approve/);
  assert.deepEqual(prompts, []);
  assert.ok((await run('build_job --name "$(approve)"')).isError);
  assert.equal(prompts.length, 1);
  assert.deepEqual(calls, []);
});

test("computed arguments are checked against exact argv and call policies before approval", { skip: process.platform === "win32" }, async t => {
  const { run, prompts, accept } = await fixture(t, JSON.stringify({
    ...profile, "bash-policy": { rules: [
      { command: "tap", action: "allow" }, { command: "printf", argv: ["-"], action: "allow" },
      { command: "printf", argv: ["%s%s", "-", "published job"], action: "confirm" },
      { command: "build_job", action: "allow" },
    ] },
  }));
  const script = 'printf %s%s $(printf -) "$(tap)"';
  assert.ok((await run(script)).isError);
  assert.match(prompts[0], /published job/);
  accept();
  assert.deepEqual((await run(script)).content, [{ type: "text", text: "-published job" }]);
  assert.ok((await run('printf %s%s $(printf -) wrong"$(tap)"')).isError);
  assert.equal(prompts.length, 2);
  const restricted = await fixture(t);
  assert.ok((await restricted.run('build_job --name "$(printf private)"')).isError);
  assert.ok((await restricted.run('build_job --name "$(missing)"')).isError);
  assert.deepEqual(restricted.calls, []);
});

test("failed or oversized substitutions stop before invoking the receiver", async t => {
  const { run, calls } = await fixture(t, JSON.stringify({
    ...profile, "bash-policy": { "allowed-commands": [] },
    tools: [...profile.tools, { name: "details", description: "Large result", call: "demo.details" }],
  }));
  const expression = "$(details --field padding)";
  const tooLarge = await run('build_job --name "' + expression.repeat(4) + '"');
  assert.ok(tooLarge.isError);
  assert.match(JSON.stringify(tooLarge.content), /256 KiB/);
  const failed = await run('build_job --name "$(details --field missing)"');
  assert.ok(failed.isError);
  assert.match(JSON.stringify(failed.content), /Missing output field/);
  assert.deepEqual(calls, Array(5).fill("details"));
});

test("a profile can run external stages through a POSIX shell without Bash on PATH", { skip: process.platform === "win32" }, async t => {
  const dir = await mkdtemp(join(tmpdir(), "pipeline shell "));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const shell = join(dir, "custom sh");
  await symlink("/bin/sh", shell);
  await symlink("/bin/cat", join(dir, "cat"));
  for (const command of ["printf", "grep", "false"]) await symlink("/usr/bin/" + command, join(dir, command));
  const { run } = await fixture(t, JSON.stringify({
    "bash-policy": { shell, "allowed-commands": ["printf", "grep", "cat", "false"] },
    tools: [{ name: "lines", description: "Stream text", call: "demo.lines" }],
  }), { env: { PATH: dir } });
  const value = "a | b; $(literal)";
  assert.deepEqual((await run('printf %s "$VALUE" | cat', { VALUE: value })).content, [{ type: "text", text: value }]);
  assert.deepEqual((await run("lines | grep streamed | cat")).content, [{ type: "text", text: "streamed\n" }]);
  assert.deepEqual((await run("printf x | grep missing | cat")).content, [{ type: "text", text: "" }]);
  const failure = await run("false | cat");
  assert.ok(failure.isError);
  assert.match(JSON.stringify(failure.content), /exited with 1/);
});

test("real Bash pipes stream between processes and across published tool boundaries", { skip: process.platform === "win32" }, async t => {
  const { run, calls } = await fixture(t);
  const success = await run("tap | tr a-z A-Z | build_job | tr a-z A-Z");
  assert.ok(!success.isError, JSON.stringify(success.content));
  assert.deepEqual(success.content, [{ type: "text", text: "PUBLISHED JOB" }]);
  assert.deepEqual(calls, ["tap", "PUBLISHED JOB"]);
  const literal = await run("printf '%s' 'literal | $(unused) ; `untouched`'");
  assert.deepEqual(literal.content, [{ type: "text", text: "literal | $(unused) ; `untouched`" }]);
  for (const script of ["printf private | build_job", "printf 'a\\nb\\n' | build_job", "printf '' | build_job"]) {
    assert.ok((await run(script)).isError);
  }
  assert.deepEqual(calls, ["tap", "PUBLISHED JOB"]);
});

test("three Bash groups hand their output to MCP tools at the start, middle and end", { skip: process.platform === "win32" }, async t => {
  const cfg = structuredClone(profile);
  cfg.tools.push({ name: "mark", description: "Wrap the received name in brackets", call: "demo.mark",
    params: [{ name: "name", required: true }] });
  const policy = { ...cfg["bash-policy"], stdin: { ...cfg["bash-policy"].stdin, mark: "name" } };
  policy.rules.push({ command: "mark", action: "allow" },
    ...[[" ", "_"], ["A-Z", "a-z"], ["_", "-"]].map(argv => ({ command: "tr", argv, action: "allow" })));
  const { run, calls } = await fixture(t, JSON.stringify({ ...cfg, "bash-policy": policy }));
  const result = await run("tap | tr a-z A-Z | tr ' ' _ | mark | tr A-Z a-z | mark | tr _ - | build_job");
  assert.ok(!result.isError, JSON.stringify(result.content));
  assert.deepEqual(calls, ["tap", "mark: PUBLISHED_JOB", "mark: [published_job]", "[[published-job]]"]);
  assert.deepEqual(result.content, [{ type: "text", text: "[[published-job]]" }]);
});

test("grep with no matches preserves stdout and succeeds without masking pipeline failures", { skip: process.platform === "win32" }, async t => {
  const cfg = structuredClone(profile);
  cfg["bash-policy"].rules.push(
    { command: "grep", action: "allow" },
    { command: "false", action: "allow" },
  );
  const { run } = await fixture(t, JSON.stringify(cfg));
  const empty = await run("tap | grep missing");
  assert.ok(!empty.isError);
  assert.deepEqual(empty.content, [{ type: "text", text: "" }]);
  const count = await run("printf 'job\\n' | grep -c missing | tr a-z A-Z");
  assert.ok(!count.isError);
  assert.deepEqual(count.content, [{ type: "text", text: "0\n" }]);
  assert.ok((await run("false | grep missing")).isError);
  assert.ok((await run("printf 'job\\n' | grep '['")).isError);
});

test("large pipes stream through resolved arguments from external and published commands", { skip: process.platform === "win32" }, async t => {
  const dir = await mkdtemp(join(tmpdir(), "large pipe "));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "jobs");
  await writeFile(file, "published job\n".repeat(100_000));
  for (const shell of ["bash", "/bin/sh"]) {
    const { run, calls } = await fixture(t, JSON.stringify({
      ...profile,
      "bash-policy": { shell, "allowed-commands": ["cat", "grep", "printf", "wc", "false"] },
      tools: [...profile.tools, { name: "read_jobs", description: "Read job names", command: "cat", cwd: dir, args: ["jobs"] }],
    }));
    for (const source of ['cat "$FILE"', "read_jobs"]) {
      const result = await run(source + ' | grep "$(tap)" | wc "$(printf %s -l)"', { FILE: file });
      assert.ok(!result.isError, JSON.stringify(result.content));
      assert.equal((result.content as { text: string }[])[0].text.trim(), "100000");
    }
    assert.deepEqual(calls, ["tap", "tap"]);
    assert.ok((await run('false | grep "$(printf missing)"')).isError);
    assert.ok((await run("read_jobs | cat")).isError); // Captured final output still has a limit.
  }
});

test("a rejected downstream argument prevents either kind of producer from starting", { skip: process.platform === "win32" }, async t => {
  const dir = await mkdtemp(join(tmpdir(), "pipe approval "));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const marker = join(dir, "started");
  const { run, prompts } = await fixture(t, JSON.stringify({
    "bash-policy": { default: "deny", rules: [
      { command: "touch", action: "allow" }, { command: "mark", action: "allow" }, { command: "printf", action: "allow" },
      { command: "grep", argv: ["ask"], action: "confirm" },
    ] },
    tools: [{ name: "mark", description: "Record invocation", command: "touch", args: [marker] }],
  }));
  for (const source of ['touch "$MARKER"', "mark"]) {
    for (const value of ["denied", "ask"]) {
      const result = await run(source + ' | grep "$(printf %s "$VALUE")"', { MARKER: marker, VALUE: value });
      assert.ok(result.isError);
      await assert.rejects(readFile(marker), { code: "ENOENT" });
    }
  }
  assert.equal(prompts.length, 2);
});

test("streaming a published command preserves bytes, producer failures and early reader shutdown", { skip: process.platform === "win32", timeout: 8_000 }, async t => {
  const tools = [
    { name: "binary", args: ["-e", "process.stdout.write(Buffer.from([255, 0, 128]))"] },
    { name: "broken", args: ["-e", "process.stdout.write('data'); process.stderr.write('bad source'); process.exitCode = 7"] },
    { name: "follow", args: ["-e", "process.stdout.write('first\\n'); setInterval(() => {}, 1000)"] },
    { name: "slow", timeoutMs: 300, args: ["-e", "setInterval(() => {}, 1000)"] },
  ].map(tool => ({ ...tool, description: tool.name, command: process.execPath }));
  const { run } = await fixture(t, JSON.stringify({ tools, "bash-policy": { "allowed-commands": ["od", "cat", "head", "false"] } }));
  const binary = await run("binary | od -An -tx1");
  assert.ok(!binary.isError);
  assert.deepEqual((binary.content as { text: string }[])[0].text.trim().split(/\s+/), ["ff", "00", "80"]);
  const failed = await run("broken | cat");
  assert.ok(failed.isError);
  assert.match(JSON.stringify(failed.content), /exit code: 7.*bad source/);
  const timeout = await run("slow | cat");
  assert.ok(timeout.isError);
  assert.match(JSON.stringify(timeout.content), /timed out/);
  assert.deepEqual((await run("follow | head -n 1")).content, [{ type: "text", text: "first\n" }]);
  assert.ok((await run("follow | false")).isError);
});

test("published grep tools treat no matches as success in direct calls and strict pipelines", { skip: process.platform === "win32" }, async t => {
  const { client, run } = await fixture(t, JSON.stringify({
    "bash-policy": { "allowed-commands": ["cat", "printf"] },
    tools: [
      { name: "search", description: "Search an empty file", command: "grep", args: ["-e", "needle", "/dev/null"] },
      { name: "count", description: "Count matches", command: "/usr/bin/grep", args: ["-c", "needle", "/dev/null"] },
      { name: "bad_pattern", description: "Run an invalid search", command: "grep", args: ["[", "/dev/null"] },
    ],
  }));
  const count = await client.callTool({ name: "count", arguments: {} });
  assert.ok(!count.isError);
  assert.deepEqual(count.content, [{ type: "text", text: "0\n" }]);
  const empty = await run("search | cat");
  assert.ok(!empty.isError);
  assert.deepEqual(empty.content, [{ type: "text", text: "" }]);
  const strict = await client.callTool({ name: "run_bash", arguments: { script: "search; printf done", stopOnError: true } });
  assert.ok(!strict.isError);
  assert.deepEqual(strict.content, [{ type: "text", text: "done" }]);
  assert.ok((await run("bad_pattern | cat")).isError);
});

test("confirm the request before execution, and expose decisions in dry-run", async t => {
  const { run, accept, prompts, calls } = await fixture(t);
  assert.ok((await run("approve | tap")).isError);
  assert.deepEqual(calls, []);
  assert.match(prompts[0], /approve/);
  accept();
  assert.ok(!(await run("approve")).isError);
  assert.deepEqual(calls, ["tap"]);
  const dry = await fixture(t, JSON.stringify(profile), { dryRun: true });
  const result = await dry.run("approve");
  assert.match(JSON.stringify(result.content), /DRY RUN/);
  assert.deepEqual(dry.prompts, []);
  assert.deepEqual(dry.calls, []);
});

test("resolve tool stdin before eliciting approval and never prompt for denied values", async t => {
  const cfg = structuredClone(profile);
  cfg["bash-policy"].rules.push({ command: "build_job", action: "confirm" });
  const { run, accept, prompts, calls } = await fixture(t, JSON.stringify(cfg));
  assert.ok((await run("tap | build_job")).isError);
  assert.deepEqual(calls, ["tap"]);
  assert.match(prompts[0], /published job/);
  accept();
  assert.ok(!(await run("tap | build_job")).isError);
  assert.deepEqual(calls, ["tap", "tap", "published job"]);
  assert.ok((await run("build_job --name private")).isError);
  assert.equal(prompts.length, 2);
});

test("published flags, output selection and stdin binding work together over MCP", async t => {
  const cfg = {
    ...profile,
    "bash-policy": { default: "allow", stdin: { build_job: "name" }, rules: [
      { command: "details", argv: ["--branch", "forbidden"], action: "deny" },
    ] },
    tools: [...profile.tools, {
      name: "details", description: "Return job details", call: "demo.details",
      params: [{ name: "branch", required: true }, { name: "runTests", type: "boolean" }, { name: "count", type: "number" }],
    }],
  };
  const { run, calls } = await fixture(t, JSON.stringify(cfg));
  for (const script of [
    "details branch=main", "details --branch", "details --typo",
    "details --branch x --branch=y", "details --branch=forbidden --field /args",
    "tap | build_job --name collision", "tap | build_job --field /bad~path",
    "tap | build_job --field x=/a --field x=/b", "tap | build_job --field a --field b",
  ]) assert.ok((await run(script)).isError, script);
  assert.deepEqual(calls, []);
  const result = await run("details --branch '001 main' --runTests --count=2 --field /args/branch | build_job");
  assert.deepEqual(result.content, [{ type: "text", text: "001 main" }]);
  const projection = await run("details --branch=001 --runTests=false --count 0 --field b=/args/branch --field t=/args/runTests --field n=/args/count");
  assert.deepEqual(projection.content, [{ type: "text", text: '{"b":"001","t":false,"n":0}' }]);
  const projectedArgs = await run(`details '{"branch":"release"}' --field /args | details --field /args/branch`);
  assert.deepEqual(projectedArgs.content, [{ type: "text", text: "release" }]);
  assert.ok((await run("details --branch x --field /missing | build_job")).isError);
  assert.deepEqual(calls, ["details", "001 main", "details", "details", "details", "details"]);
});

test("unpublished module stages pipe named arguments, JSON and projections over MCP", async t => {
  const cfg = {
    ...profile,
    "allow-unpublished-tools": true,
    "bash-policy": { ...profile["bash-policy"], rules: [...profile["bash-policy"].rules,
      { command: "demo.details", action: "allow" },
      { command: "demo.mark", action: "allow" },
      { command: "demo.bound", argv: ["--connection", "fixture", "--name", "published job"], action: "allow" },
    ] },
    connections: { fixture: { module: "demo", label: "bound fixture" } },
  };
  const { run, client, calls } = await fixture(t, JSON.stringify(cfg));
  assert.ok(!(await client.listTools()).tools.some(tool => tool.name === "demo.details"));
  const result = await run(`demo.details '{"nested":{"enabled":true},"id":7}' --field /args | demo.details --field /args/nested/enabled | demo.mark --name @stdin`);
  assert.deepEqual(result.content, [{ type: "text", text: "[true]" }]);
  assert.deepEqual((await run("tap | demo.bound --connection fixture --name @stdin --field connection")).content,
    [{ type: "text", text: "bound fixture" }]);
  assert.ok((await run("tap | demo.bound --connection @stdin --name 'published job'")).isError);
  assert.deepEqual(calls, ["details", "details", "mark: true", "tap", "connect"]);

  const disabled = await fixture(t, JSON.stringify({ ...cfg, "allow-unpublished-tools": false }));
  const preview = await disabled.client.callTool({ name: "run_bash", arguments: { script: "demo.details", dryRun: true } });
  assert.match(JSON.stringify(preview.content), /demo\.details \(process\)/);
  assert.deepEqual(disabled.calls, []);
});

test("catalog, generic calls and pipeline stages honor the profile's enabled modules", async t => {
  const profile = {
    "enabled-modules": [] as string[],
    "allow-unpublished-tools": true,
    "bash-policy": { default: "allow" },
    "call-policy": { default: "deny", rules: [{ call: "demo.tap", action: "allow" }] },
    tools: [],
  };
  const disabled = await fixture(t, JSON.stringify(profile));
  const catalog = await disabled.client.callTool({ name: "toolring_catalog" });
  assert.deepEqual(catalog.content, [{ type: "text", text: '{"modules":[]}' }]);
  for (const [name, args] of [
    ["toolring_catalog", { module: "demo" }], ["toolring_call", { call: "demo.tap" }],
    ["run_bash", { script: "demo.tap", dryRun: true }],
  ] as const) {
    const result = await disabled.client.callTool({ name, arguments: args });
    assert.ok(result.isError);
    assert.match(JSON.stringify(result.content), /module/i);
  }
  assert.deepEqual(disabled.calls, []);
  const enabled = await fixture(t, JSON.stringify({ ...profile, "enabled-modules": ["demo"] }));
  assert.ok(!(await enabled.run("demo.tap")).isError);
  assert.ok((await enabled.run("demo.mark")).isError);
  assert.deepEqual(enabled.calls, ["tap"]);
});

test("direct call policy also controls unpublished stages before execution and after stdin", async t => {
  const cfg = {
    ...profile,
    "allow-unpublished-tools": true,
    "bash-policy": { default: "deny", rules: [
      { command: "demo.details", action: "allow" }, { command: "demo.mark", action: "allow" },
      { command: "tap", action: "allow" },
    ] },
    "call-policy": { scope: "toolring_call", default: "deny", rules: [
      { call: "demo.details", action: "allow" },
      { call: "demo.mark", "allowed-args": ["name"], action: "confirm", when: { name: "allowed" } },
    ] },
  };
  const { run, calls, prompts, accept } = await fixture(t, JSON.stringify(cfg));
  assert.match(JSON.stringify((await run("demo.mark --name denied | tap")).content), /module call policy: deny/);
  assert.deepEqual(calls, []);
  const piped = (name: string) => `demo.details --name ${name} --field /args | demo.mark`;
  assert.match(JSON.stringify((await run(piped("denied"))).content), /Module call policy denied/);
  assert.deepEqual(calls, ["details"]);
  assert.deepEqual(prompts, []);
  accept();
  assert.deepEqual((await run(piped("allowed"))).content, [{ type: "text", text: "[allowed]" }]);
  assert.equal(prompts.length, 1);
  assert.match(prompts[0], /"name": "allowed"/);
  assert.deepEqual(calls, ["details", "details", "mark: allowed"]);
});

test("structured output takes precedence, projections preserve JSON types, and ambiguous output fails", () => {
  const spec = parseConfig("tools: [{name: demo, description: demo, command: demo}]").tools[0];
  const fields = (path: string) => parseToolTokens(spec, ["--field", path]).fields;
  const structuredContent = { "a/b": [{ "~": null }], text: "value" };
  const result = { structuredContent, content: [{ type: "text" as const, text: "display only" }] };
  assert.equal(pipeToolOutput(result, []), JSON.stringify(structuredContent));
  assert.equal(pipeToolOutput(result, fields("text")), "value");
  assert.equal(pipeToolOutput(result, fields("/a~1b/0/~0")), "null");
  for (const path of ["/toString", "/a~1b/length", "/a~1b/1"]) {
    assert.throws(() => pipeToolOutput(result, fields(path)), /Missing output field/);
  }
  assert.throws(() => pipeToolOutput({ content: [...result.content, ...result.content] }, []), /exactly one text/);
  assert.throws(() => pipeToolOutput({ content: result.content }, fields("text")), /complete JSON/);
});

test("a failing producer stops a downstream tool; an unbound tool consumes one JSON object", { skip: process.platform === "win32" }, async t => {
  const cfg = { ...profile, "bash-policy": { default: "allow" } };
  const { run, calls } = await fixture(t, JSON.stringify(cfg));
  assert.ok((await run("false | tr a-z A-Z | build_job")).isError);
  assert.ok((await run("printf '[]' | build_job")).isError);
  assert.ok((await run("printf '{}' | build_job")).isError);
  assert.ok(!(await run(`printf '%s' '{"name":"job"}' | build_job`)).isError);
  assert.deepEqual(calls, ["job"]);
});

test("opt in, reload and explicit default allow", async t => {
  const dir = await mkdtemp(join(tmpdir(), "pipeline-profile-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const configPath = join(dir, "tools.yaml");
  const cfg = { ...profile, "bash-policy": undefined };
  const { client, run, calls } = await fixture(t, JSON.stringify(cfg), { configPath });
  const listed = async () => (await client.listTools()).tools.some(tool => tool.name === "run_bash");
  assert.equal(await listed(), false);
  await writeFile(configPath, JSON.stringify({ ...cfg, "bash-policy": { default: "allow" } }));
  assert.ok(!(await client.callTool({ name: "toolring_reload" })).isError);
  assert.equal(await listed(), true);
  assert.ok(!(await run("tap")).isError);
  await writeFile(configPath, JSON.stringify({ ...cfg, "bash-policy": { default: "unknown" } }));
  assert.ok((await client.callTool({ name: "toolring_reload" })).isError);
  await writeFile(configPath, JSON.stringify(cfg));
  assert.ok(!(await client.callTool({ name: "toolring_reload" })).isError);
  assert.equal(await listed(), false);
  assert.deepEqual(calls, ["tap"]);
});

test("only bare @stdin words bind to a previous stage", () => {
  const script = String.raw`a | b @stdin '@stdin' "@stdin" \@stdin "$LITERAL" x@stdin @stdin`;
  assert.deepEqual(parsePipeline(script, { LITERAL: "@stdin" })[1], {
    command: "b", argv: ["@stdin", "@stdin", "@stdin", "@stdin", "@stdin", "x@stdin", "@stdin"], stdinArgs: [0, 6],
  });
  assert.throws(() => parsePipeline("b @stdin"), /previous stage/);
});

test("marked process and tool arguments preserve one literal line across several boundaries", { skip: process.platform === "win32" }, async t => {
  const { run, calls } = await fixture(t);
  const value = '--field | build_job "two words"; $HOME';
  const pipeline = "printf '%s\\r\\n' \"$VALUE\" | printf '%s' @stdin | build_job --name @stdin | printf '%s\\n%s' @stdin @stdin";
  assert.deepEqual((await run(pipeline, { VALUE: value })).content, [{ type: "text", text: value + "\n" + value }]);
  assert.deepEqual(calls, [value]);
  for (const fmt of ["", "one\\ntwo", "a\\n\\n", "a\\0b"]) {
    assert.ok((await run(`printf '${fmt}' | build_job --name @stdin`)).isError, fmt);
  }
  assert.ok((await run("printf private | build_job --name @stdin")).isError);
  assert.deepEqual(calls, [value]);
});

test("marked stages enforce exact process and tool policies before dispatch", { skip: process.platform === "win32" }, async t => {
  const config = JSON.stringify({ ...profile, "bash-policy": { default: "deny", rules: [
    { command: "tap", action: "allow" },
    { command: "printf", argv: ["%s", "published job"], action: "confirm" },
    { command: "build_job", argv: ["--name", "published job"], action: "allow" },
    { command: "build_job", argv: ["--name", "private"], action: "deny" },
  ] } });
  const { run, calls, prompts, accept } = await fixture(t, config);
  assert.ok((await run("tap | printf %d @stdin")).isError);
  assert.ok((await run("tap | build_job --name @stdin --name x")).isError);
  assert.ok((await run("tap | build_job --name x --field @stdin")).isError);
  assert.deepEqual(calls, []);
  const script = "tap | printf %s @stdin | build_job --name @stdin";
  assert.ok((await run(script)).isError);
  assert.deepEqual(calls, ["tap"]);
  assert.match(prompts[0], /published job/);
  accept();
  assert.deepEqual((await run(script)).content, [{ type: "text", text: "published job" }]);
  assert.deepEqual(calls, ["tap", "tap", "published job"]);
  const dry = await fixture(t, config, { dryRun: true });
  assert.match(JSON.stringify((await dry.run(script)).structuredContent), /"action":"pending"/);
  assert.deepEqual(dry.calls, []);
  assert.deepEqual(dry.prompts, []);
});

test("a resolved argv denial stops the consumer and subsequent stages", { skip: process.platform === "win32" }, async t => {
  const cfg = structuredClone(profile);
  cfg["bash-policy"].rules.push(
    { command: "printf", argv: ["%s", "published job"], action: "deny" },
    { command: "build_job", argv: ["--name", "published job"], action: "deny" },
  );
  const { run, calls, prompts } = await fixture(t, JSON.stringify(cfg));
  for (const consumer of ["printf %s @stdin", "build_job --name @stdin"]) {
    const result = await run(`tap | ${consumer} | tap`);
    assert.ok(result.isError);
    assert.match(JSON.stringify(result.content), /denied the resolved arguments/);
  }
  assert.deepEqual(calls, ["tap", "tap"]);
  assert.deepEqual(prompts, []);
});

test("marked tool flags use schema types and repeated markers respect the argument size limit", { skip: process.platform === "win32" }, async t => {
  const config = JSON.stringify({ ...profile, "bash-policy": { default: "allow" }, tools: [...profile.tools, {
    name: "details", description: "Return typed arguments", call: "demo.details",
    params: [{ name: "count", type: "number" }, { name: "enabled", type: "boolean" }],
  }] });
  const { run, calls } = await fixture(t, config);
  assert.deepEqual((await run("printf false | details --enabled @stdin --count 3 --field /args")).content,
    [{ type: "text", text: '{"count":3,"enabled":false}' }]);
  assert.ok((await run("printf unknown | details --count @stdin")).isError);
  const large = await run("details --field padding | printf %s @stdin @stdin @stdin @stdin");
  assert.ok(large.isError);
  assert.match(JSON.stringify(large.content), /exceed 256 KiB/);
  assert.deepEqual(calls, ["details", "details"]);
});

test("named flags check known fields before the producer and resolve stdin before confirming", async t => {
  const match = {
    positionals: ["request"],
    flags: [
      { names: ["-j", "--job"], required: true, value: "published job" },
      { names: ["--verbose"], type: "switch" },
    ],
  };
  const config = JSON.stringify({ ...profile, "bash-policy": { default: "deny", rules: [
    { command: "tap", action: "allow" }, { command: "echo", match, action: "confirm" },
  ] } });
  const { run, calls, prompts } = await fixture(t, config);
  assert.ok((await run("tap | echo wrong --job @stdin")).isError);
  assert.ok((await run("tap | echo request --job @stdin --verbose=false")).isError);
  assert.deepEqual(calls, []);
  assert.ok((await run("tap | echo --verbose --job @stdin request")).isError);
  assert.deepEqual(calls, ["tap"]);
  assert.match(prompts[0], /published job/);
});

test("reject ambiguous flag definitions and rules at config load", () => {
  const flag = { names: ["-n", "--namespace"], required: true, value: "dev" };
  const match = { positionals: [], flags: [flag] };
  for (const rule of [
    { match, argv: [] }, { match: { ...match, flags: [flag, flag] } },
    { match: { ...match, flags: [{ ...flag, names: ["--"] }] } },
  ]) assert.throws(() => parseConfig(JSON.stringify({ tools: [], "bash-policy": {
    rules: [{ command: "kubectl", action: "allow", ...rule }],
  } })));
});

test("per-command defaults constrain static and resolved stages under a global allow", async t => {
  const config = JSON.stringify({ ...profile, "bash-policy": {
    default: "allow", "command-defaults": { kubectl: "deny", build_job: "deny" },
    rules: [
      { command: "kubectl", match: { positionals: ["get", "pods"], flags: [
        { names: ["-n", "--namespace"], required: true, value: "mobile" },
      ] }, action: "allow" },
      { command: "build_job", argv: ["--name", "permitted"], action: "allow" },
    ],
  } });
  const { run, calls } = await fixture(t, config);
  assert.ok((await run("tap | kubectl delete pod x")).isError);
  assert.deepEqual(calls, []);
  assert.ok(!(await run("tap")).isError);
  assert.ok(!(await run("build_job --name permitted")).isError);
  assert.ok((await run("tap | build_job --name @stdin")).isError);
  assert.deepEqual(calls, ["tap", "permitted", "tap"]);
  const dry = await fixture(t, config, { dryRun: true });
  assert.ok(!(await dry.run("kubectl --namespace=mobile get pods")).isError);
  const denied = await dry.run("kubectl get pods -n other");
  assert.ok(denied.isError);
  assert.match(JSON.stringify(denied.structuredContent), /command-default/);
});

test("per-call dryRun previews a live server, keeps stdin pending and never requests approval", async t => {
  const { client, calls, prompts, run } = await fixture(t);
  const preview = (script: string) => client.callTool({ name: "run_bash", arguments: { script, dryRun: true } });
  const result = await preview("approve | build_job --name @stdin");
  assert.ok(!result.isError);
  assert.match(JSON.stringify(result.content), /approve \(tool\): confirm/);
  assert.match(JSON.stringify(result.content), /build_job \(tool\): pending/);
  assert.deepEqual(calls, []);
  assert.deepEqual(prompts, []);
  const denied = await preview("build_job --name private");
  assert.ok(denied.isError);
  assert.match(JSON.stringify(denied.content), /build_job \(tool\): deny.*published tool policy/);
  assert.deepEqual(calls, []);
  assert.ok(!(await run("tap")).isError);
  assert.deepEqual(calls, ["tap"]);

  const serverPreview = await fixture(t, JSON.stringify(profile), { dryRun: true });
  const forced = await serverPreview.client.callTool({ name: "run_bash", arguments: { script: "approve", dryRun: false } });
  assert.match(JSON.stringify(forced.content), /DRY RUN/);
  assert.deepEqual(serverPreview.calls, []);
  assert.deepEqual(serverPreview.prompts, []);
});

test("preview explains the flag and JSON Patch path that ruled out a command", async t => {
  const cfg = { ...profile, "bash-policy": { default: "deny", rules: [
    { command: "kubectl", action: "allow", match: { positionals: ["patch"], flags: [
      { names: ["-n", "--namespace"], required: true, value: "mobile" },
      { names: ["-p"], required: true, value: { jsonPatch: { paths: ["/data/banner"] } } },
    ] } },
  ] } };
  const { client } = await fixture(t, JSON.stringify(cfg));
  for (const [ns, path, issue] of [["other", "/data/banner", /--namespace: expected "mobile", got "other"/],
    ["mobile", "/data/other", /patch path "\/data\/other" is outside/]] as const) {
    const result = await client.callTool({ name: "run_bash", arguments: { dryRun: true,
      script: 'kubectl patch --namespace "$NS" -p "$PATCH"', vars: { NS: ns, PATCH: JSON.stringify([{ op: "replace", path, value: "ok" }]) },
    } });
    assert.ok(result.isError);
    const plan = result.structuredContent as { dryRun: boolean; stages: { action: string; reason: string }[] };
    assert.equal(plan.dryRun, true);
    assert.equal(plan.stages[0].action, "deny");
    assert.match(plan.stages[0].reason, issue);
  }
});

test("option guards veto every subcommand and recheck piped values before dispatch", async t => {
  const guard = { command: "deployctl", require: { option: ["-p", "--project"], equals: "mobile" } };
  const config = { ...profile, "bash-policy": { default: "allow", guards: [guard],
    rules: [{ command: "deployctl", action: "allow" }] } };
  const { client, run, calls } = await fixture(t, JSON.stringify(config));
  const preview = (script: string) => client.callTool({ name: "run_bash", arguments: { script, dryRun: true } });
  for (const script of ["deployctl -p mobile", "deployctl status --project=mobile", "deployctl -p=mobile release --tag v42"]) {
    assert.ok(!(await preview(script)).isError, script);
  }
  for (const args of ["status", "release --project other", "--project", "-- -p mobile",
    "-p mobile --project=mobile", "-p mobile -pother", "-vpother -p mobile"]) {
    const result = await run(`tap | deployctl ${args}`);
    assert.match(JSON.stringify(result.content), /denied at stage 2.*guard 1/);
  }
  assert.deepEqual(calls, []);
  const script = "tap | deployctl release --project @stdin";
  assert.match(JSON.stringify((await preview(script)).content), /pending/);
  assert.match(JSON.stringify((await run(script)).content), /denied the resolved arguments.*guard 1/);
  assert.deepEqual(calls, ["tap"]);

  const scoped = await fixture(t, JSON.stringify({ ...profile, "bash-policy": {
    default: "confirm", guards: [{ ...guard, subcommand: "release" }],
  } }), { dryRun: true });
  assert.match(JSON.stringify((await scoped.run("deployctl status")).content), /confirm/);
  assert.match(JSON.stringify((await scoped.run("deployctl release -p mobile")).content), /confirm/);
  assert.ok((await scoped.run("deployctl --verbose release")).isError);
  assert.throws(() => parseConfig(JSON.stringify({ tools: [], "bash-policy": { guards: [
    { ...guard, subcomand: "release" },
  ] } })), /guards/);
});

test("deployment example checks named targets and argument prefixes in dry-run", async t => {
  const config = await readFile("examples/deployment-image.yaml", "utf8");
  const { run } = await fixture(t, config, { dryRun: true });
  const image = "kubectl --context staging -n mobile set image deployment/css-v2 css-v2=registry.example/team/css:v42";
  const get = "kubectl get deployment css-v2 --namespace=mobile --context staging";
  for (const script of [image, image.replace("v42", "v43"), get, get.replace("deployment css-v2", "deployment/css-v2"),
    get + " -o 'jsonpath={.spec.template.spec.containers[0].image}{\"  replicas=\"}{.spec.replicas}{\"\\n\"}'"]) {
    assert.ok(!(await run(script)).isError, script);
  }
  for (const script of [image.replace("deployment/css-v2", "deployment/other"),
    image.replace("css-v2=", "other="), image.replace("css:v42", "css-extra:v42"),
    image.replace("mobile", "prod"), image + " second=other:v1", image + " deployment/other",
    image.replace(" -n mobile", ""), image + " --all", get.replace("deployment css-v2", "'deployment css-v2'"),
    get + " -o jsonpath-file=fields"]) {
    assert.ok((await run(script)).isError, script);
  }
  assert.throws(() => parseConfig(config.replace("jsonpath=", "")), /bash-policy/);
});

test("subcommand rules match named assignments by key and validate piped targets", async t => {
  const match = { subcommand: "release", target: "mobile", assignments: { channel: "beta", version: { startsWith: "v" } } };
  const config = JSON.stringify({ ...profile, "bash-policy": { default: "deny", rules: [
    { command: "deployctl", action: "allow", match }, { command: "tap", action: "allow" },
  ] } });
  const { client, run, calls } = await fixture(t, config);
  const preview = (script: string) => client.callTool({ name: "run_bash", arguments: { script, dryRun: true } });
  for (const assignments of ["channel=beta version=v3", "version=v3 channel=beta"]) {
    assert.ok(!(await preview("deployctl release mobile " + assignments)).isError);
  }
  for (const args of ["channel=beta", "version=v1 version=v2", "channel=beta owner=v2", "--all channel=beta version=v1"]) {
    assert.ok((await preview("deployctl release mobile " + args)).isError);
  }
  const dynamic = "tap | deployctl release @stdin channel=beta version=v1";
  assert.match(JSON.stringify((await preview(dynamic)).content), /pending/);
  assert.match(JSON.stringify((await run(dynamic)).content), /denied the resolved arguments/);
  assert.deepEqual(calls, ["tap"]);
});

test("when example enforces context and namespace before subcommand confirmation", async t => {
  const { client, prompts } = await fixture(t, await readFile("examples/bash-when.yaml", "utf8"));
  async function check(script: string, action: string) {
    const result = await client.callTool({ name: "run_bash", arguments: { script, dryRun: true } });
    const plan = result.structuredContent as { stages: { action: string }[] };
    assert.equal(plan.stages[0].action, action, script);
    assert.equal(Boolean(result.isError), action === "deny");
  }
  await check("kubectl --context staging -n mobile set image demo", "confirm");
  await check("kubectl set -n=qa image demo --context=staging", "confirm");
  await check("kubectl get --context staging pods --namespace=qa", "allow");
  await check("kubectl set env --context staging -n qa", "allow");
  for (const flags of ["", "--context staging", "-n mobile", "--context staging -n prod",
    "--context prod -n qa", "--context staging -n qa --namespace=mobile", "--context staging -n",
    "--context staging -- -n mobile", "--context staging -vnmobile"]) {
    await check("kubectl set image " + flags, "deny");
  }
  await check("kubectl --unknown value set image -n qa --context staging", "deny");
  await check("kubectl get --context staging -n qa --unknown -- --namespace prod", "deny");
  assert.deepEqual(prompts, []);
});

test("nested when conditions defer unknown options under not and recheck before execution", async t => {
  const condition = { not: { anyOf: [
    { option: ["--env"], equals: "qa" },
    { not: { not: { option: ["-p", "--project"], oneOf: ["mobile", "published job"] } } },
  ] } };
  const config = JSON.stringify({ ...profile, "bash-policy": { default: "allow", rules: [
    { command: "deployctl", when: condition, action: "deny" },
    { command: "deployctl", action: "confirm" },
  ] } });
  const { run, calls, prompts, client } = await fixture(t, config);
  const preview = (script: string) => client.callTool({ name: "run_bash", arguments: { script, dryRun: true } });
  for (const args of ["--env=qa", "-p mobile"]) assert.match(JSON.stringify((await preview("deployctl " + args)).content), /: confirm/);
  assert.ok((await run("tap | deployctl --env prod")).isError);
  // Invalid alias repetition vetoes even if another branch of anyOf is true.
  assert.ok((await run("tap | deployctl --env qa -p mobile --project mobile")).isError);
  assert.deepEqual(calls, []);
  const bad = "tap | deployctl --env @stdin";
  assert.match(JSON.stringify((await preview(bad)).content), /: pending/);
  assert.match(JSON.stringify((await run(bad)).content), /denied the resolved arguments/);
  assert.deepEqual(prompts, []);
  assert.ok((await run("tap | deployctl -p @stdin")).isError); // client declines final confirmation
  assert.match(prompts[0], /published job/);
  assert.deepEqual(calls, ["tap", "tap"]);
});

test("when allow checks the resolved value before dispatch with default deny", { skip: process.platform === "win32" }, async t => {
  const config = JSON.stringify({ ...profile, "bash-policy": { default: "deny", rules: [
    { command: "tap", action: "allow" },
    { command: "printf", when: { option: ["--project"], equals: "published job" }, action: "allow" },
  ] } });
  const { run } = await fixture(t, config);
  const result = await run("tap | printf '%s' --project @stdin");
  assert.deepEqual(result.content, [{ type: "text", text: "--projectpublished job" }]);
  assert.ok((await run("printf '%s' --project other")).isError);
});

test("when config rejects empty or mixed predicates and non-process rules", () => {
  const valid = { option: ["--env"], equals: "prod" };
  for (const when of [{}, { not: {} }, { anyOf: [] }, { allOf: [] }, { ...valid, oneOf: ["qa"] },
    { ...valid, option: [] }, { ...valid, subcommand: "release" }, { subcommand: "set  image" }]) {
    assert.throws(() => parseConfig(JSON.stringify({ tools: [], "bash-policy": { rules: [{ command: "cli", when, action: "allow" }] } })), /bash-policy/);
  }
  for (const extra of [{ argv: [] }, { match: { positionals: [] } }]) {
    assert.throws(() => parseConfig(JSON.stringify({ tools: [], "bash-policy": { rules: [{ command: "cli", when: valid, action: "allow", ...extra }] } })), /only one/);
  }
  for (const command of ["normalize", "text.normalizeWhitespace"]) {
    assert.throws(() => parseConfig(JSON.stringify({
      "allow-unpublished-tools": true,
      modules: { text: "./fixture.mjs" },
      tools: [{ name: "normalize", call: "text.normalizeWhitespace", description: "Normalize text" }],
      "bash-policy": { rules: [{ command, when: valid, action: "allow" }] },
    })), /external command/);
  }
});
