// The registry's pages: a top bar, then the page for this URL. Navigation stays in the page (history.pushState).
import { useEffect, useState } from 'react';
import { call, Link, ModulePage, Modules } from './Browse.tsx';
import { Device } from './Device.tsx';
import { Logo } from './Logo.tsx';
import { Tokens } from './Registry.tsx';
import { pagePath, route } from './routes.ts';

export function Shell() {
  const [path, setPath] = useState(location.pathname);
  const [me, setMe] = useState<{ email: string | null; role?: string | null } | null>(null);
  useEffect(() => { const on = () => setPath(location.pathname); addEventListener('popstate', on); return () => removeEventListener('popstate', on); }, []);
  useEffect(() => { void call<{ user: { email: string | null; role?: string | null } }>('GET', '/api/me').then((r) => setMe(r.data?.user ?? null)); }, []);
  useEffect(() => { scrollTo(0, 0); }, [path]);
  const r = route(pagePath(path));
  return (
    <>
      <header className="topbar">
        <div className="wrap topbar-in">
          <Link href="/" className="brand"><Logo size="sm" /></Link>
          <nav className="topnav" aria-label="Main">
            <Link href="/" className={r.page === 'modules' || r.page === 'module' ? 'on' : ''}>Modules</Link>
            <Link href="/tokens" className={r.page === 'tokens' ? 'on' : ''}>Tokens</Link>
          </nav>
          <span className="who" title={me?.role ?? undefined}>{me?.email ?? ''}</span>
        </div>
      </header>
      {r.page === 'modules' && <Modules />}
      {r.page === 'tokens' && <Tokens />}
      {r.page === 'device' && <Device />}
      {r.page === 'module' && <ModulePage key={`${r.org}/${r.name}`} {...r} />}
      {r.page === 'missing' && <main className="wrap page"><h1>Not found</h1><p className="muted">Nothing lives at this address. <Link href="/">See all modules</Link>.</p></main>}
    </>
  );
}
