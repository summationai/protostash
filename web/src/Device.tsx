// /device?code=XXXX-XXXX: where `buf registry login` sends the browser. The person is already signed in through
// agent.cloud; approving gives that terminal a registry token in their name (write, or admin for an organization owner).
import { type FormEvent, useEffect, useState } from 'react';

type Grant = { user_code: string; client_name: string; status: 'pending' | 'approved' | 'denied' | 'redeemed'; expires_at: string; expired: boolean };

async function call<T>(method: string, path: string, body?: unknown): Promise<{ data: T | null; error?: string }> {
  const res = await fetch(path, { method, headers: body === undefined ? {} : { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  // Not signed in: agent.cloud's sign-in, then back to this page.
  if (res.status === 401) { location.assign(`/auth/sign-in?return_to=${encodeURIComponent(location.pathname + location.search)}`); return { data: null }; }
  const json = await res.json().catch(() => null) as (T & { error?: { message?: string } }) | null;
  return res.ok ? { data: json } : { data: null, error: json?.error?.message ?? `Request failed (${res.status})` };
}

export function Device() {
  const [code, setCode] = useState(() => (new URLSearchParams(location.search).get('code') ?? '').toUpperCase());
  const [grant, setGrant] = useState<Grant | null>(null);
  const [scope, setScope] = useState<'write' | 'admin'>('write');
  const [done, setDone] = useState<'approved' | 'denied' | null>(null);
  const [error, setError] = useState('');

  const look = (c: string) => {
    if (!/^[A-Z]{4}-[A-Z]{4}$/.test(c)) return;
    void call<{ grant: Grant; scope: 'write' | 'admin' }>('GET', `/api/device/${c}`).then((r) => {
      if (r.data) { setGrant(r.data.grant); setScope(r.data.scope); setError(''); } else { setGrant(null); setError(r.error ?? ''); }
    });
  };
  useEffect(() => look(code), []);

  async function decide(approve: boolean) {
    const r = await call<{ status: 'approved' | 'denied' }>('POST', '/api/device/decide', { code, approve });
    if (r.data) setDone(r.data.status); else setError(r.error ?? 'Couldn’t record that.');
  }
  const submit = (e: FormEvent) => { e.preventDefault(); look(code); };
  const live = grant && grant.status === 'pending' && !grant.expired;

  return (
    <main className="wrap reg">
      <header className="reg-head">
        <p className="reg-eyebrow mono">{location.host}</p>
        <h1>Sign in the buf CLI</h1>
      </header>
      <section className="reg-card" aria-labelledby="dev-h">
        <h2 id="dev-h">{done === 'approved' ? 'Approved' : done === 'denied' ? 'Declined' : 'Check the code'}</h2>
        {done === 'approved' && <p className="reg-muted">Go back to your terminal: <code>buf registry login</code> finishes on its own in a few seconds.</p>}
        {done === 'denied' && <p className="reg-muted">The terminal won’t get a token. You can close this page.</p>}
        {!done && (
          <>
            <p className="reg-muted">Approve only if this code is the one your terminal shows. That terminal gets a registry token in your name, valid for 90 days, with <strong>{scope}</strong> access.</p>
            <form className="reg-form" onSubmit={submit}>
              <label htmlFor="dev-code">Code</label>
              <input id="dev-code" className="mono" value={code} onChange={(e) => setCode(e.target.value.toUpperCase())} placeholder="XXXX-XXXX" maxLength={9} autoComplete="off" />
              {!grant && <button className="btn btn-ghost" type="submit">Look up</button>}
            </form>
            {error && <p className="reg-error" role="alert">{error}</p>}
            {grant && !live && <p className="reg-error" role="alert">This code {grant.expired ? 'expired' : 'was already used'}. Run <code>buf registry login</code> again.</p>}
            {live && (
              <div className="reg-form">
                <button className="btn btn-cream" type="button" onClick={() => void decide(true)}>Approve</button>
                <button className="btn btn-ghost" type="button" onClick={() => void decide(false)}>Decline</button>
              </div>
            )}
          </>
        )}
      </section>
    </main>
  );
}
