// What / shows to someone signed out: the registry's name, Sign in, and the guide for coding agents. Nothing else: this
// registry belongs to the people who run it, so the page says whose it is and how to get in, and has nothing to sell.
// It's prerendered (web/src/prerender.tsx) and hydrated (main.tsx), so its first render reads no browser state: the name
// comes in as a prop, from the server's stamp (data-registry, server/registry/pages.ts) in the browser.
import { Logo } from './Logo.tsx';

export function SignedOut({ name }: { name: string }) {
  return (
    <>
      <header className="topbar">
        <div className="wrap topbar-in">
          <a href="/" className="brand"><Logo size="sm" /></a>
        </div>
      </header>
      <main className="wrap page signedout">
        <h1>{name}</h1>
        <p className="signedout-actions">
          <a href="/auth/sign-in?return_to=/" className="btn btn-cream">Sign in</a>
          <a href="/agents.md" className="flink">For coding agents: <code className="chipcode">/agents.md</code></a>
        </p>
      </main>
    </>
  );
}
