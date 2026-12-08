// What the registry deletes, once a day from the worker (never in a rehearsal). Everything else it keeps for good; the
// migrations mark those tables (COMMENT ... 'agc:kept: ...').
import { pool } from '../db.ts';

export async function pruneRegistry(): Promise<Record<string, number>> {
  const del = async (sql: string) => (await pool.query(sql)).rowCount ?? 0;
  // A device grant's token stays; only the grant row goes.
  const device_grants = await del("DELETE FROM device_grants WHERE expires_at < now() - interval '1 day'");
  // Audit events past 400 days; then tokens 90 days after they stopped working, once nothing refers to them.
  const audit_events = await del("DELETE FROM audit_events WHERE at < now() - interval '400 days'");
  const tokens = await del(`
    DELETE FROM tokens t
     WHERE coalesce(t.revoked_at, t.expires_at) < now() - interval '90 days'
       AND (t.revoked_at IS NOT NULL OR t.expires_at < now())
       AND NOT EXISTS (SELECT 1 FROM audit_events a WHERE a.token_id = t.id)
       AND NOT EXISTS (SELECT 1 FROM device_grants g WHERE g.token_id = t.id)`);
  return { device_grants, audit_events, tokens };
}
