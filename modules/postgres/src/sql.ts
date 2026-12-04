import { constants } from "node:fs";
import { open, readFile, realpath } from "node:fs/promises";
import { extname, isAbsolute, relative, resolve, sep } from "node:path";
import parser from "libpg-query";
import type { Node, String as PgString } from "libpg-query";
import type { PoolClient } from "pg";
import { z } from "zod";
import { lockScopedTable, scopedDdlTables } from "./scoped-ddl.js";
import { allowedFunctions } from "./allowed-functions.js";
import { extensionSchema, ident, withSession, type Context, type Database, type OperationOptions } from "./connection.js";

function visit(value: unknown, inspect: (key: string, child: unknown) => void) {
  if (!value || typeof value !== "object") return;
  for (const [key, child] of Object.entries(value)) {
    inspect(key, child);
    visit(child, inspect);
  }
}

function strings(fields: Node[] = []) {
  return fields.flatMap(field => "String" in field ? [(field.String as PgString).sval ?? ""] : []);
}

type StatementMode = "select" | "update" | "ddl" | "read" | "write" | "dml";

const ddlRelations = new Set(["OBJECT_TABLE", "OBJECT_INDEX", "OBJECT_VIEW", "OBJECT_SEQUENCE"]);

function isRelationDdl(root: Node) {
  if ("CreateStmt" in root || "IndexStmt" in root || "ViewStmt" in root ||
      "CreateSeqStmt" in root || "AlterSeqStmt" in root) return true;
  if ("AlterTableStmt" in root) return ddlRelations.has(root.AlterTableStmt.objtype ?? "");
  if ("DropStmt" in root) return ddlRelations.has(root.DropStmt.removeType ?? "");
  if ("AlterObjectSchemaStmt" in root) return ddlRelations.has(root.AlterObjectSchemaStmt.objectType ?? "");
  if ("RenameStmt" in root) {
    const { renameType, relationType } = root.RenameStmt;
    return ddlRelations.has(renameType ?? "") || renameType === "OBJECT_TABCONSTRAINT" ||
      (renameType === "OBJECT_COLUMN" && ddlRelations.has(relationType ?? ""));
  }
  return false;
}

function dmlTarget(root: Node) {
  if ("UpdateStmt" in root) return root.UpdateStmt;
  if ("InsertStmt" in root) return root.InsertStmt;
  if ("DeleteStmt" in root) return root.DeleteStmt;
  if ("MergeStmt" in root) return root.MergeStmt;
}

function checkStatement(root: Node, mode: StatementMode, writeSchema?: string) {
  if (mode === "ddl") {
    if (!isRelationDdl(root)) throw new Error("Expected supported DDL for a table, index, view, or sequence.");
    return 0;
  }
  if (mode === "select" && !("SelectStmt" in root)) throw new Error("Expected a SELECT query.");
  // Only the outer statement may update. Apply the read checks to its expressions and CTEs.
  let body: object = root;
  if (mode === "update") {
    if (!("UpdateStmt" in root)) throw new Error("Expected an UPDATE statement.");
    body = root.UpdateStmt;
  }
  if (mode === "dml" || (mode === "update" && writeSchema !== undefined)) {
    const dml = dmlTarget(root);
    if (!dml) throw new Error("Expected INSERT, UPDATE, DELETE or MERGE on the schema-dml connection.");
    const target = dml.relation;
    if (!writeSchema || !target || target.catalogname || (target.schemaname !== undefined && target.schemaname !== writeSchema)) {
      throw new Error("DML targets must be unqualified or qualified with the configured schema.");
    }
    body = dml;
  }
  let parameters = 0;
  visit(body, (key, child) => {
    if (key === "ParamRef") parameters = Math.max(parameters, (child as {number: number}).number);
    if (mode === "write") {
      if (key === "TransactionStmt" || key === "CopyStmt") throw new Error("Transaction control and COPY require a dedicated client.");
      return;
    }
    if ((/^[A-Z].*Stmt$/.test(key) && !["SelectStmt", "VariableShowStmt", "ExplainStmt"].includes(key))
        || key === "intoClause" || key === "lockingClause") {
      throw new Error("Expected a read-only SQL statement.");
    }
    if (key === "FuncCall") {
      const names = strings((child as {funcname: Node[]}).funcname);
      const [name] = names.slice(-1);
      if (!allowedFunctions.has(name) || !(names.length === 1 || (names.length === 2 && names[0] === "pg_catalog"))) {
        throw new Error(`Function ${names.join(".")} is unavailable in restricted SQL.`);
      }
    }
  });
  return parameters;
}

function singleStatement(parsed: Awaited<ReturnType<typeof parser.parse>>) {
  const root = parsed.stmts?.[0]?.stmt;
  if (parsed.stmts?.length !== 1 || !root) throw new Error("Expected exactly one SQL statement.");
  return root;
}

async function statement(sql: string, mode: StatementMode, writeSchema?: string) {
  if (typeof sql !== "string" || !sql.trim()) throw new Error("Expected SQL text.");
  const root = singleStatement(await parser.parse(sql));
  return { sql, ...validateStatement(root, mode, writeSchema) };
}

function validateStatement(root: Node, mode: StatementMode, writeSchema?: string) {
  return { parameters: checkStatement(root, mode, writeSchema),
    tables: mode === "ddl" && writeSchema !== undefined ? scopedDdlTables(root, writeSchema) : [],
  };
}

/** Route native SQL to the same published operation a caller would invoke directly. */
function classify(root: Node) {
  if ("SelectStmt" in root) return "execute_select";
  if ("UpdateStmt" in root) return "execute_update";
  if (isRelationDdl(root)) return "execute_ddl";
  if (dmlTarget(root)) return "execute_sql";
  throw new Error("Unsupported psql statement. Expected SELECT, DML or supported relation DDL.");
}

type SqlAccess = Pick<Database["settings"], "accessMode" | "schema">;

export function psqlOperation(sql: string, access: SqlAccess) {
  const root = singleStatement(parser.parseSync(sql));
  const call = classify(root);
  const modes = { execute_select: "select", execute_update: "update", execute_ddl: "ddl", execute_sql: sqlMode(access) } as const;
  const mode = modes[call];
  validateStatement(root, mode, writeSchemaFor(mode, access));
  return call;
}

type Statement = Awaited<ReturnType<typeof statement>>;
function jsonArray(value: unknown) {
  if (typeof value !== "string") return value;
  try { return JSON.parse(value) as unknown; }
  catch { throw new Error("Expected a JSON array."); }
}

async function runStatement(client: PoolClient, text: string) {
  const query = { text, queryMode: "extended" };
  const result = await client.query(query);
  return result.fields.length ? result.rows : { command: result.command, rowCount: result.rowCount };
}

type SqlParams = OperationOptions & {
  /** Nonempty array with one SQL statement per element, executed in order. */
  sql: string[];
};
const selectParams = z.object({
  sql: z.array(z.string()).min(1),
  statementTimeoutMs: z.number().optional(),
}).strict();

function writeSchemaFor(mode: StatementMode, { accessMode, schema }: SqlAccess) {
  if (mode === "ddl" && accessMode !== "unrestricted" && accessMode !== "schema-ddl") {
    throw new Error("execute_ddl requires a connection with accessMode: unrestricted or schema-ddl.");
  }
  if (mode === "update" && accessMode !== "unrestricted" && accessMode !== "schema-dml") {
    throw new Error("execute_update requires a connection with accessMode: unrestricted or schema-dml.");
  }
  return accessMode === "schema-dml" || accessMode === "schema-ddl" ? schema : undefined;
}

async function execute({ sql, statementTimeoutMs }: SqlParams, ctx: Context, mode: StatementMode) {
  const writeSchema = writeSchemaFor(mode, ctx.connection.settings);
  if (!Array.isArray(sql) || !sql.length) throw new Error("Expected a nonempty array of SQL statements.");
  const statements: Statement[] = [];
  for (const query of sql) statements.push(await statement(query, mode, writeSchema));
  return { results: await executeQueries(statements, ctx, mode, statementTimeoutMs) };
}

/**
 * Run SELECT statements in one read-only transaction and return each result in order.
 * @example {"sql":["SELECT 1"]}
 */
export function execute_select(params: SqlParams, ctx: Context) {
  return execute(selectParams.parse(params), ctx, "select");
}

/**
 * Run UPDATE statements in one transaction on a write-enabled connection.
 * @example {"sql":["UPDATE orders SET status = 'ready' WHERE id = 42"]}
 */
export function execute_update(params: SqlParams, ctx: Context) {
  return execute(params, ctx, "update");
}

/**
 * Create, alter or drop tables, indexes, views or sequences in one transaction. Use a schema-ddl connection for scoped table migrations or unrestricted for general relation DDL.
 * @example {"sql":["CREATE TABLE example (id integer)"]}
 */
export function execute_ddl(params: SqlParams, ctx: Context) {
  return execute(params, ctx, "ddl");
}

function sqlMode({ accessMode }: SqlAccess): StatementMode {
  switch (accessMode) {
    case "schema-ddl":
    case "restricted": return "read";
    case "schema-dml": return "dml";
    case "unrestricted": return "write";
  }
}

/**
 * Run SQL statements in one transaction under the connection's configured access mode.
 * @example {"sql":["SELECT 1","SELECT 2"]}
 */
export function execute_sql(params: SqlParams, ctx: Context) {
  return execute(params, ctx, sqlMode(ctx.connection.settings));
}

async function readRelativeSql(file: string, directory: string) {
  if (typeof file !== "string" || isAbsolute(file) || extname(file).toLowerCase() !== ".sql" || file.split(sep).includes("..")) {
    throw new Error("Expected a relative .sql path inside the SQL directory.");
  }
  const root = await realpath(directory);
  const target = await realpath(resolve(root, file));
  const local = relative(root, target);
  if (local === ".." || local.startsWith(".." + sep) || isAbsolute(local) || extname(target).toLowerCase() !== ".sql") {
    throw new Error("Expected a .sql file inside the SQL directory.");
  }
  const handle = await open(target, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  try {
    if (!(await handle.stat()).isFile()) throw new Error("Expected a regular SQL file.");
    return await handle.readFile("utf8");
  } finally {
    await handle.close();
  }
}

async function readSqlFile(file: string, ctx: Context) {
  const { sqlFiles, sqlDirectory } = ctx.connection.settings;
  if (sqlFiles !== undefined) {
    if (typeof file !== "string" || !Object.hasOwn(sqlFiles, file)) throw new Error("Unknown SQL file for this connection.");
    return readFile(sqlFiles[file], "utf8");
  }
  return readRelativeSql(file, sqlDirectory ?? process.cwd());
}

/**
 * Run the statements in a SQL file in one transaction under the connection's configured access mode.
 * @example {"file":"report.sql"}
 */
export async function execute_sql_file({ file, statementTimeoutMs }: OperationOptions & {
  /** Configured sqlFiles key or a relative .sql path under sqlDirectory. */
  file: string;
}, ctx: Context) {
  const sql = await readSqlFile(file, ctx);
  const mode = sqlMode(ctx.connection.settings);
  const { stmts } = await parser.parse(sql);
  if (!stmts?.length) throw new Error("Expected at least one SQL statement.");
  // RawStmt offsets count UTF-8 bytes, including in queries with quoted semicolons.
  const bytes = Buffer.from(sql);
  const queries = stmts.map(({ stmt, stmt_location = 0, stmt_len }) => {
    if (!stmt) throw new Error("Expected a SQL statement.");
    checkStatement(stmt, mode, ctx.connection.settings.schema);
    return { sql: bytes.toString("utf8", stmt_location, stmt_len ? stmt_location + stmt_len : bytes.length), tables: [] };
  });
  const results = await executeQueries(queries, ctx, mode, statementTimeoutMs);
  return results.length === 1 ? results[0] : { results };
}

function executeQueries(queries: Pick<Statement, "sql" | "tables">[], ctx: Context, mode: StatementMode, statementTimeoutMs?: number) {
  return withSession(ctx.connection, async client => {
    const results = [];
    for (const { sql, tables } of queries) {
      for (const table of tables) await lockScopedTable(client, ctx.connection.settings.schema, table);
      results.push(await runStatement(client, sql));
    }
    return results;
  }, { readOnly: mode === "read" || mode === "select", statementTimeoutMs });
}

const indexSpec = z.object({
  table: z.string().min(1), columns: z.array(z.string().min(1)).min(1),
  using: z.string().min(1).default("btree"),
}).strict();
type IndexSpec = z.output<typeof indexSpec>;

async function simulate(client: PoolClient, ext: string, spec: IndexSpec) {
  // PostgreSQL resolves quoted and schema-qualified relation names with regclass.
  const table = await client.query<{name: string}>(`SELECT format('%I.%I', n.nspname, c.relname) AS name
    FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE c.oid = $1::regclass`, [spec.table]);
  const ddl = `CREATE INDEX ON ${table.rows[0].name} USING ${ident(spec.using)} (${spec.columns.map(ident).join(", ")})`;
  await client.query(`SELECT ${ext}.hypopg_create_index($1)`, [ddl]);
}

type Plan = { "Total Cost": number; "Schema"?: string; "Relation Name"?: string; Alias?: string; Plans?: Plan[] };
async function explain(client: PoolClient, query: Statement, analyze = false) {
  if (analyze && query.parameters) throw new Error("EXPLAIN ANALYZE requires a query with concrete values.");
  const options = ["FORMAT JSON", "VERBOSE"];
  if (analyze) options.push("ANALYZE", "BUFFERS");
  let sql = query.sql;
  if (query.parameters) {
    if (query.parameters > 65535) throw new Error("Too many query parameters.");
    await client.query("SET LOCAL plan_cache_mode = force_generic_plan");
    const prepare = { text: "PREPARE pg_explain_query AS " + sql, queryMode: "extended" };
    await client.query(prepare);
    sql = `EXECUTE pg_explain_query(${Array(query.parameters).fill("NULL").join(", ")})`;
  }
  const config = { text: `EXPLAIN (${options.join(", ")}) ${sql}`, queryMode: "extended" };
  const result = await client.query(config);
  if (query.parameters) await client.query("DEALLOCATE pg_explain_query");
  return result.rows[0]["QUERY PLAN"][0] as { Plan: Plan; [key: string]: unknown };
}

/**
 * Estimate a SELECT query plan or execute it with ANALYZE to measure actual performance.
 * @example {"sql":"SELECT 1"}
 */
export async function explain_query(params: OperationOptions & {
  /** One SELECT statement. */
  sql: string;
  /** Execute the query to collect measurements. */
  analyze?: boolean;
  /** JSON-encoded array of index definitions with table and columns, for estimated plans only.
   * @catalogType string
   */
  hypothetical_indexes?: unknown;
}, { connection }: Context) {
  const indexes = z.array(indexSpec).parse(jsonArray(params.hypothetical_indexes ?? []));
  if (indexes.length && params.analyze) throw new Error("Hypothetical indexes require an estimated plan.");
  const query = await statement(params.sql, "select");
  return withSession(connection, async client => {
    if (indexes.length) {
      const ext = await extensionSchema(client, "hypopg");
      for (const spec of indexes) await simulate(client, ext, spec);
    }
    return explain(client, query, params.analyze);
  }, { statementTimeoutMs: params.statementTimeoutMs });
}
