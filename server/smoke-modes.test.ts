// agentcloud.toml's [[check.smoke]] flows, run against the production server (main.ts, with the built UI) in each
// REGISTRY_SUSPENDED mode. The runbook sets "read" and "all" by a ship, and a ship goes live only if every smoke flow
// passes in its rehearsal (AGENTS.md: Checks), so a flow that fails under a mode would make that mode impossible to set.
// The steps are sent the way agent.cloud's runner sends them (manual redirects, a JSON body, the flow's headers, cookies
// kept); SIGN IN, which goes through agent.cloud's test sign-in there, is a session row here for a person agent.cloud gives
// no role, as a smoke check's person is. Needs a local Postgres; skipped without one. It builds its own copy of the app.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { after, test } from 'node:test';
import { parse } from 'smol-toml';
import { appCopy, database, npmBuild, ok, session, start } from './test/built.ts';

// A copy of the app, built by npm run build itself, so the server is the one a ship's rehearsal runs.
const db = database('bsr_smoke_modes');
const skip = !db && 'no local Postgres (createdb failed)';
const copy = appCopy('protostash-smoke');
after(copy.remove);
if (db) ok(npmBuild(copy.dir), 'npm run build');

type Flow = { name: string; steps: string[]; headers?: Record<string, string> };
const flows = (parse(readFileSync(new URL('../agentcloud.toml', import.meta.url), 'utf8')) as { check?: { smoke?: Flow[] } }).check?.smoke ?? [];
const STEP = /^(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\s+(\S+)(?:\s+(\{.*\}))?\s*->\s*(\d{3}(?:\|\d{3})*)(?:\s+as\s+(\w+))?(?:\s+x(\d+))?\s*$/;
const loose = (text: string) => text.replace(/'([^']*)'/g, (_, s: string) => JSON.stringify(s)).replace(/([{,]\s*)([A-Za-z_]\w*)\s*:/g, '$1"$2":');
const lookup = (vars: Record<string, unknown>, expr: string) => expr.split('.').reduce<unknown>((v, k) => (v && typeof v === 'object' ? (v as Record<string, unknown>)[k] : undefined), vars);
const fill = (text: string, vars: Record<string, unknown>) => text.replace(/\{([A-Za-z_][\w.]*)\}/g, (all, e: string) => { const v = lookup(vars, e); return v == null ? all : String(v); });

for (const mode of ['', 'read', 'all']) {
  test(`every smoke flow in agentcloud.toml passes with REGISTRY_SUSPENDED="${mode}"`, { skip }, async () => {
    assert.ok(flows.length >= 9, 'agentcloud.toml has its smoke flows');
    const app = await start(copy.dir, 'server/main.ts', db!.url, { REGISTRY_SUSPENDED: mode });
    const failed: string[] = [];
    try {
      for (const flow of flows) {
        const vars: Record<string, unknown> = { run: randomBytes(4).toString('hex') };
        let cookie: string | null = null;
        for (const line of flow.steps) {
          const who = /^SIGN IN\s+(\S+)$/.exec(line.trim());
          if (who) { cookie = session(db!, null); continue; } // a smoke check's person: signed in, in no organization
          const m = STEP.exec(line.trim());
          assert.ok(m, `can't read step "${line}"`);
          const [, method, path, body, statuses, as, times] = m;
          for (let i = 0; i < Number(times ?? 1); i++) {
            const headers: Record<string, string> = { accept: 'application/json, */*;q=0.5' };
            for (const [k, v] of Object.entries(flow.headers ?? {})) headers[k] = fill(v, { ...vars, i });
            if (cookie) headers.cookie = cookie;
            if (body) headers['content-type'] = 'application/json';
            const res = await fetch(app.base + fill(path!, { ...vars, i }), { method, headers, redirect: 'manual', body: body ? fill(loose(body), { ...vars, i }) : undefined });
            const text = await res.text();
            if (!statuses!.split('|').map(Number).includes(res.status)) failed.push(`${flow.name}: ${line} answered ${res.status} ${text.slice(0, 120)}`);
            if (as) { try { vars[as] = JSON.parse(text); } catch { vars[as] = text; } }
          }
        }
      }
    } finally {
      await app.stop();
    }
    assert.deepEqual(failed, [], `under "${mode}" these smoke steps would fail a ship's rehearsal`);
  });
}
