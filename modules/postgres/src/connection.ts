import { isAbsolute } from "node:path";
import { isDeepStrictEqual } from "node:util";
import pg from "pg";
import pgConnectionString from "pg-connection-string";
import { z } from "zod";
import type { ConnectionContext, ConnectionDefinition } from "@sudohackin/toolring-mcp/module";

const envName = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/, "Expected an environment variable name");
const timeoutMs = z.number().int().min(0).max(2_147_483_647);
export const sqlAccess = z.object({
  schema: z.string().min(1).default("public"),
  accessMode: z.enum(["restricted", "unrestricted", "schema-dml", "schema-ddl"]).default("restricted"),
});
const schema = z.object({
  url: z.string().regex(/^postgres(?:ql)?:\/\//, "Expected a PostgreSQL URI").optional(),
  urlEnv: envName.optional(),
  host: z.string().min(1).optional(),
  port: z.number().int().min(1).max(65535).optional(),
  database: z.string().min(1).optional(),
  username: z.string().min(1).optional(),
  usernameEnv: envName.optional(),
  password: z.string().min(1).optional(),
  passwordEnv: envName.optional(),
  params: z.record(z.string().min(1), z.union([z.string(), z.number(), z.boolean()])).optional(),
  ...sqlAccess.shape,
  poolMax: z.number().int().safe().positive().default(5),
  connectionTimeoutMs: timeoutMs.default(5000),
  statementTimeoutMs: timeoutMs.default(30000),
  sqlFiles: z.record(z.string().min(1), z.string().refine(isAbsolute, "Expected an absolute SQL file path")).optional(),
  sqlDirectory: z.string().refine(isAbsolute, "Expected an absolute SQL directory path").optional(),
}).strict().refine(settings => settings.url || settings.urlEnv || settings.host, {
  message: "Expected url, urlEnv, or host",
});

export type Database = { pool: pg.Pool; settings: z.infer<typeof schema> };
export type Context = ConnectionContext<Database>;
function fromEnv(name: string | undefined) {
  if (!name) return undefined;
  const value = process.env[name];
  if (!value) throw new Error(`PostgreSQL environment variable ${name} is missing or empty.`);
  return value;
}

function poolConfig(settings: Database["settings"]): pg.PoolConfig {
  const connectionString = settings.url ?? fromEnv(settings.urlEnv);
  if (connectionString) {
    if (!/^postgres(?:ql)?:\/\//.test(connectionString)) {
      throw new Error("Expected a PostgreSQL URI in the configured environment variable.");
    }
    return { connectionString };
  }

  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(settings.params ?? {})) {
    query.set(key, String(value));
  }
  return {
    ...pgConnectionString.parseIntoClientConfig(`postgresql:///?${query}`),
    host: settings.host,
    port: settings.port,
    database: settings.database,
    user: settings.username ?? fromEnv(settings.usernameEnv),
    password: settings.password ?? fromEnv(settings.passwordEnv),
  };
}

export type PsqlTarget = Partial<Record<"host" | "port" | "database" | "user", string>>;

// A selector checked during planning must describe the configuration used by the pool,
// including when a URL or username is supplied through an environment variable.
const configsBySettings = new WeakMap<object, pg.PoolConfig>();
function boundPoolConfig(settings: Readonly<Record<string, unknown>>) {
  let config = configsBySettings.get(settings);
  if (!config) {
    config = poolConfig(schema.parse(settings));
    configsBySettings.set(settings, config);
  }
  return config;
}

export function checkPsqlTarget(settings: Readonly<Record<string, unknown>>, explicit: PsqlTarget) {
  if (!Object.keys(explicit).length) return;
  const config = boundPoolConfig(settings);
  // Only accept selectors fixed by the connection. Values inherited from the
  // driver's environment can change independently of the Toolring profile.
  const target = config.connectionString ? pgConnectionString.parse(config.connectionString) : config;
  for (const key of Object.keys(explicit) as (keyof PsqlTarget)[]) {
    const expected = target[key];
    if (expected === undefined || expected === null || expected === "") {
      throw new Error(`psql ${key} is not pinned by the bound connection. Omit the selector or set it in the profile.`);
    }
    if (explicit[key] !== String(expected)) throw new Error(`psql ${key} conflicts with the bound connection.`);
  }
}

const poolsByScope = new WeakMap<object, { config: pg.PoolConfig; pool: pg.Pool }[]>();

export const connection = {
  schema,
  connect(settings, scope: object = {}) {
    const config = {
      ...boundPoolConfig(settings),
      max: settings.poolMax,
      connectionTimeoutMillis: settings.connectionTimeoutMs,
      allowExitOnIdle: true,
    };
    const pools = poolsByScope.get(scope) ?? [];
    const existing = pools.find(entry => isDeepStrictEqual(entry.config, config));
    if (existing) return { pool: existing.pool, settings };

    // pg may change properties of its SSL options. Keep the comparison copy independent.
    const pool = new pg.Pool(structuredClone(config));
    pool.on("error", () => console.error("PostgreSQL idle connection failed."));
    pools.push({ config, pool });
    poolsByScope.set(scope, pools);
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
