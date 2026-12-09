import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout } from "node:timers/promises";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { connection, exec } from "../dist/index.js";

const settings = { host: "test-host", user: "reader", port: 2222 };
test("SSH settings reject options in the destination and malformed recipes", () => {
  for (const extra of [{ host: "-V" }, { user: "root@other" }, { port: 0 }, { allowArbitraryCommands: "false" }, { commands: { bad: [] } },
    { configFile: "" }, { identityFile: "key\0file" }, { commands: { bad: [["wc"], []] } },
    { commands: { bad: ["printf", "\0"] } }, { commands: { bad: "ls | wc" } }]) {
    assert.equal(connection.schema.safeParse({ ...settings, commands: {}, ...extra }).success, false);
  }
});

test("OpenSSH invocation and streaming through the CLI", { skip: process.platform === "win32", timeout: 15000 }, async t => {
  const dir = await mkdtemp(path.join(tmpdir(), "toolring-ssh-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  // Stand in for the transport only. A real POSIX shell interprets the wire command.
  const launcher = path.join(dir, "ssh");
  const trace = path.join(dir, "args");
  const pidFile = path.join(dir, "pid");
  const gate = path.join(dir, "continue");
  await writeFile(launcher, `#!/bin/sh
printf '%s\\n' "$@" > "$SSH_TEST_TRACE"
echo $$ > "$SSH_TEST_PID"
for word do remote=$word; done
exec /bin/sh -c "$remote"
`, { mode: 0o755 });
  const literal = "a ' b | c\n\n$HOME ; `id`";
  const commands = {
    literal: ["printf", "%s", literal],
    count: [["printf", "%s", literal], ["wc", "-c"]],
    broken: [["false"], ["wc", "-c"]],
    binary: [process.execPath, "-e", `process.stdout.write(Buffer.from([0,255])); const tick=setInterval(()=>{
      if(require("fs").existsSync(process.argv[1])) {clearInterval(tick);process.stdout.write(Buffer.alloc(300000,128));}
    },20)`, gate],
    fail: [process.execPath, "-e", "process.stdout.write('partial');process.stderr.write('failed'.repeat(60000));process.exitCode=17"],
    idle: ["exec", "sleep", "60"],
    follow: ["exec", process.execPath, "-e", "process.stdout.write('ready');setInterval(()=>{},1000)"],
  };
  const configPath = path.join(dir, "tools.json");
  const modulePath = fileURLToPath(new URL("../dist/index.js", import.meta.url));
  const cli = fileURLToPath(new URL("../../../dist/index.js", import.meta.url));
  // These paths deliberately do not exist. Only the spawned ssh should open them.
  const configFile = "./ssh config";
  const identityFile = path.join(dir, "reader's key");
  await writeFile(configPath, JSON.stringify({ modules: { ssh: modulePath }, connections: {
    demo: { module: "ssh", ...settings, commands },
    flexible: { module: "ssh", ...settings, configFile, identityFile, allowArbitraryCommands: true },
  }, "allow-unpublished-tools": true, tools: [{ name: "remote", description: "Remote command", call: "ssh.exec", connection: "demo",
    params: [{ name: "command", required: true }] }] }));
  const env = { ...process.env, PATH: dir + path.delimiter + process.env.PATH, SSH_TEST_TRACE: trace, SSH_TEST_PID: pidFile };
  async function runCli(tokens, onData) {
    const child = spawn(process.execPath, [cli, "call", configPath, ...tokens], { env });
    const stdout = [], stderr = [];
    const closed = once(child, "close");
    child.stdout.on("data", chunk => { stdout.push(chunk); onData?.(); });
    child.stderr.on("data", chunk => stderr.push(chunk));
    const [code] = await closed;
    return { code, stdout: Buffer.concat(stdout), stderr: Buffer.concat(stderr).toString() };
  }
  const call = (name, onData) => runCli(["remote", "command=" + name], onData);
  const direct = (name, input) => runCli(["ssh.exec", "--connection", name, JSON.stringify(input)]);
  for (const name of ["unknown", "constructor", "literal | wc"]) assert.equal((await call(name)).code, 1);
  for (const input of [{ argv: ["printf", "blocked"] }, { script: "printf blocked" }]) {
    const denied = await direct("demo", input);
    assert.equal(denied.code, 1);
    assert.match(denied.stderr, /requires allowArbitraryCommands/);
  }
  for (const input of [{}, { argv: [] }, { argv: [""] }, { argv: ["ls", 4] }, { argv: ["ls", "\0"] },
    { script: "" }, { script: "x\0y" }, { script: "true", command: "literal" }, { script: "true", argv: ["true"] },
    { command: "literal", argv: ["ls"] }, { argv: ["ls"], allowArbitraryCommands: true }]) {
    assert.equal((await direct("flexible", input)).code, 1);
  }
  await assert.rejects(readFile(trace), { code: "ENOENT" });
  const script = `message="two words"\nprintf '%s' "$message" | tr a-z A-Z`;
  const scripted = await runCli(["ssh.exec", "--connection", "flexible", "script=" + script]);
  assert.equal(scripted.code, 0, scripted.stderr);
  assert.equal(scripted.stdout.toString(), "TWO WORDS");
  const scriptError = await direct("flexible", { script: "printf partial; exit 9" });
  assert.equal(scriptError.code, 1);
  assert.equal(scriptError.stdout.toString(), "partial");
  assert.match(scriptError.stderr, /SSH script failed \(exit 9\)/);
  const arbitrary = await direct("flexible", { argv: ["printf", "<%s>", literal, "", "|", "two words"] });
  assert.equal(arbitrary.code, 0, arbitrary.stderr);
  assert.equal(arbitrary.stdout.toString(), `<${literal}><><|><two words>`);
  const flexibleArgs = (await readFile(trace, "utf8")).split("\n");
  assert.deepEqual(flexibleArgs.slice(flexibleArgs.indexOf("-F"), flexibleArgs.indexOf("--") + 2),
    ["-F", configFile, "-i", identityFile, "-p", "2222", "-l", "reader", "--", "test-host"]);
  const quoted = await call("literal");
  assert.equal(quoted.code, 0, quoted.stderr);
  assert.equal(quoted.stdout.toString(), literal);
  const args = (await readFile(trace, "utf8")).split("\n");
  assert.ok(!args.includes("-F") && !args.includes("-i"));
  for (const flag of ["-oStrictHostKeyChecking=yes", "-oBatchMode=yes", "-oClearAllForwardings=yes"]) assert.ok(args.includes(flag));
  assert.deepEqual(args.slice(args.indexOf("-p"), args.indexOf("--") + 2), ["-p", "2222", "-l", "reader", "--", "test-host"]);
  const counted = await call("count");
  assert.equal(counted.code, 0, counted.stderr);
  assert.equal(Number(counted.stdout), Buffer.byteLength(literal));
  assert.equal((await call("broken")).code, 1);

  let release;
  const binary = await call("binary", () => { release ??= writeFile(gate, ""); });
  await release;
  assert.equal(binary.code, 0, binary.stderr);
  assert.deepEqual(binary.stdout, Buffer.concat([Buffer.from([0, 255]), Buffer.alloc(300000, 128)]));

  const failed = await call("fail");
  assert.equal(failed.code, 1);
  assert.equal(failed.stdout.toString(), "partial");
  assert.match(failed.stderr, /exit 17.*failed/);
  assert.ok(failed.stderr.length < 10000);

  // Exercise abort while the SSH client has produced no output.
  for (const key of ["PATH", "SSH_TEST_TRACE", "SSH_TEST_PID"]) {
    const previous = process.env[key];
    process.env[key] = env[key];
    t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
  }
  await rm(pidFile);
  const controller = new AbortController();
  const ctx = { connection: connection.connect(connection.schema.parse({ ...settings, commands })), signal: controller.signal };
  const stream = exec({ command: "idle" }, ctx);
  const pending = stream.next();
  t.after(() => controller.abort());
  let pid;
  while (!pid) {
    try { pid = Number(await readFile(pidFile, "utf8")); }
    catch (error) { if (error.code !== "ENOENT") throw error; }
    if (!pid) await setTimeout(10, undefined, { signal: t.signal });
  }
  controller.abort();
  await assert.rejects(pending, /abort/i);
  assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });

  const reader = exec({ command: "follow" }, { ...ctx, signal: new AbortController().signal });
  assert.equal((await reader.next()).value.toString(), "ready");
  const followPid = Number(await readFile(pidFile, "utf8"));
  await reader.return();
  assert.throws(() => process.kill(followPid, 0), { code: "ESRCH" });
});
