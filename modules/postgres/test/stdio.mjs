import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const cli = createRequire(import.meta.url).resolve("@sudohackin/toolring-mcp/dist/index.js");
const file = name => fileURLToPath(new URL("../" + name, import.meta.url));
const docker = (...args) => execFileSync("docker", args, { encoding: "utf8" }).trim();

test("aliases share a pool within a profile and keep separate PostgreSQL settings", async () => {
  const { prepareConnections } = await import("@sudohackin/toolring-mcp/dist/connections.js");
  const registry = new Map([["postgres", () => import("../dist/index.js")]]);
  const base = { module: "postgres", host: "localhost", username: "writer", password: "fixture" };
  const cfg = { tools: [], connections: {
    reader: base,
    writer: { ...base, schema: "app", accessMode: "schema-dml", statementTimeoutMs: 200 },
    rotated: { ...base, password: "rotated" },
    smaller: { ...base, poolMax: 1 },
    otherDb: { ...base, database: "reports" },
  } };
  const aliases = await prepareConnections(cfg, { registry });
  const get = name => aliases.get(name).getClient();
  const [reader, writer] = await Promise.all([get("reader"), get("writer")]);
  assert.equal(reader.pool, writer.pool);
  assert.equal(reader.settings.accessMode, "restricted");
  assert.equal(writer.settings.accessMode, "schema-dml");
  assert.equal(writer.settings.schema, "app");
  assert.equal(writer.settings.statementTimeoutMs, 200);
  for (const name of ["rotated", "smaller", "otherDb"]) {
    assert.notEqual((await get(name)).pool, writer.pool);
  }
  const reloaded = await prepareConnections(cfg, { registry });
  assert.notEqual((await reloaded.get("reader").getClient()).pool, reader.pool);
});

test("native psql queries use the pg driver from the CLI and run_bash", async t => {
  const container = docker("run", "--rm", "-d", "-e", "POSTGRES_PASSWORD=fixture",
    "-p", "127.0.0.1::5432", "postgres:16-bookworm");
  t.after(() => docker("stop", container));
  docker("exec", container, "sh", "-ec",
    "for i in $(seq 1 30); do pg_isready -h 127.0.0.1 -U postgres && exit 0; sleep 1; done; exit 1");
  // Both entry points must use pg even when the psql executable is unavailable.
  const port = docker("port", container, "5432/tcp").split(":").at(-1);
  const psqlEnv = { TOOLRING_POSTGRES_URL: `postgresql://postgres:fixture@127.0.0.1:${port}/postgres`, PATH: "" };
  const psqlProfile = file("psql.yaml");
  const query = "SELECT 42 AS id, current_database() AS db";
  const expected = { results: [[{ id: 42, db: "postgres" }]] };
  const cliResult = execFileSync(process.execPath, [cli, "-f", psqlProfile, "call", "psql", "--", "-U", "postgres", "-c", query],
    { env: psqlEnv, encoding: "utf8" });
  assert.deepEqual(JSON.parse(cliResult), expected);
  const psqlClient = new Client({ name: "psql-integration", version: "1" });
  try {
    await psqlClient.connect(new StdioClientTransport({ command: process.execPath, args: [cli, "serve", psqlProfile], env: psqlEnv }));
    const result = await psqlClient.callTool({ name: "run_bash", arguments: { script: `psql -c '${query}'` } });
    assert.ok(!result.isError, result.content[0].text);
    assert.deepEqual(JSON.parse(result.content[0].text), expected);
  } finally {
    await psqlClient.close();
  }
});

test("both profiles run against a disposable PostgreSQL 16 with HypoPG and pg_stat_statements", async t => {
  const container = docker("run", "--rm", "-d", "-e", "POSTGRES_PASSWORD=fixture_admin",
    "-p", "127.0.0.1::5432", "-p", "127.0.0.1::16432", "postgres:16-bookworm", "-c", "shared_preload_libraries=pg_stat_statements");
  t.after(() => docker("stop", container));
  docker("exec", container, "sh", "-ec",
    "apt-get update -qq && apt-get install -qq -y postgresql-16-hypopg pgbouncer >/dev/null && until pg_isready -h 127.0.0.1 -U postgres; do sleep 1; done");
  execFileSync("docker", ["exec", "-i", container, "psql", "-X", "-v", "ON_ERROR_STOP=1", "-U", "postgres"], {
    input: `CREATE EXTENSION pg_stat_statements;
      CREATE EXTENSION hypopg;
      CREATE ROLE fixture_reader LOGIN PASSWORD 'fixture_read';
      CREATE ROLE fixture_writer LOGIN PASSWORD 'fixture_write';
      CREATE ROLE fixture_ddl LOGIN PASSWORD 'fixture_ddl';
      CREATE SCHEMA fixture AUTHORIZATION fixture_ddl;
      CREATE TABLE orders (id integer PRIMARY KEY, bucket integer NOT NULL DEFAULT 42);
      INSERT INTO orders SELECT n,n FROM generate_series(1,15000) n;
      ANALYZE orders;
      CREATE VIEW order_ids AS SELECT id FROM orders;
      CREATE SEQUENCE order_seq;
      GRANT USAGE ON SEQUENCE order_seq TO fixture_reader;
      GRANT SELECT ON orders, order_ids TO fixture_reader;
      GRANT SELECT, UPDATE (bucket) ON orders TO fixture_writer;`,
  });
  const port = docker("port", container, "5432/tcp").split(":").at(-1);
  const env = {
    TOOLRING_POSTGRES_READER_PASSWORD: "fixture_read",
    TOOLRING_POSTGRES_URL: `postgresql://fixture_reader:fixture_read@127.0.0.1:${port}/postgres`,
    TOOLRING_POSTGRES_UPDATE_URL: `postgresql://fixture_writer:fixture_write@127.0.0.1:${port}/postgres`,
    TOOLRING_POSTGRES_DDL_URL: `postgresql://fixture_ddl:fixture_ddl@127.0.0.1:${port}/postgres`,
  };
  async function checkTimeoutLimit(client, name, args = {}) {
    const result = await client.callTool({ name, arguments: { ...args, statementTimeoutMs: 30001 } });
    assert.ok(result.isError, name);
    assert.match(result.content[0].text, /exceeds the connection limit/, name);
  }
  async function checkProfile(profile, check, cwd, serverEnv = env) {
    const args = [profile, "--registry", file("registry.mjs")];
    execFileSync(process.execPath, [cli, "validate", ...args], { env: { PATH: process.env.PATH } });
    const client = new Client({ name: "postgres-module-test", version: "1" });
    try {
      await client.connect(new StdioClientTransport({ command: process.execPath, args: [cli, "serve", ...args], env: serverEnv, cwd }));
      const call = async (name, args = {}) => {
        const result = await client.callTool({ name, arguments: args });
        assert.ok(!result.isError, result.content[0].text);
        return JSON.parse(result.content[0].text);
      };
      await check(client, call);
    } finally {
      await client.close();
    }
  }
  await checkProfile(file("profile.yaml"), async (client, call) => {
    const { operations } = await call("toolring_catalog", { module: "postgres" });
    assert.equal(operations.length, 13);
    assert.ok(operations.every(op => op.description && op.params.some(p => p.name === "statementTimeoutMs") && op.example));
    const select = operations.find(op => op.call === "postgres.execute_select");
    assert.deepEqual(select.publishedAs, []);
    assert.deepEqual(select.example, { sql: ["SELECT 1"] });
    assert.ok(select.params.some(p => p.name === "sql" && p.type === "string[]" && p.required));
    await checkTimeoutLimit(client, "postgres_describe_table", { table: "orders" });
    assert.deepEqual((await client.listTools()).tools.map(t => t.name).sort(), ["postgres_describe_table", "toolring_catalog", "toolring_reload"]);
    assert.equal((await call("postgres_describe_table", { table: "orders" }))[1].column_default, "42");
  });
  docker("exec", container, "psql", "-v", "ON_ERROR_STOP=1", "-U", "postgres", "-c",
    "CREATE SCHEMA app; CREATE TABLE app.jobs (id integer primary key); GRANT USAGE ON SCHEMA app TO fixture_writer; GRANT SELECT, INSERT, UPDATE, DELETE ON app.jobs TO fixture_writer;");
  await checkProfile(file("../../examples/scoped-writes.yaml"), async (client, call) => {
    const direct = (op, sql) => client.callTool({ name: "toolring_call", arguments: {
      call: "postgres." + op, connection: "app_writer", args: { sql },
    } });
    assert.deepEqual((await call("app_dml", { sql: [
      "INSERT INTO jobs VALUES (1)", "UPDATE app.jobs SET id=2",
      "MERGE INTO jobs t USING (SELECT 2 AS id) s ON t.id=s.id WHEN MATCHED THEN UPDATE SET id=3",
      "DELETE FROM jobs WHERE id=3 RETURNING id",
    ] })).results.at(-1), [{ id: 3 }]);
    assert.ok(!(await direct("execute_update", ["UPDATE jobs SET id=4"])).isError);
    for (const sql of ["UPDATE postgres.app.jobs SET id=4", "DELETE FROM public.orders",
      "WITH changed AS (DELETE FROM public.orders RETURNING id) INSERT INTO app.jobs SELECT id FROM changed",
      "CREATE TABLE app.other(id integer)"]) {
      assert.ok((await direct("execute_sql", ["INSERT INTO app.jobs VALUES (99)", sql])).isError);
    }
    // The writer has UPDATE on this column. Both entry points must reject the explicit schema.
    for (const op of ["execute_update", "execute_sql"]) {
      const denied = await direct(op, ["UPDATE public.orders SET bucket=0 WHERE false"]);
      assert.ok(denied.isError, op);
      assert.match(denied.content[0].text, /DML targets must be unqualified or qualified with the configured schema/);
    }
    const deniedDdl = await direct("execute_ddl", ["CREATE TABLE app.other(id integer)"]);
    assert.ok(deniedDdl.isError);
    assert.match(deniedDdl.content[0].text, /Call policy denied postgres\.execute_ddl/);
    assert.deepEqual((await call("app_dml", { sql: ["DELETE FROM app.jobs RETURNING id"] })).results, [[]]);
    const pipe = await client.callTool({ name: "run_bash", arguments: {
      script: `app_dml --sql '["INSERT INTO app.jobs VALUES (1) RETURNING id"]'`,
    } });
    assert.ok(!pipe.isError, JSON.stringify(pipe.content));
  }, undefined, { TOOLRING_APP_WRITER_URL: env.TOOLRING_POSTGRES_UPDATE_URL });
  execFileSync("docker", ["exec", "-i", "-u", "postgres", container, "sh", "-ec",
    "cat >/tmp/fixture-pgbouncer.ini && pgbouncer -d /tmp/fixture-pgbouncer.ini"], {
    input: `[databases]
postgres = host=127.0.0.1 port=5432 dbname=postgres user=fixture_reader password=fixture_read
[pgbouncer]
listen_addr = 0.0.0.0
listen_port = 16432
pool_mode = transaction
auth_type = any
pidfile = /tmp/fixture-pgbouncer.pid
logfile = /tmp/fixture-pgbouncer.log
`,
  });
  const proxyPort = docker("port", container, "16432/tcp").split(":").at(-1);
  await checkProfile(file("all-tools.yaml"), async (client, call) => {
    const showTimeout = "SELECT current_setting('statement_timeout') AS timeout";
    assert.deepEqual(await call("execute_select", { sql: [showTimeout, showTimeout], statementTimeoutMs: 1500 }),
      { results: [[{ timeout: "1500ms" }], [{ timeout: "1500ms" }]] });
    for (const statementTimeoutMs of [0, -1, 1.5, 30001]) {
      assert.ok((await client.callTool({ name: "execute_select", arguments: { sql: [showTimeout], statementTimeoutMs } })).isError);
    }
    const cancelled = await client.callTool({ name: "execute_select", arguments: {
      sql: ["SELECT count(*) FROM generate_series(1, 1000000)"], statementTimeoutMs: 1,
    } });
    assert.ok(cancelled.isError);
    assert.match(cancelled.content[0].text, /statement timeout/);
    assert.deepEqual(await call("execute_select", { sql: [showTimeout] }), { results: [[{ timeout: "30s" }]] });
    assert.ok((await call("list_schemas")).some(s => s.schema_name === "public"));
  }, undefined, { TOOLRING_POSTGRES_URL: `postgresql://fixture_reader@127.0.0.1:${proxyPort}/postgres` });
  await checkProfile(file("all-tools.yaml"), async (client, call) => {
    assert.deepEqual((await client.listTools()).tools.map(t => t.name).sort(), [
      "analyze_db_health", "execute_select", "execute_update", "explain_query", "get_object_details", "get_top_queries", "list_objects", "list_schemas", "toolring_catalog", "toolring_reload",
    ]);
    for (const [name, args] of Object.entries({
      list_schemas: {}, list_objects: {}, get_object_details: { object_name: "orders" },
      explain_query: { sql: "SELECT 1" }, analyze_db_health: {}, get_top_queries: {},
      execute_update: { sql: ["UPDATE orders SET bucket = bucket WHERE false"] },
    })) await checkTimeoutLimit(client, name, args);
    assert.ok((await call("list_schemas")).some(s => s.schema_name === "public"));
    for (const [object_type, object_name] of [["table", "orders"], ["view", "order_ids"], ["sequence", "order_seq"], ["extension", "hypopg"]]) {
      assert.ok((await call("list_objects", { object_type })).some(o => o.name === object_name));
      assert.ok(Object.keys(await call("get_object_details", { object_type, object_name })).length);
    }
    const sql = "SELECT * FROM orders WHERE bucket = 100";
    assert.equal((await call("execute_select", { sql: [sql] })).results[0][0].id, 100);
    const update = "UPDATE orders SET bucket = 41 WHERE id = 1";
    assert.deepEqual(await call("execute_update", { sql: [update] }), { results: [{ command: "UPDATE", rowCount: 1 }] });
    assert.deepEqual(await call("execute_update", { sql: [update + " RETURNING bucket"] }), { results: [[{ bucket: 41 }]] });
    const select = "SELECT bucket FROM orders WHERE id = 1";
    const bump = "UPDATE orders SET bucket = bucket + 1 WHERE id = 1 RETURNING bucket";
    assert.deepEqual(await call("execute_update", { sql: [bump, bump] }), { results: [[{ bucket: 42 }], [{ bucket: 43 }]] });
    for (const invalid of [bump, [bump, select], [bump, "UPDATE orders SET bucket = 1/0 WHERE id = 1"],
      [], [bump, ""], [bump, 42], [bump + "; " + bump]]) {
      assert.ok((await client.callTool({ name: "execute_update", arguments: { sql: invalid } })).isError);
    }
    assert.deepEqual(await call("execute_select", { sql: [select] }), { results: [[{ bucket: 43 }]] });
    assert.ok((await client.callTool({ name: "execute_select", arguments: { sql: [select, bump] } })).isError);
    await call("execute_update", { sql: [update] });
    for (const [name, sql] of [
      ["execute_select", update], ["execute_select", "SELECT 1; SELECT 2"],
      ["execute_update", "SELECT 1"], ["execute_update", "DELETE FROM orders"],
      ["execute_update", "WITH changed AS (DELETE FROM orders RETURNING id) UPDATE orders SET bucket = 0"],
      ["execute_select", "WITH changed AS (UPDATE orders SET bucket = 0 RETURNING id) SELECT * FROM changed"],
    ]) {
      assert.ok((await client.callTool({ name, arguments: { sql: [sql] } })).isError);
    }
    assert.deepEqual(await call("execute_select", { sql: [select] }), { results: [[{ bucket: 41 }]] });
    assert.ok((await call("explain_query", { sql, analyze: true }))["Execution Time"] >= 0);
    const simulated = await call("explain_query", {
      sql: "SELECT * FROM orders WHERE bucket = $1",
      hypothetical_indexes: JSON.stringify([{ table: "orders", columns: ["bucket"] }]),
    });
    assert.match(JSON.stringify(simulated.Plan), /Index/);
    assert.equal((await call("explain_query", { sql })).Plan["Node Type"], "Seq Scan");
    const health = await call("analyze_db_health");
    assert.equal(Object.keys(health).length, 7);
    assert.deepEqual(health.index.duplicate, []);
    assert.ok((await call("get_top_queries", { limit: 3 })).length);
  });

  const dir = await mkdtemp(join(tmpdir(), "postgres-sql-file-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const queryFile = join(dir, "report.sql");
  const profile = join(dir, "tools.yaml");
  // This role can change both schemas, so a PostgreSQL permission error cannot mask a policy failure.
  docker("exec", container, "psql", "-v", "ON_ERROR_STOP=1", "-U", "postgres", "-c",
    "GRANT USAGE, CREATE ON SCHEMA app TO fixture_ddl; SET ROLE fixture_ddl; CREATE TABLE fixture.keep (id int); CREATE TABLE app.parent (id int); CREATE TABLE fixture.child () INHERITS (app.parent);");
  await checkProfile(file("schema-ddl.yaml"), async (client, call) => {
    const run = sql => client.callTool({ name: "execute_ddl", arguments: { sql } });
    const create = "CREATE TABLE app.migration (id int PRIMARY KEY, label text DEFAULT 'ready')";
    for (const bad of [
      "CREATE TABLE fixture.unwanted (id int)", "CREATE TABLE unqualified ()",
      "ALTER TABLE fixture.keep ADD COLUMN bad int", "ALTER TABLE app.migration SET SCHEMA fixture",
      "DROP TABLE app.migration, fixture.keep", "DROP TABLE app.migration CASCADE",
      "ALTER TABLE app.migration DROP COLUMN id CASCADE",
      "ALTER TABLE app.migration ADD COLUMN n int DEFAULT (random() * 10)",
      "ALTER TABLE app.migration ADD COLUMN counter int GENERATED BY DEFAULT AS IDENTITY (SEQUENCE NAME fixture.counter)",
      "CREATE TABLE app.inherited () INHERITS (fixture.keep)",
      "ALTER TABLE app.parent ADD COLUMN should_not_propagate text",
      "DELETE FROM app.jobs", "DO $$ BEGIN NULL; END $$",
    ]) {
      const result = await run([create, bad]);
      assert.ok(result.isError, bad);
      assert.match(result.content[0].text, /scoped DDL|configured schema|supported DDL|ordinary table/i);
    }
    const result = await call("execute_ddl", { sql: [
      create, "ALTER TABLE app.migration ADD COLUMN note text",
      "ALTER TABLE app.migration RENAME COLUMN note TO title",
      "CREATE INDEX migration_title_idx ON app.migration (title)",
      "ALTER TABLE app.migration DROP COLUMN title", "DROP TABLE app.migration",
    ] });
    assert.equal(result.results.length, 6);
  });
  const scopedSettings = { module: "postgres", url: env.TOOLRING_POSTGRES_DDL_URL, urlEnv: "UNUSED_URL", accessMode: "schema-ddl", schema: "app" };
  await writeFile(profile, JSON.stringify({ connections: { scoped: scopedSettings }, tools: [], "allow-unpublished-tools": true }));
  await writeFile(queryFile, "CREATE TABLE fixture.unwanted (id integer)");
  await checkProfile(profile, async client => {
    for (const [op, args] of [
      ["execute_sql", { sql: ["CREATE TABLE fixture.unwanted (id integer)"] }],
      ["execute_sql_file", { file: "report.sql" }],
      ["execute_update", { sql: ["UPDATE fixture.keep SET id=0"] }],
      ["execute_ddl", { sql: ["DROP TABLE fixture.keep"] }],
    ]) {
      const result = await client.callTool({ name: "toolring_call", arguments: { call: "postgres." + op, connection: "scoped", args } });
      assert.ok(result.isError, op);
      if (op === "execute_ddl") assert.match(result.content[0].text, /in the configured schema/);
    }
  }, dir);
  await checkProfile(file("ddl.yaml"), async (client, call) => {
    await checkTimeoutLimit(client, "execute_ddl", { sql: ["CREATE TABLE fixture.timeout_probe (id int)"] });
    const { tools } = await client.listTools();
    const ddl = tools.find(tool => tool.name === "execute_ddl");
    assert.deepEqual(ddl.inputSchema.required, ["sql"]);
    const { type, items, minItems } = ddl.inputSchema.properties.sql;
    assert.deepEqual({ type, items, minItems }, { type: "array", items: { type: "string" }, minItems: 1 });
    assert.ok(!tools.some(tool => ["execute_sql", "execute_update"].includes(tool.name)));
    for (const sql of ["CREATE TABLE fixture.a (); DROP TABLE fixture.a", [], [42]]) {
      assert.ok((await client.callTool({ name: "execute_ddl", arguments: { sql } })).isError);
    }
    for (const sql of [
      "CREATE TABLE fixture.items (id integer)",
      "ALTER TABLE fixture.items ADD COLUMN label text",
      "ALTER TABLE fixture.items RENAME COLUMN label TO title",
      "CREATE INDEX items_idx ON fixture.items (title)",
      "CREATE VIEW fixture.titles AS SELECT title FROM fixture.items",
      "CREATE SEQUENCE fixture.ids", "ALTER SEQUENCE fixture.ids INCREMENT BY 2",
      "DROP VIEW fixture.titles", "DROP INDEX fixture.items_idx", "DROP SEQUENCE fixture.ids",
      "DROP TABLE fixture.items",
    ]) assert.equal((await call("execute_ddl", { sql: [sql] })).results[0].command, sql.split(" ")[0]);
    for (const sql of ["UPDATE orders SET bucket = 0", "SELECT 1", "DROP ROLE fixture_reader",
      "TRUNCATE orders", "BEGIN", "DO $$ BEGIN NULL; END $$", "CREATE TABLE fixture.a (); SELECT 1",
      "CREATE TABLE fixture.a (); COMMIT"]) {
      const result = await client.callTool({ name: "execute_ddl", arguments: { sql: [sql] } });
      assert.ok(result.isError);
      assert.match(result.content[0].text, /Expected (supported DDL|exactly one SQL statement)/);
    }
    const create = "CREATE TABLE fixture.batch (label text DEFAULT 'до;после')";
    const failed = await client.callTool({ name: "execute_ddl", arguments: {
      sql: [create, "CREATE INDEX batch_idx ON fixture.batch (missing)"],
    } });
    assert.ok(failed.isError);
    assert.match(failed.content[0].text, /column "missing" does not exist/);
    // Creating the same table again succeeds only if the failed batch rolled back.
    const batch = await call("execute_ddl", { sql: [create, "CREATE INDEX batch_idx ON fixture.batch (label)"] });
    assert.deepEqual(batch.results.map(result => result.command), ["CREATE", "CREATE"]);
    const drops = await call("execute_ddl", { sql: ["DROP INDEX fixture.batch_idx", "DROP TABLE fixture.batch"] });
    assert.deepEqual(drops.results.map(result => result.command), ["DROP", "DROP"]);
    const denied = await client.callTool({ name: "execute_ddl", arguments: { sql: ["ALTER TABLE public.orders ADD COLUMN forbidden int"] } });
    assert.ok(denied.isError);
    assert.match(denied.content[0].text, /must be owner/);
  });
  await writeFile(profile, (await readFile(file("ddl.yaml"), "utf8")).replace("accessMode: unrestricted", "accessMode: restricted"));
  await checkProfile(profile, async client => {
    const denied = await client.callTool({ name: "execute_ddl", arguments: { sql: ["CREATE TABLE fixture.items (id int)"] } });
    assert.ok(denied.isError);
    assert.match(denied.content[0].text, /requires a connection with accessMode: unrestricted/);
  });
  const reader = { module: "postgres", urlEnv: "TOOLRING_POSTGRES_URL" };
  await writeFile(profile, JSON.stringify({
    connections: { normal: reader, reports: { ...reader, poolMax: 2, statementTimeoutMs: 1250, connectionTimeoutMs: 8000 } },
    tools: ["normal", "reports"].map(connection => ({
      name: connection, description: "Check the connection timeout setting", connection,
      call: "postgres.execute_select", params: [{ name: "sql", type: "string[]", required: true }],
    })),
  }));
  await checkProfile(profile, async (_client, call) => {
    const args = { sql: ["SELECT current_setting('statement_timeout') AS timeout"] };
    assert.deepEqual(await call("reports", args), { results: [[{ timeout: "1250ms" }]] });
    assert.deepEqual(await call("normal", args), { results: [[{ timeout: "30s" }]] });
  }, dir, { TOOLRING_POSTGRES_URL: `postgresql://fixture_reader@127.0.0.1:${proxyPort}/postgres` });
  await writeFile(queryFile, "SELECT bucket, current_setting('application_name') AS app FROM orders WHERE id = 1;");
  await writeFile(profile, JSON.stringify({
    connections: { reports: { module: "postgres", host: "127.0.0.1", port: Number(port), database: "postgres",
      username: "fixture_reader", passwordEnv: "TOOLRING_POSTGRES_READER_PASSWORD",
      params: { application_name: "toolring" }, sqlFiles: { report: queryFile } } },
    tools: [{ name: "run_report", description: "Run a saved report", call: "postgres.execute_sql_file",
      connection: "reports", params: [{ name: "file", required: true }] }],
  }));
  await checkProfile(profile, async (client, call) => {
    assert.deepEqual(await call("run_report", { file: "report" }), [{ bucket: 41, app: "toolring" }]);
    for (const file of ["report.sql", queryFile, "../report.sql", "constructor"]) {
      assert.ok((await client.callTool({ name: "run_report", arguments: { file } })).isError);
    }
    await writeFile(queryFile, "SELECT 'до;после' AS label; -- ещё ;\n SELECT $$а;б$$ AS label");
    assert.deepEqual(await call("run_report", { file: "report" }), {
      results: [[{ label: "до;после" }], [{ label: "а;б" }]],
    });
    for (const sql of ["-- empty", "SELECT 1; UPDATE orders SET bucket = 0 WHERE id = 1"]) {
      await writeFile(queryFile, sql);
      assert.ok((await client.callTool({ name: "run_report", arguments: { file: "report" } })).isError);
    }
  }, dir);

  const reports = join(dir, "queries");
  await mkdir(reports);
  await writeFile(queryFile, "SELECT 1");
  await writeFile(join(reports, "count.sql"), "SELECT 42 AS total");
  await symlink(queryFile, join(reports, "outside.sql"));
  for (const settings of [{}, { sqlDirectory: reports }]) {
    await writeFile(profile, JSON.stringify({
      connections: { pg: { module: "postgres", urlEnv: "TOOLRING_POSTGRES_URL", ...settings } },
      tools: [{ name: "execute_sql_file", description: "Run a SQL file", call: "postgres.execute_sql_file",
        connection: "pg", params: [{ name: "file", required: true }] }],
    }));
    await checkProfile(profile, async (client, call) => {
      assert.deepEqual(await call("execute_sql_file", { file: "count.sql" }), [{ total: 42 }]);
      for (const file of ["../report.sql", "outside.sql", queryFile, "profile.yaml"]) {
        assert.ok((await client.callTool({ name: "execute_sql_file", arguments: { file } })).isError);
      }
    }, settings.sqlDirectory ? dir : reports);
  }

  await writeFile(profile, JSON.stringify({
    connections: { writer: { module: "postgres", urlEnv: "TOOLRING_POSTGRES_UPDATE_URL", accessMode: "unrestricted" } },
    tools: [{ name: "run_sql", description: "Run SQL", call: "postgres.execute_sql",
      connection: "writer", params: [{ name: "sql", type: "string[]", required: true }, { name: "statementTimeoutMs", type: "number" }] },
    { name: "run_script", description: "Run a SQL script", call: "postgres.execute_sql_file",
      connection: "writer", params: [{ name: "file", required: true }, { name: "statementTimeoutMs", type: "number" }] },
    { name: "list_tables", description: "List tables", call: "postgres.listTables",
      connection: "writer", params: [{ name: "statementTimeoutMs", type: "number" }] }],
  }));
  await checkProfile(profile, async (client, call) => {
    const args = { file: "report.sql" };
    const select = "SELECT bucket FROM orders WHERE id = 1";
    await checkTimeoutLimit(client, "run_sql", { sql: [select] });
    await checkTimeoutLimit(client, "run_script", args);
    await checkTimeoutLimit(client, "list_tables");
    assert.deepEqual(await call("run_sql", { sql: ["UPDATE orders SET bucket = 47 WHERE id = 1", select] }),
      { results: [{ command: "UPDATE", rowCount: 1 }, [{ bucket: 47 }]] });
    assert.ok((await client.callTool({ name: "run_script", arguments: { file: ["report.sql"] } })).isError);
    await writeFile(queryFile, "UPDATE orders SET bucket = 42 WHERE id = 1; " + select);
    assert.deepEqual(await call("run_script", args), { results: [{ command: "UPDATE", rowCount: 1 }, [{ bucket: 42 }]] });
    for (const suffix of ["SELECT 1 / 0", "COMMIT", "COPY orders TO STDOUT"]) {
      await writeFile(queryFile, "UPDATE orders SET bucket = 99 WHERE id = 1; " + suffix);
      assert.ok((await client.callTool({ name: "run_script", arguments: args })).isError);
      await writeFile(queryFile, select);
      assert.deepEqual(await call("run_script", args), [{ bucket: 42 }]);
    }
  }, dir);
});
