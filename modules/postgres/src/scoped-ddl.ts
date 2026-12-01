import type { Node, RangeVar } from "libpg-query";
import type { PoolClient } from "pg";
import { z } from "zod";
import { ident } from "./connection.js";

const stringNode = z.object({ String: z.object({ sval: z.string() }) });
const builtins = new Set("int2 int4 int8 numeric float4 float8 bool text varchar bpchar bytea uuid date time timestamp timestamptz json jsonb".split(" "));
const typeName = z.object({
  names: z.array(stringNode).refine(nodes => {
    const names = nodes.map(node => node.String.sval);
    return (names.length === 1 || (names.length === 2 && names[0] === "pg_catalog")) && builtins.has(names[names.length - 1]);
  }),
  typmods: z.array(z.object({ A_Const: z.object({ ival: z.object({}) }) })).optional(),
  typemod: z.number(), location: z.number().optional(),
}).strict();
const column = z.object({ ColumnDef: z.object({
  colname: z.string(), typeName, is_local: z.boolean().optional(), location: z.number().optional(),
  constraints: z.array(z.object({ Constraint: z.object({
    contype: z.enum(["CONSTR_NULL", "CONSTR_NOTNULL", "CONSTR_DEFAULT", "CONSTR_PRIMARY", "CONSTR_UNIQUE"]),
    raw_expr: z.object({ A_Const: z.object({}) }).optional(),
    is_enforced: z.boolean().optional(), initially_valid: z.boolean().optional(), location: z.number().optional(),
  }).strict() })).optional(),
}).strict() });

function unsupported(): never {
  throw new Error("Unsupported schema-scoped DDL form.");
}

function qualified(relation: RangeVar | undefined, schema: string) {
  if (!relation?.relname || relation.schemaname !== schema || relation.catalogname || relation.relpersistence === "t") {
    throw new Error("DDL requires an explicitly qualified permanent target in the configured schema.");
  }
  return relation.relname;
}

/** Validate all syntax before opening the transaction. Return ordinary tables to lock before this statement. */
export function scopedDdlTables(root: Node, schema: string): string[] {
  if ("CreateStmt" in root) {
    const stmt = root.CreateStmt;
    qualified(stmt.relation, schema);
    const plainTable = z.object({
      relation: z.object({}), tableElts: z.array(column).optional(), oncommit: z.literal("ONCOMMIT_NOOP"),
      if_not_exists: z.boolean().optional(),
    }).strict();
    if (!plainTable.safeParse(stmt).success) unsupported();
    return [];
  }
  if ("AlterTableStmt" in root) {
    const stmt = root.AlterTableStmt;
    if (stmt.objtype !== "OBJECT_TABLE" || !stmt.cmds?.length) unsupported();
    for (const cmd of stmt.cmds) {
      if (!("AlterTableCmd" in cmd) || cmd.AlterTableCmd.behavior !== "DROP_RESTRICT") unsupported();
      const { subtype, def } = cmd.AlterTableCmd;
      if (subtype === "AT_AddColumn" && column.safeParse(def).success) continue;
      if (subtype === "AT_DropColumn" || subtype === "AT_SetNotNull" || subtype === "AT_DropNotNull") continue;
      unsupported();
    }
    return [qualified(stmt.relation, schema)];
  }
  if ("RenameStmt" in root) {
    const stmt = root.RenameStmt;
    if (stmt.renameType !== "OBJECT_TABLE" && !(stmt.renameType === "OBJECT_COLUMN" && stmt.relationType === "OBJECT_TABLE")) unsupported();
    return [qualified(stmt.relation, schema)];
  }
  if ("IndexStmt" in root) {
    const stmt = root.IndexStmt;
    const basicIndex = z.object({
      relation: z.object({}), idxname: z.string().optional(), accessMethod: z.literal("btree"),
      indexParams: z.array(z.object({ IndexElem: z.object({
        name: z.string(), ordering: z.string(), nulls_ordering: z.string(),
      }).strict() })).nonempty(), unique: z.boolean().optional(), if_not_exists: z.boolean().optional(),
    }).strict();
    if (!basicIndex.safeParse(stmt).success) unsupported();
    return [qualified(stmt.relation, schema)];
  }
  if ("DropStmt" in root) {
    const stmt = root.DropStmt;
    if (stmt.removeType !== "OBJECT_TABLE" || stmt.behavior !== "DROP_RESTRICT" || !stmt.objects?.length) unsupported();
    return stmt.objects.map(obj => {
      const names = "List" in obj ? z.array(stringNode).safeParse(obj.List.items) : undefined;
      if (!names?.success || names.data.length !== 2 || names.data[0].String.sval !== schema) {
        throw new Error("Every DROP TABLE target must be explicitly qualified in the configured schema.");
      }
      return names.data[1].String.sval;
    });
  }
  return unsupported();
}

export async function lockScopedTable(client: PoolClient, schema: string, name: string) {
  const target = ident(schema) + "." + ident(name);
  // Serialize catalog checks with other DDL, including adding a partition or inheritance child.
  await client.query("LOCK TABLE ONLY " + target + " IN ACCESS EXCLUSIVE MODE");
  const { rows } = await client.query(`SELECT c.relkind = 'r' AND NOT EXISTS (
    SELECT FROM pg_catalog.pg_inherits WHERE inhparent = c.oid OR inhrelid = c.oid
  ) AND NOT EXISTS (
    SELECT FROM pg_catalog.pg_constraint k JOIN pg_catalog.pg_class other ON other.oid = k.confrelid
    WHERE k.conrelid = c.oid AND other.relnamespace <> c.relnamespace
  ) AS ordinary FROM pg_catalog.pg_class c WHERE c.oid = $1::pg_catalog.regclass`, [target]);
  if (rows[0]?.ordinary !== true) throw new Error("Schema-scoped DDL requires an ordinary table without inheritance or outgoing cross-schema foreign keys.");
}
