// No page at this address (WEB-4): the server answers 404 with this page, prerendered (web/src/prerender.tsx) for anyone,
// signed in or not, for any path that is no page's shape (server/paths.ts). It reads no browser state.
import { Logo } from './Logo.tsx';

export function NotFound() {
  return (
    <>
      <header className="topbar">
        <div className="wrap topbar-in">
          <a href="/" className="brand"><Logo size="sm" /></a>
        </div>
      </header>
      <main className="wrap page signedout">
        <h1>Page not found</h1>
        <p className="muted">There’s no page at this address. <a href="/">Go to the registry</a>.</p>
      </main>
    </>
  );
}
