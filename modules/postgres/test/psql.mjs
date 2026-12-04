import assert from "node:assert/strict";
import { test } from "node:test";
import { commandAdapters } from "../dist/index.js";
import { parseConfig, callConfiguredTool } from "@sudohackin/toolring-mcp/client";

const adapter = commandAdapters.psql;
const settings = { host: "db.test", port: 5433, database: "reports", username: "reader", schema: "app" };
const plan = (argv, connection = settings) => adapter.operation(adapter.bind(adapter.parse({ command: "psql", argv }), connection));

test("native SQL uses the operation for the PostgreSQL parse tree", () => {
  for (const [sql, accessMode, call] of [
    ["/* sample */ WITH s AS (SELECT ';') SELECT * FROM s;", "restricted", "execute_select"],
    ["WITH v AS (SELECT 1 AS id) UPDATE app.jobs SET id = v.id FROM v", "schema-dml", "execute_update"],
    ["DELETE FROM app.jobs WHERE false", "schema-dml", "execute_sql"],
    ["INSERT INTO app.jobs VALUES (1)", "schema-dml", "execute_sql"],
    ["ALTER TABLE app.jobs ADD COLUMN note text", "schema-ddl", "execute_ddl"],
  ]) {
    assert.deepEqual(plan(["--command=" + sql], { ...settings, accessMode }), { call, args: { sql: [sql] } });
  }
  for (const sql of ["SELECT 1; SELECT 2", "SELECT 1 INTO app.jobs", "BEGIN", "\\dt",
    "WITH changed AS (DELETE FROM app.jobs RETURNING id) SELECT id FROM changed"]) {
    assert.throws(() => plan(["-c", sql]));
  }
  assert.throws(() => plan(["-c", "UPDATE app.jobs SET id = 1"]), /accessMode/);
  assert.throws(() => plan(["-c", "DELETE FROM other.jobs"], { ...settings, accessMode: "schema-dml" }), /configured schema/);
});

test("connection selectors assert the target and never become driver options", () => {
  const sql = "SELECT 1";
  const argv = ["-hdb.test", "--port", "5433", "--dbname=reports", "-U", "reader", "-c" + sql];
  for (const connection of [settings, { url: "postgresql://reader:fixture@db.test:5433/reports" }]) {
    assert.deepEqual(plan(argv, connection), { call: "execute_select", args: { sql: [sql] } });
    for (const args of [["-h", "other"], ["-p5432"], ["-Uadmin"], ["-dother"]]) {
      assert.throws(() => plan(["-c", sql, ...args], connection), /conflicts/);
    }
  }
  for (const args of [["-c"], ["-c", sql, "-c", sql], ["-p", "0"], ["-f", "query.sql"],
    ["-h", "db.test", "--host=db.test"], ["--dbname=postgresql://other/db"], ["-d", "host=other"]]) {
    assert.throws(() => plan(["-c", sql, ...args]));
  }
  assert.throws(() => plan(["-p5432", "-c", sql], { host: "db.test" }), /not pinned/);
  assert.deepEqual(plan(["-c", sql], { urlEnv: "UNUSED_IN_DRY_RUN" }), { call: "execute_select", args: { sql: [sql] } });
});

test("psql goes through publication and tool policy before execution", async () => {
  const registry = new Map([["postgres", () => import("../dist/index.js")]]);
  const cfg = parseConfig(JSON.stringify({
    connections: { reports: { module: "postgres", ...settings, accessMode: "unrestricted" } },
    "tool-policy": { default: "deny", rules: [{ call: "postgres.execute_select", action: "allow" }] },
    tools: ["execute_select", "execute_update"].map(name => ({ name, call: "postgres." + name,
      description: name, connection: "reports", params: [{ name: "sql", type: "string[]", required: true }] })),
  }), registry);
  const run = sql => callConfiguredTool(cfg, "psql", ["-c", sql], { registry, dryRun: true });
  assert.match((await run("SELECT 1")).content[0].text, /postgres.execute_select/);
  await assert.rejects(run("UPDATE jobs SET id=1"), /policy denied/);
  await assert.rejects(run("DELETE FROM jobs"), /published tool/);
});
