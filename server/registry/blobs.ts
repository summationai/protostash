// Proto files in object storage, content-addressed: blobs/sha256/<hex>. A file's bytes are written once, whatever
// commit or module names them, and read back by hash.
import { createHash } from 'node:crypto';
import type { PoolClient } from 'pg';
import { pool } from '../db.ts';
import { log } from '../log.ts';
import * as storage from '../storage.ts';

export const sha256 = (b: Uint8Array) => createHash('sha256').update(b).digest();
const key = (hash: Buffer) => `blobs/sha256/${hash.toString('hex')}`;

// Stores each distinct file once: a push's files are deduplicated across all its modules (a README pushed from the
// workspace root is in every module), and a file some commit already names is never written again. Rewriting the same
// object is wasted work, and Cloud Storage allows about one write per second to one object (it answers 429 SlowDown
// past that).
export async function putBlobs(db: PoolClient, files: Uint8Array[], write = storage.put): Promise<Buffer[]> {
  const hashes = files.map(sha256);
  const unique = new Map<string, Uint8Array>();
  hashes.forEach((h, i) => unique.set(h.toString('hex'), files[i]!));
  const { rows } = await db.query<{ sha256: Buffer }>(
    'SELECT DISTINCT sha256 FROM commit_files WHERE sha256 = ANY($1::bytea[])', [[...unique.keys()].map((h) => Buffer.from(h, 'hex'))]);
  for (const r of rows) unique.delete(r.sha256.toString('hex'));
  const todo = [...unique.entries()];
  for (let i = 0; i < todo.length; i += 8) {
    await Promise.all(todo.slice(i, i + 8).map(([h, f]) => write(key(Buffer.from(h, 'hex')), f, 'text/plain; charset=utf-8')));
  }
  return hashes;
}

export async function getBlob(hash: Buffer): Promise<Buffer> {
  const bytes = await storage.get(key(hash));
  if (!bytes) throw new Error(`blob missing from storage: ${hash.toString('hex')}`);
  if (!sha256(bytes).equals(hash)) throw new Error(`blob does not match its hash: ${hash.toString('hex')}`);
  return bytes;
}

// A commit's files with their bytes, in path order.
export async function commitFiles(commitId: string): Promise<{ path: string; content: Buffer }[]> {
  const { rows } = await pool.query<{ path: string; sha256: Buffer; content: Buffer | null }>(
    'SELECT path, sha256, content FROM commit_files WHERE commit_id = $1 ORDER BY path', [commitId]);
  return Promise.all(rows.map(async (r) => ({ path: r.path, content: r.content ?? (await getBlob(r.sha256)) })));
}

// The worker moves bytes an older version kept in Postgres out of it: copy to storage, then clear the column. Safe to run
// twice or in parallel: the copy is content-addressed and the clear only touches rows that still hold their bytes.
export async function moveFilesToStorage(): Promise<number> {
  let moved = 0;
  for (;;) {
    const { rows } = await pool.query<{ commit_id: string; path: string; sha256: Buffer; content: Buffer }>(
      'SELECT commit_id, path, sha256, content FROM commit_files WHERE content IS NOT NULL LIMIT 200');
    if (!rows.length) break;
    for (const r of rows) {
      await storage.put(key(r.sha256), r.content, 'text/plain; charset=utf-8');
      await pool.query('UPDATE commit_files SET content = NULL WHERE commit_id = $1 AND path = $2 AND content IS NOT NULL', [r.commit_id, r.path]);
      moved++;
    }
  }
  if (moved) log.info('moved commit files to storage', { files: moved });
  return moved;
}
