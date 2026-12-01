import { isAbsolute } from "node:path";
import pg from "pg";
import { z } from "zod";
import type { ConnectionContext, ConnectionDefinition } from "toolring-mcp/module";

const envName = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/, "Expected an environment variable name");
const timeoutMs = z.number().int().min(0).max(2_147_483_647);
const schema = z.object({
  urlEnv: envName,
  schema: z.string().min(1).default("public"),
  accessMode: z.enum(["restricted", "unrestricted", "schema-dml", "schema-ddl"]).default("restricted"),
  poolMax: z.number().int().safe().positive().default(5),
  connectionTimeoutMs: timeoutMs.default(5000),
  statementTimeoutMs: timeoutMs.default(30000),
  sqlFiles: z.record(z.string().min(1), z.string().refine(isAbsolute, "Expected an absolute SQL file path")).optional(),
  sqlDirectory: z.string().refine(isAbsolute, "Expected an absolute SQL directory path").optional(),
}).strict();

export type Database = { pool: pg.Pool; settings: z.infer<typeof schema> };
export type Context = ConnectionContext<Database>;
export const connection = {
  schema,
  connect(settings) {
    const connectionString = process.env[settings.urlEnv];
    if (!connectionString || !/^postgres(?:ql)?:\/\//.test(connectionString)) {
      throw new Error("Expected a PostgreSQL URI in the configured environment variable.");
    }
    const pool = new pg.Pool({
      connectionString, max: settings.poolMax, connectionTimeoutMillis: settings.connectionTimeoutMs, allowExitOnIdle: true,
    });
    pool.on("error", () => console.error("PostgreSQL idle connection failed."));
    return { pool, settings };
  },
} satisfies ConnectionDefinition<z.infer<typeof schema>, Database>;

export type OperationOptions = {
  /** Positive timeout in milliseconds per statement, up to the connection limit. */
  statementTimeoutMs?: number;
};
const callTimeout = timeoutMs.positive();
type SessionOptions = OperationOptions & { readOnly?: boolean; reuseClient?: boolean };

// Retire the session after caller SQL or HypoPG use. Transaction rollback alone
// cannot clear every form of session state (including hypothetical indexes).
export async function withSession<T>(db: Database, run: (client: pg.PoolClient) => Promise<T>, {
  readOnly = true, reuseClient = false, statementTimeoutMs: requestedTimeout,
}: SessionOptions = {}) {
  const statementTimeoutMs = requestedTimeout === undefined ? db.settings.statementTimeoutMs : callTimeout.parse(requestedTimeout);
  if (db.settings.statementTimeoutMs > 0 && statementTimeoutMs > db.settings.statementTimeoutMs) {
    throw new Error(`statementTimeoutMs exceeds the connection limit of ${db.settings.statementTimeoutMs} ms.`);
  }
  const client = await db.pool.connect();
  let completed = false;
  try {
    await client.query(readOnly ? "BEGIN READ ONLY" : "BEGIN");
    await client.query(`SELECT pg_catalog.set_config('statement_timeout', $1, true),
      pg_catalog.set_config('search_path', 'pg_catalog,' || pg_catalog.quote_ident($2), true)`,
    [String(statementTimeoutMs), db.settings.schema]);
    const result = await run(client);
    await client.query(readOnly ? "ROLLBACK" : "COMMIT");
    completed = true;
    return result;
  } finally {
    client.release(!(completed && reuseClient));
  }
}

// Catalog and diagnostic operations issue only module-owned read queries.
export function readOperation<P, R>(run: (params: P, client: pg.PoolClient, settings: Database["settings"]) => Promise<R>) {
  return (params: P & OperationOptions, { connection }: Context) =>
    withSession(connection, client => run(params, client, connection.settings), { reuseClient: true, statementTimeoutMs: params.statementTimeoutMs });
}

export const ident = pg.escapeIdentifier;

export async function extensionSchema(client: pg.PoolClient, name: string) {
  const { rows } = await client.query<{ schema: string }>(
    "SELECT extnamespace::regnamespace::text AS schema FROM pg_catalog.pg_extension WHERE extname = $1", [name]);
  if (!rows.length) throw new Error(`PostgreSQL extension ${name} is required for this operation.`);
  // regnamespace::text already quotes identifiers where necessary.
  return rows[0].schema;
}
