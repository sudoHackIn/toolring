import type { PoolClient } from "pg";
import { z } from "zod";
import { bloatQuery } from "./bloat.js";
import { extensionSchema, readOperation } from "./connection.js";

async function statistics(client: PoolClient) {
  const ext = await extensionSchema(client, "pg_stat_statements");
  const view = ext + ".pg_stat_statements";
  const { rows } = await client.query(`SELECT EXISTS (SELECT FROM pg_catalog.pg_attribute
    WHERE attrelid = $1::regclass AND attname = 'total_exec_time' AND NOT attisdropped) AS modern`, [view]);
  return { view, total: rows[0].modern ? "total_exec_time" : "total_time",
    mean: rows[0].modern ? "mean_exec_time" : "mean_time", wal: rows[0].modern ? "wal_bytes" : "0::numeric" };
}

const sortOptions = z.enum(["resources", "mean_time", "total_time"]);
type RankingParams = {
  /** Ranking metric.
   * @defaultValue "resources"
   */
  sort_by?: z.infer<typeof sortOptions>;
  /** Positive integer result limit.
   * @defaultValue 10
   */
  limit?: number;
};

/**
 * Rank statements in the current database using pg_stat_statements.
 * @example {"sort_by":"total_time","limit":5}
 */
export const get_top_queries = readOperation(async (params: RankingParams, client) => {
  const sort = sortOptions.parse(params.sort_by ?? "resources");
  const limit = z.number().int().positive().parse(params.limit ?? 10);
  const { view, total, mean, wal } = await statistics(client);
  const order = { resources: "resource_fraction", total_time: "total_exec_time", mean_time: "mean_exec_time" }[sort];
  return (await client.query(`WITH stats AS (
    SELECT query, calls, rows, ${total} AS total_exec_time, ${mean} AS mean_exec_time,
      shared_blks_read, shared_blks_hit, shared_blks_dirtied, ${wal} AS wal_bytes FROM ${view}
    WHERE dbid = (SELECT oid FROM pg_catalog.pg_database WHERE datname = current_database())
      AND query IS NOT NULL AND query <> '<insufficient privilege>'
  ) SELECT *, greatest(total_exec_time / nullif(sum(total_exec_time) OVER (), 0),
    (shared_blks_hit + shared_blks_read) / nullif(sum(shared_blks_hit + shared_blks_read) OVER (), 0),
    shared_blks_read / nullif(sum(shared_blks_read) OVER (), 0),
    shared_blks_dirtied / nullif(sum(shared_blks_dirtied) OVER (), 0),
    wal_bytes / nullif(sum(wal_bytes) OVER (), 0)) AS resource_fraction
    FROM stats ORDER BY ${order} DESC NULLS LAST, query LIMIT $1`, [limit])).rows;
});

const healthQueries = {
  connection: `SELECT count(*) AS connections, count(*) FILTER (WHERE state = 'idle') AS idle,
    current_setting('max_connections')::int AS capacity FROM pg_catalog.pg_stat_activity WHERE backend_type = 'client backend'`,
  vacuum: `SELECT s.schemaname, s.relname, age(c.relfrozenxid) AS xid_age, s.n_dead_tup,
    s.last_vacuum, s.last_autovacuum, age(c.relfrozenxid)::float8 / current_setting('autovacuum_freeze_max_age')::int AS freeze_ratio
    FROM pg_catalog.pg_stat_user_tables s JOIN pg_catalog.pg_class c ON c.oid = s.relid ORDER BY xid_age DESC`,
  sequence: `SELECT schemaname, sequencename, last_value, min_value, max_value, cycle,
    CASE WHEN increment_by > 0 THEN (last_value::numeric - min_value) / nullif(max_value::numeric - min_value, 0)
    ELSE (max_value::numeric - last_value) / nullif(max_value::numeric - min_value, 0) END AS fraction_used
    FROM pg_catalog.pg_sequences ORDER BY fraction_used DESC NULLS LAST`,
  replication: `SELECT pg_is_in_recovery() AS is_replica, pg_last_xact_replay_timestamp() AS last_replay,
    (SELECT coalesce(json_agg(row_to_json(s)), '[]') FROM (SELECT application_name, state, replay_lag FROM pg_catalog.pg_stat_replication) s) AS replicas,
    (SELECT coalesce(json_agg(row_to_json(s)), '[]') FROM (SELECT slot_name, active, restart_lsn FROM pg_catalog.pg_replication_slots) s) AS slots`,
  buffer: `SELECT sum(heap_blks_hit)::numeric / nullif(sum(heap_blks_hit + heap_blks_read),0) AS table_hit_ratio,
    sum(idx_blks_hit)::numeric / nullif(sum(idx_blks_hit + idx_blks_read),0) AS index_hit_ratio FROM pg_catalog.pg_statio_user_tables`,
  constraint: `SELECT conrelid::regclass::text AS relation, conname, contype FROM pg_catalog.pg_constraint
    WHERE NOT convalidated ORDER BY relation, conname`,
  index: `SELECT s.schemaname, s.relname, s.indexrelname, i.indisvalid, i.indisready, s.idx_scan,
    array_agg(s.indexrelname::text) OVER (PARTITION BY i.indrelid, c.relam, i.indisunique, i.indkey::text,
      i.indnkeyatts, i.indclass::text, i.indcollation::text, i.indoption::text,
      i.indexprs::text, i.indpred::text) AS same_definition
    FROM pg_catalog.pg_stat_user_indexes s JOIN pg_catalog.pg_index i ON s.indexrelid = i.indexrelid
    JOIN pg_catalog.pg_class c ON c.oid = i.indexrelid ORDER BY s.schemaname, s.relname, s.indexrelname`,
};

/**
 * Inspect catalog statistics for the selected database health checks.
 * @example {"health_type":"connection,vacuum"}
 */
export const analyze_db_health = readOperation(async ({ health_type = "all" }: {
  /** Enter all or a comma-separated list of index, connection, vacuum, sequence, replication, buffer and constraint.
   * @defaultValue "all"
   */
  health_type?: string;
}, client) => {
  const selection = new Set(health_type.split(",").map(name => name.trim()));
  for (const name of selection) {
    if (name !== "all" && !Object.hasOwn(healthQueries, name)) throw new Error(`Unknown health check: ${name}`);
  }
  const results: Record<string, unknown> = {};
  for (const [name, sql] of Object.entries(healthQueries)) {
    if (!selection.has("all") && !selection.has(name)) continue;
    const { rows } = await client.query(sql);
    results[name] = name === "index" ? {
      invalid: rows.filter(r => !r.indisvalid || !r.indisready),
      duplicate: rows.filter(r => r.same_definition.length > 1),
      low_scan_count: rows.filter(r => Number(r.idx_scan) < 50),
      estimated_bloat: (await client.query(bloatQuery, [100 * 1024 * 1024])).rows,
    } : rows;
  }
  return results;
});
