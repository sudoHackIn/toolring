import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { z } from "zod";
import { parseConfig } from "../src/config.js";
import { createServer } from "../src/server.js";

test("the scoped profile checks actual kubectl patch arguments and pins Jenkins on all routes",
  { skip: process.platform === "win32" }, async t => {
  const dir = await mkdtemp(join(tmpdir(), "scoped-writes-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, "kubectl"), '#!/bin/sh\nprintf "%s\\n" "$@"\n', { mode: 0o755 });
  const path = resolve("examples/scoped-writes.yaml");
  const registry = new Map([["postgres", async () => ({ execute_sql() { throw new Error("unexpected SQL"); }, connection: {
    schema: z.object({}).passthrough(), connect() { throw new Error("unexpected database call"); },
  } })]]);
  const cfg = parseConfig(await readFile(path, "utf8"), registry);
  const server = await createServer(cfg, { registry, configPath: path, env: { PATH: dir + delimiter + process.env.PATH } });
  const client = new Client({ name: "scoped", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  await client.connect(b);
  t.after(() => client.close());
  const run = (script: string, vars?: Record<string, string>) => client.callTool({ name: "run_bash", arguments: { script, vars } });
  const kubectl = "kubectl --context staging --namespace mobile patch configmap app-settings --type=json --patch";
  const replace = (path: string, value: unknown) => ({ op: "replace", path, value });
  const valid = replace("/data/logLevel", "debug");
  const patch = JSON.stringify([valid, replace("/data/banner", "ok")]);
  assert.match(JSON.stringify((await run(kubectl + ' "$PATCH"', { PATCH: patch })).content), /debug/);
  for (const script of [
    'kubectl patch cm app-settings --patch="$PATCH" --type json -n mobile --context=staging',
    'kubectl -n=mobile patch --type=json configmaps --context staging app-settings -p "$PATCH"',
  ]) {
    const result = await run(script, { PATCH: patch });
    assert.ok(!result.isError, JSON.stringify(result.content));
  }
  for (const script of [
    'kubectl patch cm app-settings -n mobile --namespace=other --type=json -p "$PATCH" --context staging',
    'kubectl patch cm app-settings --type=json -p "$PATCH" --context staging',
    'kubectl patch cm app-settings -n mobile --type=json -p "$PATCH" --context staging --subresource=status',
    'kubectl patch cm app-settings -n mobile --type=json -p "$PATCH" --context staging extra',
  ]) assert.ok((await run(script, { PATCH: patch })).isError, script);
  for (const bad of [
    JSON.stringify([valid, replace("/data/other", "x")]), JSON.stringify([replace("/data", { logLevel: "x" })]),
    JSON.stringify([{ ...valid, op: "add" }]), JSON.stringify([{ ...valid, from: "/data/other" }]),
    JSON.stringify([replace("/data/banner", null)]), '[]', '{}',
    '[{"op":"replace","path":"/data/other","path":"/data/banner","value":"x"}]',
  ]) assert.ok((await run(kubectl + ' "$PATCH"', { PATCH: bad })).isError, bad);
  for (const script of [kubectl.replace("app-settings", "other"), kubectl.replace("mobile", "prod"),
    kubectl.replace("--type=json", "--type=merge"), kubectl + " --patch-file=file"]) {
    assert.ok((await run(script + ' "$PATCH"', { PATCH: patch })).isError);
  }
  assert.ok((await run("jenkins_info --job mobile/app --field fullName | " + kubectl + " @stdin")).isError);
  const pod = kubectl.replace("configmap app-settings", "pod worker-1") + ' "$PATCH"';
  const label = { PATCH: JSON.stringify([replace("/metadata/labels/reviewed", "yes")]) };
  assert.ok(!(await run(pod, label)).isError);
  assert.ok((await run(pod.replace("worker-1", "other"), label)).isError);
  assert.ok((await run(pod, { PATCH: patch })).isError);
  assert.ok((await run("kubectl edit pod worker-1")).isError);
  assert.ok(!(await run("jenkins_info --job mobile/app --field fullName | jenkins_build --job @stdin")).isError);
  for (const args of [{ job: "other" }, { job: "mobile/app", script: "extra" }]) {
    const direct = await client.callTool({ name: "toolring_call", arguments: { call: "jenkins.buildJob", args } });
    assert.ok(direct.isError);
  }
  assert.ok((await client.callTool({ name: "jenkins_build", arguments: { job: "other" } })).isError);
});
