import { StrictMode, useEffect, useState } from 'react';
import { createRoot, hydrateRoot } from 'react-dom/client';
import { AgentsPage } from './Agents.tsx';
import { App } from './App.tsx';
import { PRODUCT_NAME } from './brand.ts';
import { pagePath } from './routes.ts';
import { NotFound } from './NotFound.tsx';
import { isView, views } from './pages.tsx';
import { Shell } from './Shell.tsx';
import { SignedOut } from './SignedOut.tsx';
import './styles.css';

// The registry's name, stamped by the server on the signed-out page (data-registry, server/registry/pages.ts); served by
// Vite alone, without the server, there's none, and the product's name stands in.
const registry = document.documentElement.dataset.registry || PRODUCT_NAME;

// On /, the server stamps data-auth="in" or data-auth="out" via pageGate before sending the page, so the client renders
// either the registry or the plain signed-out page on first paint with no flash. In production a signed-out / is
// prerendered and hydrated below; this renders it in a preview and on a mirror. The fetch fallback only runs when the UI
// is served directly by Vite without the server wrapper.
function RootHome() {
  const initial = document.documentElement.dataset.auth;
  const [signedIn, setSignedIn] = useState<boolean | null>(initial === 'in' ? true : initial === 'out' ? false : null);

  useEffect(() => {
    if (signedIn !== null) return;
    let cancelled = false;
    void fetch('/api/me')
      .then((r) => (r.ok ? r.json() : null))
      .then((d: { user?: { role?: string | null } } | null) => {
        if (!cancelled) setSignedIn(Boolean(d?.user && (d.user.role === 'owner' || d.user.role === 'member')));
      })
      .catch(() => {
        if (!cancelled) setSignedIn(false);
      });
    return () => { cancelled = true; };
  }, [signedIn]);

  if (signedIn === null) return null;
  return signedIn ? <Shell /> : <SignedOut name={registry} />;
}

// The pages, one bundle: the server answers index.html for each, so a reload of any works (SPEC.md APP-7). /agents and
// below are the person's controls for their agents (AMCP-6). The path is read as the server's gate reads it (pagePath).
const path = pagePath(location.pathname);
const Page = path === '/agents' || path.startsWith('/agents/')
  ? AgentsPage
  : path === '/welcome'
    ? App
    : path === '/'
      ? RootHome
      : Shell;

// A prerendered page (the signed-out / and the 404, from build/pages.json) hydrates exactly the view the server marked
// (data-page), since the server and the browser may read a path differently (Hono decodes it). A mirror marks its 404
// without prerendering it. Every other page renders as before.
const root = document.getElementById('root')!;
const marked = root.getAttribute('data-page');
// A prerendered page keeps the title it was built with (the 404's is its own).
if (!root.hasAttribute('data-prerendered')) document.title = PRODUCT_NAME;
if (root.hasAttribute('data-prerendered') && isView(marked)) {
  const View = views[marked];
  hydrateRoot(root, <StrictMode><View name={registry} /></StrictMode>);
} else if (marked === 'not-found') {
  createRoot(root).render(<StrictMode><NotFound /></StrictMode>);
} else {
  createRoot(root).render(<StrictMode><Page /></StrictMode>);
}
