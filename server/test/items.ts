// For the MCP tests only: a person's own items, to read, add and delete through a tool. The registry's own routes
// either only read or are kept from agents (tokens), so the tests bring these to prove writes, approvals and per-person
// refusals. They replace the starter's notes example, which this app no longer serves.
import type { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { z } from 'zod';
import type { Env } from '../auth.ts';
import { pool } from '../db.ts';
import { api } from '../mcp/index.ts';

const ItemIn = z.object({ title: z.string().trim().min(1).max(200).describe('The item’s title, 1 to 200 characters') });

export async function itemRoutes(app: Hono<Env>) {
  await pool.query(`CREATE TABLE IF NOT EXISTS items (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid NOT NULL REFERENCES users (id), title text NOT NULL,
    via text, created_at timestamptz NOT NULL DEFAULT now(), UNIQUE (user_id, title))`);
  const signedIn = (c: { get: (k: 'user') => Env['Variables']['user'] }) => {
    const user = c.get('user');
    if (!user) throw new HTTPException(401, { message: 'Sign in first.' });
    return user;
  };
  api(app, 'get', '/api/items', { summary: 'List your items, newest first.' }, async (c) => {
    const { rows } = await pool.query('SELECT id, title, created_at, via FROM items WHERE user_id = $1 ORDER BY created_at DESC, id DESC LIMIT 100', [signedIn(c).id]);
    return c.json(rows);
  });
  api(app, 'post', '/api/items', { summary: 'Add an item with a title. A title you already have is refused.', json: ItemIn }, async (c, { json: { title } }) => {
    try {
      const { rows } = await pool.query('INSERT INTO items (user_id, title, via) VALUES ($1, $2, $3) RETURNING id, title, created_at, via', [signedIn(c).id, title, c.get('via')]);
      return c.json(rows[0], 201);
    } catch (e) {
      if ((e as { code?: string }).code === '23505') return c.json({ error: { code: 'duplicate', message: 'You already have an item with that title.' } }, 409);
      throw e;
    }
  });
  api(app, 'delete', '/api/items/:id', { summary: 'Delete one of your items, by its id. It can’t be undone.' }, async (c) => {
    const id = c.req.param('id') ?? '';
    if (!/^[0-9a-f-]{36}$/i.test(id)) return c.json({ error: { code: 'not_found', message: 'No such item.' } }, 404);
    const { rowCount } = await pool.query('DELETE FROM items WHERE id = $1 AND user_id = $2', [id, signedIn(c).id]);
    if (!rowCount) return c.json({ error: { code: 'not_found', message: 'No such item.' } }, 404);
    return c.json({ deleted: id });
  });
}
