# PostgreSQL operations for toolring

This package implements seven tools from Postgres MCP Pro in TypeScript on Node.js.
Each tool is a named export callable as `postgres.<name>`. An operator selects
the tools, descriptions, and parameters to publish in YAML. The package uses
`pg` to connect to PostgreSQL and a WebAssembly build of the PostgreSQL parser
to inspect SQL. The [upstream implementation](https://github.com/crystaldba/postgres-mcp/tree/507bbf1e5245616f04e4578000388b904b9f63b6/src/postgres_mcp)
and the [MIT notices](LICENSE) document the source.

## Install and connect

From the workspace root, install dependencies and build the CLI and operation
packages. Then pack the PostgreSQL module on its own.

```sh
pnpm install --frozen-lockfile
pnpm build
pnpm --filter @sudohackin/toolring-postgres pack
```

Install the tarball in the operator's project alongside a toolring build with
registry and connection support (commit `b6b2cec` or later). Set
`TOOLRING_POSTGRES_URL` in the MCP server environment to a PostgreSQL URI
for the role that should perform the operations.

```sh
npm install /path/to/sudohackin-toolring-postgres-0.3.0.tgz
module_dir=./node_modules/@sudohackin/toolring-postgres
cp "$module_dir/profile.yaml" postgres.yaml
toolring validate postgres.yaml --registry "$module_dir/registry.mjs"
toolring serve postgres.yaml --registry "$module_dir/registry.mjs"
```

The [minimal profile](profile.yaml) publishes `postgres_describe_table` with a
required string argument, `table`, and an optional statement timeout. The existing `describeTable` and `listTables`
exports remain available for profiles that need only visible columns or tables.
The [full profile](all-tools.yaml) publishes separate SELECT and UPDATE tools.
It binds SELECT to the read role and UPDATE to a second URI in
`TOOLRING_POSTGRES_UPDATE_URL`. Give the update role the required table or
column grants. For a read-only profile, omit the update tool and its connection.
Copy the entries you want into your profile. Each connection validates its
settings offline. Each named connection has its own Node.js pool per MCP server
process. The pool opens connections on demand, up to 5 at a time by default. Tools bound
to the same connection share this limit. For example, the full profile can open
up to 10 connections across its two pools by default. When the URI points to PgBouncer,
these are client connections to PgBouncer.

The [guarded profile](guarded.yaml) enables direct module calls with a deny-by-default
`call-policy`. It allows describing the `orders` table on `pg_read` and asks
for confirmation for each UPDATE batch on `pg_update`. DDL, general SQL,
SQL files and all other exports are blocked. Use a toolring build with
`call-policy` support and keep the profile under operator control.

Set timeouts independently for each connection. With PgBouncer transaction
pooling, use the pooler's URI in the named environment variable. The module
applies `statementTimeoutMs` inside each transaction. Omit `statement_timeout`
from the URI's startup parameters.

```yaml
connections:
  reports:
    module: postgres
    urlEnv: REPORTS_DATABASE_URL
    poolMax: 2
    connectionTimeoutMs: 8000
    statementTimeoutMs: 60000
```

| Connection setting | Meaning |
|---|---|
| `urlEnv` | Required name of the environment variable holding the database URI |
| `poolMax` | Maximum simultaneous clients in this connection's pool. Positive integer, defaults to 5. |
| `connectionTimeoutMs` | Maximum wait for a pool connection in milliseconds. Defaults to 5000. Zero disables this timer. |
| `statementTimeoutMs` | PostgreSQL timeout per SQL statement in milliseconds, including each statement in a script. Defaults to 30000. Zero disables this timer. |
| `schema` | Default schema for metadata and unqualified SQL names, initially `public`. The database role controls access to other schemas. |
| `accessMode` | Defaults to `restricted`. Use `schema-dml` for DML in one schema, `schema-ddl` for table migrations in one schema, or `unrestricted` for general SQL. PostgreSQL enforces the role's grants. |
| `sqlFiles` | Optional map from caller-visible file names to absolute paths on the MCP server. |
| `sqlDirectory` | Base directory for caller-supplied paths when `sqlFiles` is omitted. Use an absolute directory or omit it to use the MCP server's working directory. |

## Schema-scoped DML

Set `accessMode: schema-dml` together with `schema: app` on a dedicated writer connection. Use `execute_sql` for INSERT, UPDATE, DELETE or MERGE and `execute_update` for UPDATE alone. The target must include its schema, for example `UPDATE app.orders SET status = 'ready' WHERE id = 42`. The module parses every statement before opening the transaction. An unqualified target, another target schema, a modifying CTE or DDL fails the batch. The same DML checks apply to SQL files if explicitly exposed. Read-only operations keep their ordinary database permissions.

Use a dedicated non-owner database role with DML grants only on the intended tables. Review inherited privileges and indirect changes from routines, views, partitions, triggers and foreign-key actions. The parser checks explicit target names. PostgreSQL determines the effects of database-owned code and constraints. The `schema` setting alone in other access modes only sets the search path. [PostgreSQL privileges](https://www.postgresql.org/docs/current/ddl-priv.html)

## Schema-scoped DDL

The [scoped DDL profile](schema-ddl.yaml) binds `postgres.execute_ddl` to a separate connection with `accessMode: schema-ddl` and `schema: app`. Use a PostgreSQL role that owns the tables it will migrate and has CREATE in the intended schema. Set `TOOLRING_POSTGRES_DDL_URL` to its URI. For example, the following arguments create a table and add a column in one transaction.

```json
{"sql":["CREATE TABLE app.jobs (id integer PRIMARY KEY)", "ALTER TABLE app.jobs ADD COLUMN note text"]}
```

This mode accepts ordinary CREATE TABLE with common built-in column types, literal defaults and simple inline constraints. Existing tables support adding, dropping and renaming columns, setting or dropping NOT NULL, renaming the table, creating a simple B-tree index on named columns and DROP TABLE with RESTRICT. Qualify every target table, including each name in a multi-table DROP. Existing-table operations require the named table to exist.

The module validates the syntax of the whole batch before starting it. Before altering an existing table it locks that table and checks the catalogs in the same transaction. Partitioned tables, inheritance relationships and outgoing foreign keys to other schemas are excluded. Failure of any statement rolls back the batch. Schema transfers, CASCADE, arbitrary expressions and other DDL forms (including view and sequence DDL) are rejected in this mode. General SQL and SQL-file calls use read-only transactions on this connection. The `schema-dml` mode retains its DDL prohibition.

These checks constrain the commands submitted through the module. Database-owned event triggers and other installed code still run under PostgreSQL's security model. Review those effects and use credentials scoped to the intended schema.

## Operations

| Export | Result |
|---|---|
| `list_schemas` | Visible schemas, owners, and schema types |
| `list_objects` | Tables, views, sequences, or installed extensions |
| `get_object_details` | Columns, constraints, and indexes, or the details of one sequence or extension |
| `execute_select` | Run SELECT statements in a read-only transaction on either connection mode |
| `execute_update` | Run UPDATE statements on a write-enabled connection. Each returns `{ command, rowCount }` or the rows from `RETURNING` |
| `execute_ddl` | One or more DDL statements for tables, indexes, views, or sequences in one transaction on a write-enabled connection. |
| `execute_sql_file` | Runs a SQL script from a server-side file selected by relative path or configured name. |
| `explain_query` | JSON plan, optionally with execution statistics or hypothetical indexes |
| `get_top_queries` | Statements from the current database ranked by runtime or resource share |
| `analyze_db_health` | All seven health checks or a comma-separated selection |

Both tools validate the PostgreSQL parse tree, including CTEs. Read-only CTEs
are supported. Only the outer statement of `execute_update` can be a write.
PostgreSQL applies ordinary triggers and foreign-key actions to that UPDATE.
Existing profiles can still explicitly publish `postgres.execute_sql` for general SQL.

### Run a batch in one transaction

For `execute_select`, `execute_update`, `execute_ddl`, and `execute_sql`,
declare `{ name: sql, type: "string[]", required: true }` in the profile.
When upgrading a string-based profile, update the CLI and module, wrap each
existing query in an array (for example, `{"sql":["SELECT 1"]}`), and read the
first result from `results[0]`. For multiple statements, send one per element:

```json
{"sql":["UPDATE app.orders SET status = 'paid' WHERE id = 42","SELECT status FROM app.orders WHERE id = 42"]}
```

Use `execute_sql` on a write-enabled connection for this mixed batch. Each
array element holds one statement and must satisfy the selected tool's rules.
The module validates the whole batch, runs it in order on one connection, and
commits writes after the last statement succeeds. A failure rolls back the transaction.
Array input always returns `{"results":[...]}`, including a one-element array.
`execute_sql_file` takes a
single file path or configured file name and runs the statements in that file.

Every PostgreSQL operation accepts an optional numeric `statementTimeoutMs` alongside
its own parameters. Publish it in the tool's `params` with
`{ name: statementTimeoutMs, type: number }`. For example:

```json
{"sql":["SELECT count(*) FROM app.orders"],"statementTimeoutMs":1500}
```

The value applies separately to each SQL statement executed by this call. Omit it to inherit
the connection setting. When supplied, it must be a positive integer within
PostgreSQL's timeout range and at most the connection's timeout if that limit
is enabled. The setting expires with the transaction.

The [DDL profile](ddl.yaml) publishes only `postgres.execute_ddl`. Set
`TOOLRING_POSTGRES_DDL_URL` to the URI for a role with the required ownership
or grants. Its required `sql` parameter is a nonempty array of strings, even for one statement. For example, call it with
`{"sql":["ALTER TABLE app.orders ADD COLUMN shipped_at timestamptz"]}`.
Use schema-qualified names. The connection's `schema` setting controls name
resolution, while PostgreSQL enforces privileges and dependent-object effects.

The tool accepts common `CREATE`, `ALTER` (including renames), and `DROP`
commands for those four object types. To apply related changes atomically, send
them in one call, for example
`{"sql":["ALTER TABLE app.orders ADD COLUMN shipped_at timestamptz","CREATE INDEX orders_shipped_at_idx ON app.orders (shipped_at)"]}`.
The module checks every statement before execution and commits once after all
succeed. A failure rolls back the transaction. The DDL profile returns `{ results: [...] }` in execution order.
The module supplies the transaction boundaries.
`CREATE TABLE AS`, `CREATE INDEX CONCURRENTLY`, `TRUNCATE`, role changes,
and procedural blocks are outside this tool's scope.

Results are JSON values. Catalog and statistics visibility follows PostgreSQL
grants. Simulated indexes require HypoPG. Top query statistics require `pg_stat_statements` preloaded and installed in the
database. Parameterized estimates use prepared statements with a generic plan (PostgreSQL 12+).
`analyze: true` executes the SELECT and requires concrete values.

Pass `hypothetical_indexes` to `explain_query` as a JSON-encoded array in YAML.
Native callers can pass an array directly.

## Run a saved query

To let the agent choose a file at call time, publish this tool:

```yaml
connections:
  reports:
    module: postgres
    urlEnv: TOOLRING_POSTGRES_URL
tools:
  - name: execute_sql_file
    description: Run a PostgreSQL script from a .sql file in the server workspace
    call: postgres.execute_sql_file
    connection: reports
    params:
      - { name: file, required: true, description: Relative path to a .sql file }
```

For example, `{"file":"queries/orders.sql"}` reads the file relative to the
working directory of `toolring serve`. The file must be visible to the MCP
server. To use a dedicated directory, set `sqlDirectory: /srv/mcp/sql` on
the connection. The tool checks that the resolved path stays in that directory.

### Limit the same tool to named files

Save a UTF-8 file on the host running `toolring serve`. For example, put
`SELECT count(*) AS total FROM orders;` in `/srv/mcp/sql/count_orders.sql`.
Publish the operation in the operator's YAML profile:

```yaml
connections:
  reports:
    module: postgres
    urlEnv: TOOLRING_POSTGRES_URL
    sqlFiles:
      count_orders: /srv/mcp/sql/count_orders.sql
tools:
  - name: run_report
    description: Run a saved order report
    call: postgres.execute_sql_file
    connection: reports
    params:
      - { name: file, required: true, enum: [count_orders] }
```

Call `run_report` with `{"file":"count_orders"}`. The server looks up the
name in this connection's map and reads the file at call time. Keep these
files writable only by trusted authors. Setting `sqlFiles` restricts this
connection to the listed names, including when the map is empty. Both examples use the default read-only
mode. A write requires an `unrestricted` connection and the database role's
grants.

A file can contain multiple PostgreSQL statements. The module parses the whole
file, checks each statement against the connection mode, then executes them in
order in a single transaction. For example, a write-enabled script can update
a table and read the updated rows in the next statement. If a statement fails,
the script stops and its transactional changes roll back. The module manages
the transaction. Explicit transaction commands, `COPY`, and psql commands such
as `\i` are unsupported.

A single statement keeps its usual response. For multiple statements the tool
returns `{"results":[...]}` with one entry per statement in execution order.

## Run the integration test

From the module directory, run `pnpm test:integration` with Docker running.
The test starts its own PostgreSQL 16 container, installs HypoPG and PgBouncer, and enables
`pg_stat_statements`. It validates the YAML profiles and calls the operations
over MCP stdio using a fixture role.
