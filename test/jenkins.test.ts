import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { parse, stringify } from "yaml";

const fixture = new URL("../../examples/jenkins/", import.meta.url);
const cli = fileURLToPath(new URL("../../bin/toolring.js", import.meta.url));

test("derive a build tool from a live module call and load it in the same MCP session", async t => {
  const cwd = mkdtempSync(path.join(tmpdir(), "toolring-jenkins-"));
  const client = new Client({ name: "build-profile-test", version: "1" });
  t.after(async () => {
    await client.close();
    rmSync(cwd, { recursive: true, force: true });
  });
  for (const file of ["jenkins.mjs", "app.json"]) {
    copyFileSync(new URL(file, fixture), path.join(cwd, file));
  }
  const modules = { jenkins: "./jenkins.mjs" };
  const configPath = path.join(cwd, "tools.yaml");
  writeFileSync(configPath, stringify({ "allow-unpublished-tools": true, modules, tools: [] }));
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: [cli, "serve", configPath], cwd,
  }));
  async function call(name: string, args = {}) {
    const result = await client.callTool({ name, arguments: args });
    assert.ok(!result.isError, JSON.stringify(result.content));
    assert.ok(Array.isArray(result.content));
    assert.equal(result.content[0].type, "text");
    return result.content[0].text;
  }

  const catalog = JSON.parse(await call("toolring_catalog", { module: "jenkins" }));
  const info = catalog.operations.find((op: { call: string }) => op.call === "jenkins.getJobInfo");
  assert.deepEqual(info.publishedAs, []);
  const job = JSON.parse(await call("toolring_call", { call: info.call, args: info.example }));
  assert.equal(job.fullName, "mobile/app");

  interface Definition {
    name: string;
    type: string;
    defaultParameterValue: { value: string | boolean };
    choices?: string[];
  }
  const definitions: Definition[] = job.property[0].parameterDefinitions;
  const params = definitions.map(({ name, type, defaultParameterValue, choices }) => {
    assert.ok(["ChoiceParameterDefinition", "StringParameterDefinition", "BooleanParameterDefinition"].includes(type));
    return {
      name, type: type === "BooleanParameterDefinition" ? "boolean" : "string",
      ...(choices && { enum: choices }), default: defaultParameterValue.value,
    };
  });
  const profile = { modules, tools: [{
    name: "build_app", description: "Собрать приложение mobile/app", call: "jenkins.buildJob",
    params: [{ name: "job", type: "string", enum: [job.fullName], default: job.fullName }, ...params],
  }] };
  assert.deepEqual(profile, parse(readFileSync(new URL("tools.yaml", fixture), "utf8")));
  writeFileSync(configPath, stringify(profile));
  assert.match(execFileSync(process.execPath, [cli, "validate", configPath], { encoding: "utf8" }), /valid/);
  assert.match(execFileSync(process.execPath, [cli, "inspect", configPath], { encoding: "utf8" }), /build_app.*jenkins.buildJob/);
  await call("toolring_reload");
  const { tools } = await client.listTools();
  assert.ok(!tools.some(tool => tool.name === "toolring_call"));
  assert.ok((await client.callTool({ name: "toolring_call", arguments: { call: info.call, args: info.example } })).isError);
  const build = tools.find(tool => tool.name === "build_app");
  assert.ok(build);
  assert.deepEqual(Object.keys(build.inputSchema.properties ?? {}), ["job", "branch", "target", "runTests"]);
  assert.deepEqual(JSON.parse(await call("build_app", { target: "ios", runTests: false })), {
    queued: false, job: "mobile/app", parameters: { branch: "main", target: "ios", runTests: false },
  });
  assert.deepEqual(JSON.parse(await call("build_app")).parameters, { branch: "main", target: "android", runTests: true });
  for (const args of [{ target: "web" }, { runTests: "false" }, { job: "other" }]) {
    assert.ok((await client.callTool({ name: "build_app", arguments: args })).isError);
  }
});
