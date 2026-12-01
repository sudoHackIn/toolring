import type { PoolClient } from "pg";
import { readOperation, type Context, type OperationOptions } from "./connection.js";

type ObjectType = "table" | "view" | "sequence" | "extension";
type Selector = {
  /** Schema to inspect. Defaults to the connection schema. */
  schema_name?: string;
  /** Kind of database object.
   * @defaultValue "table"
   */
  object_type?: ObjectType;
};

/**
 * List schemas visible to the database role, with owner and schema type.
 * @example {}
 */
export const list_schemas = readOperation(async (_params: object, client) => {
  return (await client.query(`SELECT schema_name, schema_owner, CASE
    WHEN left(schema_name, 3) = 'pg_' THEN 'System Schema'
    WHEN schema_name = 'information_schema' THEN 'System Information Schema' ELSE 'User Schema'
    END AS schema_type FROM information_schema.schemata ORDER BY schema_type, schema_name`)).rows;
});

/**
 * List tables, views or sequences in a schema, or extensions installed in the database.
 * @example {"schema_name":"public","object_type":"view"}
 */
export const list_objects = readOperation(async (params: Selector, client, settings) => {
  const schema = params.schema_name ?? settings.schema;
  switch (params.object_type ?? "table") {
    case "table": case "view":
      return (await client.query(`SELECT table_schema AS schema, table_name AS name, table_type AS type
        FROM information_schema.tables WHERE table_schema = $1 AND table_type = $2 ORDER BY name`,
      [schema, params.object_type === "view" ? "VIEW" : "BASE TABLE"])).rows;
    case "sequence":
      return (await client.query(`SELECT sequence_schema AS schema, sequence_name AS name, data_type
        FROM information_schema.sequences WHERE sequence_schema = $1 ORDER BY name`, [schema])).rows;
    case "extension":
      return (await client.query(`SELECT extname AS name, extversion AS version, extrelocatable AS relocatable
        FROM pg_catalog.pg_extension ORDER BY name`)).rows;
    default: throw new Error("Unknown PostgreSQL object type.");
  }
});

async function columns(table: string, schema: string, client: PoolClient) {
  return (await client.query(`SELECT column_name, data_type, is_nullable, column_default
    FROM information_schema.columns WHERE table_schema = $1 AND table_name = $2 ORDER BY ordinal_position`,
  [schema, table])).rows;
}

/**
 * Inspect a table, view, sequence or installed extension by name.
 * @example {"object_name":"orders"}
 */
export const get_object_details = readOperation(async (params: Selector & {
  /** Name of the table, view, sequence or extension to inspect. */
  object_name: string;
}, client, settings) => {
  const schema = params.schema_name ?? settings.schema;
  const name = params.object_name;
  const type = params.object_type ?? "table";
  if (type === "sequence") {
    return (await client.query(`SELECT sequence_schema AS schema, sequence_name AS name, data_type, start_value, increment
      FROM information_schema.sequences WHERE sequence_schema = $1 AND sequence_name = $2`, [schema, name])).rows[0] ?? {};
  }
  if (type === "extension") {
    return (await client.query(`SELECT extname AS name, extversion AS version, extrelocatable AS relocatable
      FROM pg_catalog.pg_extension WHERE extname = $1`, [name])).rows[0] ?? {};
  }
  if (type !== "table" && type !== "view") throw new Error("Unknown PostgreSQL object type.");
  const relation = await client.query(`SELECT 1 FROM information_schema.tables
    WHERE table_schema = $1 AND table_name = $2 AND table_type = $3`, [schema, name, type === "table" ? "BASE TABLE" : "VIEW"]);
  if (!relation.rowCount) return {};
  const data = await columns(name, schema, client);
  const constraints = await client.query(`SELECT c.constraint_name AS name, c.constraint_type AS type,
    coalesce(array_agg(k.column_name::text ORDER BY k.ordinal_position) FILTER (WHERE k.column_name IS NOT NULL), '{}') AS columns
    FROM information_schema.table_constraints c LEFT JOIN information_schema.key_column_usage k
    USING (constraint_catalog, constraint_schema, constraint_name, table_catalog, table_schema, table_name)
    WHERE c.table_schema = $1 AND c.table_name = $2 GROUP BY c.constraint_name, c.constraint_type ORDER BY name`, [schema, name]);
  const indexes = await client.query(`SELECT indexname AS name, indexdef AS definition
    FROM pg_catalog.pg_indexes WHERE schemaname = $1 AND tablename = $2 ORDER BY indexname`, [schema, name]);
  return { basic: { schema, name, type },
    columns: data.map(c => ({ column: c.column_name, data_type: c.data_type, is_nullable: c.is_nullable, default: c.column_default })),
    constraints: constraints.rows, indexes: indexes.rows };
});

/**
 * Read column names, data types, nullability and defaults for a table in the connection schema.
 * @example {"table":"orders"}
 */
export const describeTable = readOperation(({ table }: {
  /** Table name within the schema configured for this connection. */
  table: string;
}, client, settings) =>
  columns(table, settings.schema, client));

/**
 * List visible base tables in the connection schema.
 * @example {}
 */
export function listTables({ statementTimeoutMs }: OperationOptions, ctx: Context) {
  return list_objects({ statementTimeoutMs }, ctx);
}
