// GET /gen/usage: how much the registry stores, for capacity planning. Admin registry tokens only.
//   database: rows and on-disk bytes per registry table (pg_total_relation_size: table, indexes, TOAST)
//   storage:  bytes in the app's bucket: distinct proto files (content-addressed) and SDK packages
//   activity: commits per module, and pushes per day over the replayed history
import type { Hono } from 'hono';
import type { Env } from '../auth.ts';
import { pool } from '../db.ts';
import { caller } from './tokens.ts';
import { tokenRefused } from './suspend.ts';

const TABLES = ['orgs', 'tokens', 'modules', 'commits', 'commit_files', 'commit_deps', 'labels', 'sdk_packages', 'audit_events', 'device_grants', 'jobs', 'users', 'sessions'];

export function usageRoutes(app: Hono<Env>) {
  app.get('/gen/usage', async (c) => {
    try { await caller(c, 'admin'); } catch (e) { return tokenRefused(c, e); }
    const tables = (await pool.query(
      `SELECT t AS table, (xpath('/row/c/text()', query_to_xml(format('SELECT count(*) AS c FROM %I', t), false, true, '')))[1]::text::bigint AS rows,
              pg_total_relation_size(t::regclass) AS bytes
         FROM unnest($1::text[]) AS t ORDER BY bytes DESC`, [TABLES])).rows;
    const storage = (await pool.query(
      `SELECT (SELECT count(*) FROM (SELECT DISTINCT sha256 FROM commit_files) b) AS proto_files,
              (SELECT coalesce(sum(size), 0) FROM (SELECT DISTINCT ON (sha256) size FROM commit_files) b) AS proto_bytes,
              (SELECT count(*) FROM sdk_packages) AS packages,
              (SELECT coalesce(sum(size), 0) FROM sdk_packages) AS package_bytes,
              (SELECT coalesce(sum(size), 0) FROM sdk_packages WHERE source = 'generated') AS generated_bytes,
              (SELECT coalesce(sum(size), 0) FROM sdk_packages WHERE source = 'copied') AS copied_bytes,
              (SELECT json_object_agg(registry || ' ' || plugin, avg) FROM (SELECT registry, plugin, round(avg(size)) AS avg FROM sdk_packages WHERE source = 'generated' GROUP BY 1, 2) p) AS avg_package_bytes`)).rows[0];
    const modules = (await pool.query(
      `SELECT m.name, count(c.id)::int AS commits FROM modules m LEFT JOIN commits c ON c.module_id = m.id GROUP BY m.name ORDER BY 2 DESC`)).rows;
    const pushes = (await pool.query(
      `SELECT count(*)::int AS commits, count(DISTINCT source_control_url)::int AS pushes_with_changes,
              min(created_at) AS first, max(created_at) AS last FROM commits`)).rows[0];
    return c.json({ database: { pg_database_size: (await pool.query('SELECT pg_database_size(current_database()) AS b')).rows[0].b, tables }, storage, modules, pushes });
  });
}
