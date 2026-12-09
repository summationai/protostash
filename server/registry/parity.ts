// An optional daily check for a move from buf.build, while both registries take the same pushes: is this registry
// serving what buf.build serves for the same owner? For each module it compares the default label's commit digest with
// buf.build's main, and for modules that match, the generated code inside the Python, gRPC and npm packages, byte for
// byte (each registry stamps its own commit id and time into versions and metadata, so only the code is compared). The
// report is stored (parity_reports) and emailed to PARITY_REPORT_TO (one or more addresses), or, unset, to the
// registry's owners (the people agent.cloud reported as its organization's owners when they signed in).
//
// Needs BUF_BUILD_TOKEN (a buf.build token, an agent.cloud secret a person sets; production only). Without it the
// check records that it was skipped and emails nothing.
import { createHash } from 'node:crypto';
import type { Hono } from 'hono';
import type { Env } from '../auth.ts';
import { pool } from '../db.ts';
import { addresses } from '../env.ts';
import { log } from '../log.ts';
import * as storage from '../storage.ts';
import { npmVersion, pythonName, pythonVersion, npmName, untar, unzip, versionPrefix } from './packages.ts';
import { caller } from './tokens.ts';
import { CURRENT, type Plugin } from './toolchain.ts';
import { tokenRefused } from './suspend.ts';

const BUF = 'https://buf.build';
const COMPARED: Plugin[] = ['protocolbuffers/python', 'grpc/python', 'bufbuild/es'];

type PackageCheck = { plugin: Plugin; result: 'identical' | 'different' | 'missing here' | 'missing on buf.build'; detail?: string };
type ModuleCheck = {
  module: string; ours: string | null; theirs: string | null; digest: 'match' | 'differ' | 'missing here' | 'missing on buf.build';
  newer?: 'this registry' | 'buf.build'; packages: PackageCheck[];
};
export type Report = { day: string; ok: boolean; skipped?: string; modules: ModuleCheck[]; at: string };

const code = (files: { path: string; data: Buffer }[]) =>
  new Map(files.filter((f) => !f.path.includes('.dist-info/') && f.path !== 'package/package.json').map((f) => [f.path, f.data]));

function sameCode(a: Map<string, Buffer>, b: Map<string, Buffer>): string | null {
  if (a.size !== b.size) return `${a.size} files here, ${b.size} on buf.build`;
  for (const [p, d] of a) if (!b.get(p)?.equals(d)) return `${p} differs`;
  return null;
}

async function bufGet(path: string, token: string, json?: unknown): Promise<Response> {
  return fetch(`${BUF}${path}`, json === undefined
    ? { headers: { authorization: `Basic ${Buffer.from(`parity:${token}`).toString('base64')}` }, signal: AbortSignal.timeout(60_000) }
    : { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(json), signal: AbortSignal.timeout(60_000) });
}

export async function checkParity(): Promise<Report> {
  const day = new Date().toISOString().slice(0, 10);
  const token = process.env.BUF_BUILD_TOKEN;
  if (!token) return { day, ok: false, skipped: 'BUF_BUILD_TOKEN is not set', modules: [], at: new Date().toISOString() };

  const { rows } = await pool.query<{ name: string; owner: string; commit_id: string | null; b5: Buffer | null; created_at: Date | null }>(
    `SELECT m.name, o.name AS owner, c.id AS commit_id, c.b5, c.created_at FROM modules m JOIN orgs o ON o.id = m.org_id
       LEFT JOIN labels l ON l.module_id = m.id AND l.name = m.default_label LEFT JOIN commits c ON c.id = l.commit_id ORDER BY m.name`);
  const modules: ModuleCheck[] = [];
  for (const m of rows) {
    const res = await bufGet('/buf.registry.module.v1.CommitService/GetCommits', token, { resourceRefs: [{ name: { owner: m.owner, module: m.name, labelName: 'main' } }] });
    const theirs = res.ok ? ((await res.json()) as { commits?: { id: string; createTime: string; digest: { value: string } }[] }).commits?.[0] : undefined;
    const check: ModuleCheck = { module: m.name, ours: m.commit_id?.replaceAll('-', '').slice(0, 12) ?? null, theirs: theirs?.id.slice(0, 12) ?? null, digest: 'match', packages: [] };
    if (!m.commit_id || !m.b5) check.digest = 'missing here';
    else if (!theirs) check.digest = 'missing on buf.build';
    else if (!Buffer.from(theirs.digest.value, 'base64').equals(m.b5)) {
      check.digest = 'differ';
      check.newer = new Date(theirs.createTime) > m.created_at! ? 'buf.build' : 'this registry';
    }
    if (check.digest === 'match' && theirs) {
      const theirAt = new Date(theirs.createTime);
      for (const plugin of COMPARED) {
        // buf.build's packages are the current set's (toolchain.ts), so compare ours from that set, never the protobuf-6 one.
        const ours = (await pool.query<{ storage_key: string }>(`SELECT storage_key FROM sdk_packages WHERE commit_id = $1 AND plugin = $2 AND starts_with(version, $3)`,
          [m.commit_id, plugin, versionPrefix(CURRENT, plugin)])).rows[0];
        if (!ours) { check.packages.push({ plugin, result: 'missing here' }); continue; }
        const mine = await storage.get(ours.storage_key);
        const npm = plugin === 'bufbuild/es';
        const name = npm ? npmName(m.owner, m.name, plugin) : pythonName(m.owner, m.name, plugin);
        const version = npm ? npmVersion(plugin, theirAt, theirs.id) : pythonVersion(plugin, theirAt, theirs.id);
        const path = npm
          ? `/gen/npm/v1/${name}/-/${name.split('/')[1]}-${version}.tgz`
          : `/gen/python/${name}/${name.replaceAll('-', '_')}-${version.replace('+', '%2B')}-py3-none-any.whl`;
        const got = await bufGet(path, token);
        if (!got.ok || !mine) { check.packages.push({ plugin, result: mine ? 'missing on buf.build' : 'missing here', detail: got.ok ? undefined : `buf.build answered ${got.status}` }); continue; }
        const body = Buffer.from(await got.arrayBuffer());
        const diff = sameCode(code(npm ? untar(mine) : unzip(mine)), code(npm ? untar(body) : unzip(body)));
        check.packages.push(diff ? { plugin, result: 'different', detail: diff } : { plugin, result: 'identical' });
      }
    }
    modules.push(check);
  }
  const ok = modules.length > 0 && modules.every((m) => m.digest === 'match' && m.packages.every((p) => p.result === 'identical'));
  return { day, ok, modules, at: new Date().toISOString() };
}

export function reportText(r: Report): { subject: string; text: string } {
  if (r.skipped) return { subject: `Registry parity: skipped (${r.skipped})`, text: `The daily check was skipped: ${r.skipped}.` };
  const matched = r.modules.filter((m) => m.digest === 'match').length;
  const pkgs = r.modules.flatMap((m) => m.packages);
  const same = pkgs.filter((p) => p.result === 'identical').length;
  const subject = r.ok
    ? `Registry parity: all ${r.modules.length} modules match buf.build`
    : `Registry parity: ${matched}/${r.modules.length} modules match, ${same}/${pkgs.length} packages identical`;
  const lines = r.modules.map((m) => {
    const head = `${m.module.padEnd(20)} ${m.digest === 'match' ? 'same commit content' : m.digest === 'differ' ? `DIFFERENT content (${m.newer} is newer)` : m.digest.toUpperCase()}`
      + `   here ${m.ours ?? '-'}  buf.build ${m.theirs ?? '-'}`;
    const p = m.packages.map((x) => `    ${x.plugin.padEnd(24)} ${x.result}${x.detail ? ` (${x.detail})` : ''}`);
    return [head, ...p].join('\n');
  });
  const text = [
    `Daily check, ${r.day}: ${new URL(process.env.AGENTCLOUD_APP_URL ?? 'https://localhost').host} against buf.build, module by module.`,
    r.ok ? 'Everything matches: the same commit content on main, and byte-identical generated code.' : 'Something differs; details below. A commit pushed in the last minutes can show as newer on one side.',
    '', ...lines, '',
    'Generated code is compared without the version stamps each registry writes (its own commit id and time).',
  ].join('\n');
  return { subject, text };
}

// Who gets the daily email: PARITY_REPORT_TO (one address, or several separated by commas) when it names any; unset, the
// organization's owners as agent.cloud last said (users.role). A registry run for one person outside the organization has
// no such owner, so its host sets PARITY_REPORT_TO to that person.
export async function parityRecipients(): Promise<string[]> {
  const set = addresses(process.env.PARITY_REPORT_TO);
  if (set.length) return set;
  return (await pool.query<{ email: string }>("SELECT email FROM users WHERE role = 'owner' AND email IS NOT NULL ORDER BY email")).rows.map((r) => r.email);
}

// Runs the check once for today (the first worker to claim the day runs it), stores it and emails it.
export async function dailyParity(force = false): Promise<Report | null> {
  const day = new Date().toISOString().slice(0, 10);
  if (force) await pool.query('DELETE FROM parity_reports WHERE day = $1', [day]);
  const claim = await pool.query(`INSERT INTO parity_reports (day) VALUES ($1) ON CONFLICT (day) DO NOTHING`, [day]);
  if (!claim.rowCount) return null;
  const report = await checkParity().catch((e: Error) => ({ day, ok: false, skipped: `the check failed: ${e.message}`, modules: [], at: new Date().toISOString() }) as Report);
  await pool.query('UPDATE parity_reports SET ok = $2, report = $3, done_at = now() WHERE day = $1', [day, report.ok, JSON.stringify(report)]);
  const to = await parityRecipients();
  const why = !to.length ? 'PARITY_REPORT_TO is not set and no owner has signed in' : !process.env.AGC_EMAIL_URL ? 'agent.cloud email is not available here'
    : report.skipped?.startsWith('BUF_BUILD_TOKEN') ? 'the check was skipped' : null;
  if (why) log.warn('parity email not sent', { day, why });
  else {
    const { subject, text } = reportText(report);
    for (const one of to) {
      // Neither the key nor the logs carry the address: a short hash of it keeps each person's message its own.
      const recipient = createHash('sha256').update(one.toLowerCase()).digest('hex').slice(0, 12);
      const res = await fetch(process.env.AGC_EMAIL_URL!, { // checked above (why)
        method: 'POST', signal: AbortSignal.timeout(15_000),
        headers: { authorization: `Bearer ${process.env.AGC_EMAIL_TOKEN}`, 'content-type': 'application/json' },
        body: JSON.stringify({ to: one, subject, text, key: `parity-${day}-${recipient}${force ? `-${Date.now()}` : ''}` }),
      });
      if (res.ok) log.info('parity email sent', { day, recipient, of: to.length });
      else log.warn('parity email failed', { day, recipient, status: res.status, body: (await res.text()).slice(0, 300) });
    }
  }
  log.info('parity check done', { day, ok: report.ok, skipped: report.skipped });
  return report;
}

// GET /gen/parity: the latest report; POST /gen/parity/run runs it again now. Admin registry tokens only.
export function parityRoutes(app: Hono<Env>) {
  app.get('/gen/parity', async (c) => {
    try { await caller(c, 'admin'); } catch (e) { return tokenRefused(c, e); }
    const { rows } = await pool.query('SELECT day, ok, report, done_at FROM parity_reports ORDER BY day DESC LIMIT 14');
    return c.json({ reports: rows });
  });
  app.post('/gen/parity/run', async (c) => {
    try { await caller(c, 'admin'); } catch (e) { return tokenRefused(c, e); }
    return c.json(await dailyParity(true));
  });
}
