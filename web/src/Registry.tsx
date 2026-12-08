// /tokens: the person's registry tokens for the buf CLI and package managers, and (for owners) bot tokens for CI.
import { type FormEvent, useEffect, useState } from 'react';
import { call } from './Browse.tsx';

type Token = { id: string; name: string; scope: 'read' | 'write' | 'admin'; bot: boolean; created_at: string; expires_at: string; last_used_at: string | null; revoked_at: string | null; created_by: string };


const when = (at: string | null) => (at ? new Date(at).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }) : '—');

export function Tokens() {
  const host = location.host;
  const [org, setOrg] = useState('');
  const [tokens, setTokens] = useState<Token[]>([]);
  const [owner, setOwner] = useState(false);
  const [fresh, setFresh] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [name, setName] = useState('');
  const [scope, setScope] = useState<Token['scope']>('read');
  const [bot, setBot] = useState(false);

  const load = () => {
    void call<{ tokens: Token[]; owner: boolean; org: string }>('GET', '/api/tokens').then((r) => { if (r.data) { setTokens(r.data.tokens); setOwner(r.data.owner); setOrg(r.data.org); } });
  };
  useEffect(load, []);

  async function create(e: FormEvent) {
    e.preventDefault();
    const r = await call<{ token: string }>('POST', '/api/tokens', { name, scope, bot });
    if (r.data) { setFresh(r.data.token); setName(''); setError(''); load(); } else setError(r.error ?? 'Couldn’t make the token.');
  }
  async function revoke(id: string) {
    const r = await call('DELETE', `/api/tokens/${id}`, {});
    if (r.data) load(); else setError(r.error ?? 'Couldn’t revoke the token.');
  }
  const copy = (text: string) => void navigator.clipboard?.writeText(text).catch(() => {});

  return (
    <main className="wrap reg">
      <header className="reg-head">
        <div>
          <p className="reg-eyebrow mono">{host}/{org}</p>
          <h1>Registry tokens</h1>
        </div>
      </header>

      {error && <p className="reg-error" role="alert">{error}</p>}

      <section className="reg-card" aria-labelledby="tok-h">
        <h2 id="tok-h">Your tokens</h2>
        <p className="reg-muted">For the buf CLI and package managers. <code>buf registry login</code> makes one for you; make one here for CI or to paste with <code>--prompt</code>.</p>
        {fresh && (
          <div className="reg-fresh" role="status">
            <p><strong>Copy this token now.</strong> It won’t be shown again.</p>
            <div className="reg-copy"><code>{fresh}</code><button className="btn btn-ghost" type="button" onClick={() => copy(fresh)}>Copy</button></div>
          </div>
        )}
        <form className="reg-form" onSubmit={(e) => void create(e)}>
          <label htmlFor="tok-name">Name</label>
          <input id="tok-name" value={name} onChange={(e) => setName(e.target.value)} placeholder="laptop, ci-push…" required maxLength={100} />
          <label htmlFor="tok-scope">Scope</label>
          <select id="tok-scope" value={scope} onChange={(e) => setScope(e.target.value as Token['scope'])}>
            <option value="read">read: install SDKs, browse</option>
            <option value="write">write: push</option>
            {owner && <option value="admin">admin: push and create modules</option>}
          </select>
          {owner && <label className="reg-check"><input id="tok-bot" type="checkbox" checked={bot} onChange={(e) => setBot(e.target.checked)} />Bot token (not tied to you, e.g. CI)</label>}
          <button className="btn btn-cream" type="submit">Make token</button>
        </form>
        {tokens.length > 0 && (
          <div className="reg-scroll"><table className="reg-table">
            <thead><tr><th>Name</th><th>Scope</th><th>Expires</th><th>Last used</th><th></th></tr></thead>
            <tbody>{tokens.map((t) => (
              <tr key={t.id} className={t.revoked_at ? 'reg-revoked' : undefined}>
                <td>{t.name}{t.bot && <span className="reg-pill">bot</span>}</td>
                <td>{t.scope}</td>
                <td>{when(t.expires_at)}</td>
                <td>{when(t.last_used_at)}</td>
                <td>{t.revoked_at ? 'Revoked' : <button className="btn btn-ghost" type="button" onClick={() => void revoke(t.id)}>Revoke</button>}</td>
              </tr>))}</tbody>
          </table></div>
        )}
      </section>

      <section className="reg-card" aria-labelledby="use-h">
        <h2 id="use-h">Use it from the buf CLI</h2>
        <pre className="reg-pre">{`# once per machine
buf registry login ${host}   # opens this site to approve; --prompt to paste a token instead

# in buf.yaml
modules:
  - path: .
    name: ${host}/${org}/<module>

buf push`}</pre>
      </section>
    </main>
  );
}
