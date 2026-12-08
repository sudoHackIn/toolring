import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createPrivateKey } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { get } from "node:http";
import { request as httpsRequest } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const cli = fileURLToPath(new URL("../src/index.js", import.meta.url));

async function startServer(t: TestContext, profile: string, ...flags: string[]) {
  const proc = spawn(process.execPath, [cli, "serve", profile, "--transport", "http", "--port=0", ...flags], { stdio: ["ignore", "ignore", "pipe"] });
  const exited = once(proc, "exit");
  const lines = createInterface({ input: proc.stderr });
  t.after(async () => {
    if (proc.exitCode === null && proc.signalCode === null) proc.kill();
    await exited;
  });
  let url: URL | undefined;
  const diagnostics: string[] = [];
  for await (const line of lines) {
    diagnostics.push(line);
    if (line.startsWith("toolring: listening on ")) {
      url = new URL(line.slice("toolring: listening on ".length));
      break;
    }
  }
  assert.ok(url, diagnostics.join("\n"));
  return url;
}

test("serve over HTTP isolates client sessions, shares reloads and supports a local Toolring pipeline", { timeout: 20_000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), "toolring-http-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const profile = join(dir, "remote.yaml");
  await writeFile(join(dir, "progress.mjs"), `
    export default async function ({ label }, { reportProgress }) {
      await reportProgress({ progress: 1, message: label });
      return label;
    }
  `);
  const config = {
    "allow-unpublished-tools": true, "bash-policy": { "external-commands": [] },
    tools: [{ name: "progress", description: "Report progress", handler: "./progress.mjs", params: [{ name: "label" }] }],
  };
  await writeFile(profile, JSON.stringify(config));
  const url = await startServer(t, profile);
  assert.equal(url.hostname, "127.0.0.1");
  assert.equal(url.pathname, "/mcp");

  assert.equal((await fetch(new URL("/missing", url))).status, 404);
  assert.equal((await fetch(url)).status, 400);
  assert.equal((await fetch(url, { method: "DELETE" })).status, 400);
  assert.equal((await fetch(url, { method: "PUT" })).status, 405);
  assert.equal((await fetch(url, { headers: { origin: "https://unrelated.example" } })).status, 403);
  const endpoint = url;
  const hostStatus = await new Promise<number | undefined>((resolve, reject) => {
    get(endpoint, { headers: { host: "unrelated.example" } }, res => {
      res.resume();
      resolve(res.statusCode);
    }).on("error", reject);
  });
  assert.equal(hostStatus, 403);

  const connect = async () => {
    const client = new Client({ name: "http-test", version: "1" });
    const transport = new StreamableHTTPClientTransport(url);
    await client.connect(transport);
    t.after(() => client.close());
    assert.ok(transport.sessionId);
    return { client, transport };
  };
  const [a, b] = await Promise.all([connect(), connect()]);
  assert.notEqual(a.transport.sessionId, b.transport.sessionId);
  async function checkProgress(client: Client, label: string) {
    const messages: string[] = [];
    const result = await client.callTool({ name: "progress", arguments: { label } }, undefined, {
      onprogress: update => { if (update.message) messages.push(update.message); },
    });
    assert.deepEqual(messages, [label]);
    assert.deepEqual(result.content, [{ type: "text", text: label }]);
  }
  await Promise.all([checkProgress(a.client, "first"), checkProgress(b.client, "second")]);

  const local = new Client({ name: "local", version: "1" });
  const localProfile = join(dir, "local.yaml");
  await writeFile(localProfile, JSON.stringify({ ...config, "mcp-servers": { pod: { url: url.href } } }));
  await local.connect(new StdioClientTransport({ command: process.execPath, args: [cli, "serve", localProfile] }));
  t.after(() => local.close());
  const result = await local.callTool({ name: "run_bash", arguments: {
    script: "pod.run_bash --script 'text.normalizeWhitespace --text hello' | text.normalizeWhitespace --text @stdin",
  } });
  assert.deepEqual(result.content, [{ type: "text", text: "hello" }]);

  await writeFile(profile, JSON.stringify({ ...config, "allow-unpublished-tools": false }));
  assert.ok(!(await a.client.callTool({ name: "toolring_reload" })).isError);
  const c = await connect();
  for (const { client } of [a, b, c]) {
    assert.ok(!(await client.listTools()).tools.some(tool => tool.name === "toolring_call"));
  }

  const id = a.transport.sessionId!;
  await a.transport.terminateSession();
  assert.equal((await fetch(url, { headers: { "mcp-session-id": id } })).status, 404);
  assert.ok((await b.client.listTools()).tools.length);
});

test("stateless HTTP serves independent POST requests and sends progress on the calling request", { timeout: 20_000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), "toolring-stateless-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const profile = join(dir, "tools.yaml");
  const tool = { name: "report", description: "Report progress", handler: "./report.mjs", params: [{ name: "label" }] };
  await writeFile(join(dir, "report.mjs"), `
    export default async function ({ label }, { reportProgress }) {
      await reportProgress({ progress: 1, message: label });
      return label;
    }
  `);
  await writeFile(profile, JSON.stringify({ tools: [tool], "bash-policy": { rules: [{ command: "report", action: "confirm" }] } }));
  const stdio = spawnSync(process.execPath, [cli, "serve", profile, "--stateless"], { encoding: "utf8", timeout: 5000 });
  assert.equal(stdio.status, 2);
  assert.match(stdio.stderr, /--stateless requires --transport http/);
  const url = await startServer(t, profile, "--stateless");
  for (const method of ["GET", "DELETE", "PUT"]) {
    const res = await fetch(url, { method, headers: { accept: "text/event-stream" } });
    assert.equal(res.status, 405);
    assert.equal(res.headers.get("allow"), "POST");
  }
  assert.equal((await fetch(url, { headers: { origin: "https://unrelated.example" } })).status, 403);
  const clients = await Promise.all(["first", "second"].map(async name => {
    const client = new Client({ name, version: "1" }, { capabilities: { elicitation: { form: {} } } });
    const transport = new StreamableHTTPClientTransport(url);
    await client.connect(transport);
    t.after(() => client.close());
    assert.equal(transport.sessionId, undefined);
    assert.equal(client.getServerCapabilities()?.tools?.listChanged, false);
    const messages: string[] = [];
    const result = await client.callTool({ name: "report", arguments: { label: name } }, undefined, {
      onprogress: event => { if (event.message) messages.push(event.message); },
    });
    assert.deepEqual(messages, [name]);
    assert.deepEqual(result.content, [{ type: "text", text: name }]);
    return client;
  }));
  const guarded = await clients[0].callTool({ name: "run_bash", arguments: { script: "report --label guarded" } });
  assert.ok(guarded.isError);
  assert.match(JSON.stringify(guarded.content), /requires user confirmation/);
  await writeFile(profile, JSON.stringify({ tools: [{ ...tool, name: "renamed" }] }));
  assert.ok(!(await clients[0].callTool({ name: "toolring_reload", arguments: {} })).isError);
  for (const client of clients) {
    const names = (await client.listTools()).tools.map(t => t.name);
    assert.ok(names.includes("renamed"));
    assert.ok(!names.includes("report"));
  }
});

test("serve negotiates HTTPS and requires a trusted client certificate when given a CA", { timeout: 20_000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), "toolring-tls-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const profile = join(dir, "tools.yaml");
  await writeFile(profile, "tools: []");
  await writeFile(join(dir, "openssl.cnf"), `[req]
distinguished_name = dn
[dn]
[server]
subjectAltName = IP:127.0.0.1
[ca]
basicConstraints = critical,CA:TRUE
[client]
extendedKeyUsage = clientAuth
`);
  const openssl = (...args: string[]) => execFileSync("openssl", args, { cwd: dir, stdio: "pipe" });
  for (const name of ["server", "ca"]) {
    openssl("req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", `/CN=${name}`,
      "-config", "openssl.cnf", "-extensions", name, "-keyout", `${name}.key`, "-out", `${name}.crt`);
  }
  openssl("req", "-new", "-newkey", "rsa:2048", "-nodes", "-subj", "/CN=client", "-config", "openssl.cnf",
    "-keyout", "client.key", "-out", "client.csr");
  openssl("x509", "-req", "-in", "client.csr", "-CA", "ca.crt", "-CAkey", "ca.key", "-set_serial", "2",
    "-days", "1", "-extfile", "openssl.cnf", "-extensions", "client", "-out", "client.crt");

  const flags = ["--tls-cert", join(dir, "server.crt"), "--tls-key", join(dir, "server.key")];
  const ca = await readFile(join(dir, "server.crt"));
  const initialize = (url: URL, identity?: { cert: Buffer; key: Buffer }, origin = url.origin) =>
    new Promise<number | undefined>((resolve, reject) => {
      const req = httpsRequest(url, {
        method: "POST", agent: false, ca, ...identity,
        headers: { origin, "content-type": "application/json", accept: "application/json, text/event-stream" },
      }, res => {
        res.resume();
        resolve(res.statusCode);
      });
      req.on("error", reject);
      req.end(JSON.stringify({ jsonrpc: "2.0", method: "initialize", id: 1,
        params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "test", version: "1" } } }));
    });
  const https = await startServer(t, profile, ...flags);
  assert.equal(https.protocol, "https:");
  assert.equal(await initialize(https), 200);
  assert.equal(await initialize(https, undefined, `http://${https.host}`), 403);

  const passphrase = " test passphrase with spaces ";
  const encryptedKey = join(dir, "encrypted.key");
  const passphraseFile = join(dir, "password.txt");
  const serverKey = createPrivateKey(await readFile(join(dir, "server.key")));
  await writeFile(encryptedKey, serverKey.export({ type: "pkcs8", format: "pem", cipher: "aes-256-cbc", passphrase }));
  const encryptedFlags = ["--tls-cert", join(dir, "server.crt"), "--tls-key", encryptedKey,
    "--tls-key-passphrase-file", passphraseFile, "--tls-ca", join(dir, "ca.crt")];
  await writeFile(passphraseFile, "incorrect-test-password\n");
  const invalid = spawnSync(process.execPath, [cli, "serve", profile, "--transport", "http", "--port=0", ...encryptedFlags],
    { encoding: "utf8", timeout: 5000 });
  assert.equal(invalid.status, 1);
  assert.doesNotMatch(invalid.stderr, /incorrect-test-password|listening on/);
  await writeFile(passphraseFile, passphrase + "\r\n");
  const mtls = await startServer(t, profile, ...encryptedFlags);
  await assert.rejects(initialize(mtls));
  await assert.rejects(initialize(mtls, { cert: ca, key: await readFile(join(dir, "server.key")) }));
  assert.equal(await initialize(mtls, {
    cert: await readFile(join(dir, "client.crt")), key: await readFile(join(dir, "client.key")),
  }), 200);
});
