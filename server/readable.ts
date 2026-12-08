// Readable public pages: the agent.cloud starter's page serving (its server/pages.ts, v1.2.54), split into functions the
// production server (main.ts) calls around this app's own page gate (registry/pages.ts), which still decides every page.
// The starter's rule ids:
//   WEB-1  the public page is prerendered HTML, hydrated by the same view, with its own head;
//   WEB-2  Markdown on request, a Link alternate and Vary: Accept;
//   WEB-3  robots.txt; no sitemap.xml or llms.txt, since no registry is indexed (server/visibility.ts);
//   WEB-4  a real 404 page;
//   APP-14 a preview image, only from the platform's own address.
// This app has one public page: the signed-out page at /. The guide for coding agents (/agents.md) is the app's own route
// (app.ts, agents-md.ts), never prerendered. The bundle (build/pages.json) is written by
// web/src/prerender.tsx at build time, outside every served tree; this module reads JSON and files only, never React.
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { relative, resolve, sep } from 'node:path';
import type { Context } from 'hono';
import { serveStatic } from '@hono/node-server/serve-static';
import { staticEligible, type Reserved } from './paths.ts';
import { ROBOTS_TXT } from './visibility.ts';

export type Bundle = { signedOut: { html: string; markdown: string }; notFound: string };

// The registry's name isn't known at build time (theOrg(), from the database): the prerender renders this in its place,
// and every answer substitutes it. Capital letters only, so neither HTML nor Turndown's Markdown escapes it.
export const NAME_SLOT = 'PROTOSTASHREGISTRYNAMESLOT';

// An id attribute whose value is root, however it's written (spaces around =, either quote, none), never data-id: how
// the build stamps the prerendered root (web/src/prerender.tsx) and a mirror its 404 (registry/pages.ts). The build also
// parses the result, so a template this can't read correctly fails there.
export const ID_ROOT = String.raw`\sid\s*=\s*(?:"root"|'root'|root(?=[\s>/]))`;

export function loadBundle(file = 'build/pages.json'): Bundle {
  return JSON.parse(readFileSync(file, 'utf8')) as Bundle;
}

// Escaping for where a value goes: HTML text or an attribute, XML text, or Markdown text. Every insertion goes through a
// function replacer, so a `$` in a name is never read as a replacement pattern.
export const escapeHtml = (s: string) => s.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll("'", '&#39;');
export const escapeMarkdown = (s: string) => s.replace(/[\\`*_[\]<>|~#!]/g, (ch) => `\\${ch}`);
const withHead = (html: string, tags: string) => html.replace('</head>', () => `${tags}</head>`);


// Every document answer: its type, and never cached, so no cache hands one visitor's or mode's answer to another (the
// signed-out page and a member's SPA share /, and Preview serves the SPA shell there).
export function document(c: Context, body: string, type: string, status: 200 | 404 = 200) {
  return c.body(body, status, { 'Content-Type': `${type}; charset=UTF-8`, 'Cache-Control': 'no-store' });
}

// WEB-2's negotiation, the starter's contract: ?format=markdown wins over the header; text/markdown;q=0 declines it;
// Markdown wins whenever its q is positive and at least HTML's, whatever the order; wildcards (*/*) don't count.
export function quality(accept: string, type: string): number {
  return Math.max(0, ...accept.toLowerCase().split(',').flatMap((part) => {
    const [media, ...params] = part.split(';').map((s) => s.trim());
    if (media !== type) return [];
    const q = Number(params.find((p) => p.startsWith('q='))?.slice(2) ?? '1');
    return q >= 0 && q <= 1 ? [q] : [];
  }));
}
export function wantsMarkdown(c: Context): boolean {
  if (c.req.query('format') === 'markdown') return true;
  const accept = c.req.header('Accept') ?? '';
  const md = quality(accept, 'text/markdown');
  return md > 0 && md >= quality(accept, 'text/html');
}

// APP-14: only the configured platform origin can name a preview image. The probe runs in the background, at most once
// every 30 s, misses included, so page traffic doesn't spend the brand endpoint's read budget, and no page ever waits on
// it (the starter awaited it, up to its 1 s timeout): a page gets the last known answer, none until the first probe
// lands. With no AGENTCLOUD_APP_URL there's no probe and no tag: the request's own origin never names one.
export function previewTags(appUrl: string | undefined): () => string {
  const origin = URL.parse(appUrl ?? '');
  if (!origin || !['https:', 'http:'].includes(origin.protocol)) return () => '';
  const url = new URL('/.agc/brand/preview.png', origin.origin);
  const image = escapeHtml(url.href);
  let expires = 0;
  let tags = '';
  return () => {
    if (Date.now() >= expires) {
      expires = Date.now() + 30_000;
      void fetch(url, { method: 'HEAD', redirect: 'manual', signal: AbortSignal.timeout(1000) })
        .then((r) => r.status === 200 && r.headers.get('content-type') === 'image/png'
          ? `<meta property="og:image" content="${image}"><meta name="twitter:image" content="${image}"><meta name="twitter:card" content="summary_large_image">`
          : '', () => '')
        .then((t) => { tags = t; });
    }
    return tags;
  };
}

// The app's address for canonical links and og:url: AGENTCLOUD_APP_URL when it's set, else the request's own origin (a
// local run).
export const originOf = (c: Context) => URL.parse(process.env.AGENTCLOUD_APP_URL ?? '')?.origin ?? new URL(c.req.url).origin;

// The documentation the page advertises: the guide only (there's no llms.txt to name).
export const AGENT_TAGS = '<meta name="agent:documentation" content="/agents.md">';

// root: the built UI (web/dist), for the static branch. stamp: the page gate's own stamp (renderPageHtml), applied to the
// prerendered HTML as to the SPA's.
export function createReadable(bundle: Bundle, root: string) {
  const imageTags = previewTags(process.env.AGENTCLOUD_APP_URL);
  const base = resolve(root);
  // The real dist root, resolved once (it may sit behind a symlink, as macOS's tmpdir does).
  const realBase = (() => { try { return realpathSync(base); } catch { return base; } })();
  const serveFile = serveStatic({ root: realBase });

  return {
    // WEB-3: a reserved name's answer, or null for a 404: robots.txt in a letter-case variant (app.ts answers /robots.txt
    // itself, with the same body) and nothing else (no sitemap, llms.txt or variant of agents.md).
    discoveryFile(c: Context, name: Reserved): Response | null {
      return name === 'robots.txt' ? document(c, ROBOTS_TXT, 'text/plain') : null;
    },

    // WEB-1, WEB-2: the signed-out page at / in Off, as HTML or Markdown, with the registry's name in it.
    signedOut(c: Context, registry: string, stamp: (html: string) => string): Response {
      c.header('Vary', 'Accept');
      c.header('Link', '</?format=markdown>; rel="alternate"; type="text/markdown"');
      if (wantsMarkdown(c)) return document(c, bundle.signedOut.markdown.replaceAll(NAME_SLOT, () => escapeMarkdown(registry)), 'text/markdown');
      const url = escapeHtml(`${originOf(c)}/`);
      const html = stamp(withHead(bundle.signedOut.html, AGENT_TAGS + imageTags()))
        .replaceAll('__PAGE_URL__', () => url)
        .replaceAll(NAME_SLOT, () => escapeHtml(registry));
      return document(c, html, 'text/html');
    },

    // WEB-4: the prerendered not-found page.
    notFound(c: Context): Response {
      return document(c, bundle.notFound, 'text/html', 404);
    },

    // A built file, for GET and HEAD only, explicit regular files only (no directory index, no symlink). Null when there's
    // none. Our checks decide whether the file may be served; Hono's serveStatic then serves it as before: streamed, with
    // byte ranges, Last-Modified, and no body for HEAD.
    async staticFile(c: Context): Promise<Response | null> {
      const path = c.req.path;
      if (!['GET', 'HEAD'].includes(c.req.method) || !staticEligible(path)) return null;
      const file = resolve(base, `.${path}`);
      if (!file.startsWith(base + sep)) return null;
      try {
        // No symlinks below web/dist: the real path must be the requested path itself, since eligibility was judged on
        // the requested name only. Vite's build writes no links (vite.config.ts refuses them in web/public).
        const real = realpathSync(file);
        if (real !== resolve(realBase, relative(base, file)) || !statSync(real).isFile()) return null;
      } catch {
        return null;
      }
      try {
        return (await serveFile(c, async () => {})) ?? null;
      } catch {
        return null;
      }
    },
  };
}
