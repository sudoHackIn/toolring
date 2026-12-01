import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { setTimeout } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import type { RequestOptions } from "@modelcontextprotocol/sdk/shared/protocol.js";
import type { ToolProgress } from "../src/module-contract.js";

const cli = fileURLToPath(new URL("../src/index.js", import.meta.url));

test("Node.js tools report progress per MCP call and clients can extend the deadline", { timeout: 20_000 }, async t => {
  const cwd = mkdtempSync(path.join(tmpdir(), "toolring-progress-"));
  const client = new Client({ name: "progress-test", version: "1" });
  t.after(async () => {
    await client.close();
    rmSync(cwd, { recursive: true, force: true });
  });
  writeFileSync(path.join(cwd, "progress.mjs"), `
    import { setTimeout } from "node:timers/promises";
    export default async function ({ label, delay }, { reportProgress }) {
      for (let progress = 1; progress < 4; progress++) {
        await setTimeout(delay);
        await reportProgress({ progress, total: 4, message: label + " " + progress });
      }
      await setTimeout(delay);
      return label;
    }
    export const connection = {
      schema: { safeParse: data => ({ success: true, data }) },
      connect(settings) { return settings; },
    };
    export async function first(_params, { reportProgress }) {
      await reportProgress({ progress: 1, message: "first" });
    }
    export async function second(_params, { connection, reportProgress }) {
      await reportProgress({ progress: 2, message: connection.label });
      await setTimeout(75);
      setTimeout(25).then(() => reportProgress({ progress: 3, message: "late" }));
      return connection.label;
    }
    export async function duplicate(_params, { reportProgress }) {
      await reportProgress({ progress: 1 });
      await setTimeout(75);
      await reportProgress({ progress: 1 });
    }
  `);
  writeFileSync(path.join(cwd, "tools.yaml"), `
modules: { demo: ./progress.mjs }
connections: { example: { module: demo, label: connected } }
tools:
  - name: paced
    description: Report progress while waiting
    handler: ./progress.mjs
    params:
      - { name: label, required: true }
      - { name: delay, type: number, required: true }
  - name: sequence
    description: Report progress across two steps
    steps:
      - call: demo.first
      - { call: demo.second, connection: example }
  - name: duplicate
    description: Attempt a duplicate progress update
    call: demo.duplicate
  `);
  const protocolErrors: Error[] = [];
  client.onerror = error => protocolErrors.push(error);
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: [cli, "serve", "tools.yaml"], cwd,
  }));

  function call(name: string, args: Record<string, unknown>, options?: RequestOptions) {
    return client.callTool({ name, arguments: args }, undefined, options);
  }
  const withoutReset: ToolProgress[] = [];
  await assert.rejects(call("paced", { label: "timeout", delay: 200 }, {
    timeout: 500, onprogress: update => withoutReset.push(update),
  }), /Request timed out/);
  assert.ok(withoutReset.length > 0 && withoutReset.length < 3);

  const messages = new Map<string, string[]>();
  await Promise.all(["alpha", "beta"].map(async label => {
    const events: string[] = [];
    messages.set(label, events);
    const result = await call("paced", { label, delay: 200 }, {
      timeout: 500,
      resetTimeoutOnProgress: true,
      onprogress: update => {
        assert.equal(update.total, 4);
        events.push(update.message ?? "");
      },
    });
    events.push(textOf(result));
  }));
  for (const [label, events] of messages) {
    assert.deepEqual(events, [1, 2, 3].map(step => `${label} ${step}`).concat(label));
  }

  const sequence: ToolProgress[] = [];
  assert.equal(textOf(await call("sequence", {}, { onprogress: update => sequence.push(update) })), "connected");
  assert.deepEqual(sequence, [{ progress: 1, message: "first" }, { progress: 2, message: "connected" }]);
  const invalid = await call("duplicate", {}, { onprogress: () => {} });
  assert.equal(invalid.isError, true);
  assert.match(textOf(invalid), /Progress must increase/);

  assert.equal(textOf(await call("paced", { label: "no token", delay: 1 })), "no token");
  await setTimeout(50);
  assert.deepEqual(protocolErrors, []);
});

function textOf(result: Record<string, unknown>): string {
  assert.ok(Array.isArray(result.content));
  const first = result.content[0];
  assert.equal(first?.type, "text");
  assert.equal(typeof first.text, "string");
  return first.text;
}
