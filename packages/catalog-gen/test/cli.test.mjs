import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import ts from "typescript";

const cli = fileURLToPath(new URL("../bin/catalog-gen.js", import.meta.url));

test("generate from a clean consumer and preserve the last usable output on errors", async t => {
  const cwd = await mkdtemp(join(tmpdir(), "catalog-consumer-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const options = { module: "NodeNext", target: "ES2022", strict: true, types: [], outDir: "dist" };
  await writeFile(join(cwd, "tsconfig.json"), JSON.stringify({ compilerOptions: options, include: ["*.ts"] }));
  await writeFile(join(cwd, "package.json"), '{"type":"module"}');
  await writeFile(join(cwd, "index.ts"), [
    'export { lookup as renamed, ping } from "./operations.js";',
    'export { operationMetadata } from "./generated.js";',
  ].join("\n"));
  const source = `
    throw new Error("the generator must not execute the module");
    interface Common {
      /** Maximum rows.
       * @defaultValue 2
       */
      limit?: number;
    }
    type Params = Common & { names: readonly string[]; mode?: "a" | "b"; active?: boolean };
    /** Look up names.
     * @example
     * \`\`\`json
     * {"names":["alpha"],"active":false}
     * \`\`\`
     */
    export function lookup(params: Params, ctx: { signal: unknown }) { return params; }
    /** Respond to a health check. */
    export const ping = () => "ok";
  `;
  const operations = join(cwd, "operations.ts");
  const out = join(cwd, "generated.ts");
  const generate = () => spawnSync(process.execPath, [cli, "--entry", "index.ts", "--out", "generated.ts"], { cwd, encoding: "utf8" });
  await writeFile(operations, source);
  const first = generate();
  assert.equal(first.status, 0, first.stderr);
  const good = await readFile(out, "utf8");
  const js = ts.transpile(good, { module: ts.ModuleKind.ESNext });
  await writeFile(join(cwd, "metadata.mjs"), js);
  const { operationMetadata } = await import(pathToFileURL(join(cwd, "metadata.mjs")).href);
  assert.deepEqual(Object.keys(operationMetadata).sort(), ["ping", "renamed"]);
  assert.deepEqual(operationMetadata.ping.params, []);
  assert.equal(operationMetadata.renamed.description, "Look up names.");
  const params = Object.fromEntries(operationMetadata.renamed.params.map(p => [p.name, p]));
  assert.deepEqual(params.limit, { name: "limit", type: "number", description: "Maximum rows.", required: false, default: 2 });
  assert.deepEqual(params.names, { name: "names", type: "string[]", required: true });
  assert.deepEqual(params.mode.enum, ["a", "b"]);
  assert.deepEqual(operationMetadata.renamed.example, { names: ["alpha"], active: false });

  for (const [invalid, reason] of [
    [source.replace('{"names":["alpha"],"active":false}', '{}'), /missing @example parameter names/],
    [source.replace("limit?: number", "limit?: Date"), /renamed.limit: unsupported parameter type/],
  ]) {
    await writeFile(operations, invalid);
    const run = generate();
    assert.notEqual(run.status, 0);
    assert.match(run.stderr, reason);
    assert.equal(await readFile(out, "utf8"), good);
  }
  await writeFile(operations, source.replace("Look up names.", "Read names."));
  assert.equal(generate().status, 0);
  assert.match(await readFile(out, "utf8"), /Read names\./);
  await writeFile(out, "export const custom = 1;");
  assert.match(generate().stderr, /Refusing to overwrite/);
  assert.equal(await readFile(out, "utf8"), "export const custom = 1;");
});
