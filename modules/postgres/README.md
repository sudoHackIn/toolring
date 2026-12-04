# PostgreSQL operations for toolring

This package implements seven tools from Postgres MCP Pro in TypeScript on Node.js.
Each tool is a named export callable as `postgres.<name>`. An operator selects
the tools, descriptions, and parameters to publish in YAML. The package uses
`pg` to connect to PostgreSQL and a WebAssembly build of the PostgreSQL parser
to inspect SQL. The [upstream implementation](https://github.com/crystaldba/postgres-mcp/tree/507bbf1e5245616f04e4578000388b904b9f63b6/src/postgres_mcp)
and the [MIT notices](LICENSE) document the source.

## Query from the CLI

The [psql profile](psql.yaml) publishes SELECT on the connection supplied by
`TOOLRING_POSTGRES_URL`. With both packages installed, copy it to `toolring.yaml`
and run:

```sh
toolring call psql -- -c 'SELECT current_database()'
```

In `run_bash`, use `psql -c 'SELECT current_database()'`. Both entry points
return the operation's JSON result, for example `{"results":[[{"current_database":"reports"}]]}`.
The adapter parses one SQL statement and dispatches through the Node.js `pg`
pool. The system psql executable is unnecessary.

| Statement | Required published operation |
|---|---|
| SELECT (including a read-only WITH query) | `postgres.execute_select` |
| UPDATE | `postgres.execute_update` |
| INSERT, DELETE, MERGE | `postgres.execute_sql` |
| Supported table, index, view or sequence DDL | `postgres.execute_ddl` |

The operation must be published on the selected connection. Its tool policy,
connection access mode, schema restrictions, and database grants apply. With
multiple PostgreSQL connections, set `command-connections: {psql: reports}`.
Use `-c` or `--command` exactly once. Optional `-h/--host`, `-p/--port`,
`-U/--username` and `-d/--dbname` must match values fixed by the connection
fields or its configured URL. Omit selectors inherited from driver defaults.
Interactive input, backslash commands, SQL files, connection strings on the
command line, psql formatting flags, and multi-statement batches are outside
this adapter's command syntax.

## Install and connect

Install the CLI and PostgreSQL module at the same release version. Set
`TOOLRING_POSTGRES_URL` in the MCP server environment to a PostgreSQL URI
for the role that should perform the operations.

```sh
npm install @sudohackin/toolring-mcp @sudohackin/toolring-postgres
module_dir=./node_modules/@sudohackin/toolring-postgres
cp "$module_dir/profile.yaml" toolring.yaml
```

Add the module to that copy of `toolring.yaml`.

```yaml
modules:
  postgres: "@sudohackin/toolring-postgres"
```

Run `npx toolring validate` to check the profile and `npx toolring serve` to
start the server.

The [minimal profile](profile.yaml) publishes `postgres_describe_table` with a
required string argument, `table`, and an optional statement timeout. The existing `describeTable` and `listTables`
exports remain available for profiles that need only visible columns or tables.
The [full profile](all-tools.yaml) publishes separate SELECT and UPDATE tools.
It binds SELECT to the read role and UPDATE to a second URI in
`TOOLRING_POSTGRES_UPDATE_URL`. Give the update role the required table or
column grants. For a read-only profile, omit the update tool and its connection.
Copy the entries you want into your profile. Each connection validates its
settings offline. Aliases in one loaded profile share a Node.js pool when they use the
same resolved URI or the same field-based driver options and have equal
`poolMax` and `connectionTimeoutMs`. Each alias keeps its own schema, access
mode, statement timeout and SQL file settings. The pool opens connections on
demand, up to `poolMax` across all its aliases (5 by default). When connecting
through PgBouncer, this limit counts client connections to PgBouncer.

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

You can also configure the connection field by field. Use the cluster’s writer
endpoint as `host` when writes should follow the current primary. The JavaScript
`pg` driver used here takes a single host per pool and has no built-in
multi-host primary selection. [node-postgres client configuration](https://node-postgres.com/apis/client)

```yaml
connections:
  reports:
    module: postgres
    host: db.internal
    port: 5432
    database: reports
    usernameEnv: REPORTS_DB_USER
    passwordEnv: REPORTS_DB_PASSWORD
    params:
      application_name: toolring
      sslmode: verify-full
```

| Connection setting | Meaning |
|---|---|
| `url` | Full PostgreSQL URI. Takes precedence over all other address and credential settings. |
| `urlEnv` | Environment variable holding the full URI. Used when `url` is omitted, ahead of individual fields. |
| `host`, `port`, `database` | With individual fields, supply a host name, IP address or socket directory. Omitted port and database use the driver defaults. |
| `username`, `usernameEnv`, `password`, `passwordEnv` | Each literal value takes precedence over its environment variable. A referenced variable must be set and nonempty. |
| `params` | Extra URI query parameters for field-based connections, such as `application_name` and `sslmode`. Supply raw string, number or boolean values. |
| `poolMax` | Maximum simultaneous clients in this connection's pool. Positive integer, defaults to 5. |
| `connectionTimeoutMs` | Maximum wait for a pool connection in milliseconds. Defaults to 5000. Zero disables this timer. |
| `statementTimeoutMs` | PostgreSQL timeout per SQL statement in milliseconds, including each statement in a script. Defaults to 30000. Zero disables this timer. |
| `schema` | Default schema for metadata and unqualified SQL names, initially `public`. The database role controls access to other schemas. |
| `accessMode` | Defaults to `restricted`. Use `schema-dml` for DML in one schema, `schema-ddl` for table migrations in one schema, or `unrestricted` for general SQL. PostgreSQL enforces the role's grants. |
| `sqlFiles` | Optional map from caller-visible file names to absolute paths on the MCP server. |
| `sqlDirectory` | Base directory for caller-supplied paths when `sqlFiles` is omitted. Use an absolute directory or omit it to use the MCP server's working directory. |

## Schema-scoped DML

Set `accessMode: schema-dml` together with `schema: app` on a dedicated writer connection. Use `execute_sql` for INSERT, UPDATE, DELETE or MERGE and `execute_update` for UPDATE alone. Both `UPDATE orders` and `UPDATE app.orders` are accepted. PostgreSQL resolves unqualified targets using the transaction’s search path (`pg_catalog, app`), including its usual precedence for temporary tables. The module parses every statement before opening the transaction. A database-qualified target, a different explicit target schema, a modifying CTE or DDL fails the batch. The same DML checks apply to SQL files if explicitly exposed. Read-only operations keep their ordinary database permissions.

Use a dedicated non-owner database role with DML grants only on the intended tables. Review inherited privileges and indirect changes from routines, views, partitions, triggers and foreign-key actions. The parser checks explicit target names. PostgreSQL determines the effects of database-owned code and constraints. [PostgreSQL privileges](https://www.postgresql.org/docs/current/ddl-priv.html)

## Schema-scoped DDL

The [scoped DDL profile](schema-ddl.yaml) binds `postgres.execute_ddl` to a separate connection with `accessMode: schema-ddl` and `schema: app`. Use a PostgreSQL role that owns the tables it will migrate and has CREATE in the intended schema. Set `TOOLRING_POSTGRES_DDL_URL` to its URI. For example, the following arguments create a table and add a column in one transaction.

```json
{"sql":["CREATE TABLE app.jobs (id integer PRIMARY KEY)", "ALTER TABLE app.jobs ADD COLUMN note text"]}
```

This mode accepts ordinary CREATE TABLE with common built-in column types, literal defaults and simple inline constraints. Existing tables support adding, dropping and renaming columns, setting or dropping NOT NULL, renaming the table, creating a simple B-tree index on named columns and DROP TABLE with RESTRICT. Qualify every target table, including each name in a multi-table DROP. Existing-table operations require the named table to exist.

The module validates the syntax of the whole batch before starting it. Before altering an existing table it locks that table and checks the catalogs in the same transaction. Partitioned tables, inheritance relationships and outgoing foreign keys to other schemas are excluded. Failure of any statement rolls back the batch. Schema transfers, CASCADE, arbitrary expressions and other DDL forms (including view and sequence DDL) are rejected in this mode. General SQL and SQL-file calls use read-only transactions on this connection. The `schema-dml` mode retains its DDL prohibition.

These checks constrain the commands submitted through the module. Database-owned event triggers and other installed code still run under PostgreSQL's security model. Review those effects and use credentials scoped to the intended schema.

## One account for SELECT, UPDATE and confirmed DDL

For interactive Qwen Code, allow SELECT and UPDATE through `toolring_call` on
a `schema-dml` connection. Publish a named DDL tool on a `schema-ddl` connection.
Both aliases below use the same PostgreSQL account and share a pool. Set
`APP_DATABASE_URL` in the MCP server environment.

```yaml
allow-unpublished-tools: true
connections:
  app_data:
    module: postgres
    urlEnv: APP_DATABASE_URL
    schema: app
    accessMode: schema-dml
  app_migrations:
    module: postgres
    urlEnv: APP_DATABASE_URL
    schema: app
    accessMode: schema-ddl

call-policy:
  scope: toolring_call
  default: deny
  rules:
    - { call: postgres.execute_select, connection: app_data, allowed-args: [sql], action: allow }
    - { call: postgres.execute_update, connection: app_data, allowed-args: [sql], action: allow }

tools:
  - name: app_ddl
    description: Run a batch of table migrations in app
    call: postgres.execute_ddl
    connection: app_migrations
    params: [{ name: sql, type: 'string[]', required: true }]
```

This profile exposes DDL only through `app_ddl`. PostgreSQL resolves short
names using the transaction’s search path. To restrict reads to application
data in `app`, limit the account’s effective SELECT privileges, including
grants from PUBLIC and inherited roles. For migrations the same account needs
CREATE on the schema to create tables and ownership rights on tables it alters.

If the MCP server is registered as `toolring`, merge the following rules into
Qwen Code’s `settings.json` and use its normal interactive approval mode.

```json
{
  "permissions": {
    "allow": ["mcp__toolring__toolring_call"],
    "ask": ["mcp__toolring__app_ddl"]
  }
}
```

Qwen prompts once per DDL tool call, which can contain multiple statements in
one transaction. An explicit `ask` takes precedence over session allowances.
This confirmation belongs to the Qwen client. To require approval in Toolring
itself on a client that supports MCP form elicitation, use `call-policy` with
`scope: all` and `action: confirm` for `postgres.execute_ddl` on
`app_migrations`, with allow rules for SELECT and UPDATE on `app_data`. Toolring
declines a confirmation-required call when the client lacks that capability.
[Qwen Code permissions](https://github.com/QwenLM/qwen-code/blob/v0.14.1/docs/users/configuration/settings.md#permissions)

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
