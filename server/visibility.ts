// Who may be indexed: nobody's registry is. Every copy of this app is a private registry, so there's nothing in it for
// the public to find (the owner's decision, 2 Dec 2026: docs/plans/readable-pages.md). One decision for every handler,
// so the signed-out page, robots.txt and the response headers always agree. Precedence: Edge, then Preview, then Off.
//   Off      every deployment: robots.txt lets crawlers in, so they can read the noindex every response carries, and says
//            no to search, AI input and training; no sitemap or llms.txt; the signed-out page and its Markdown are still
//            served, for a signed-out visitor and the owner's own coding agents.
//   Edge     sign-in in front of the whole app ([auth] provider or AGC_AUTH_PROVIDER = edge): / is the SPA shell. This app
//            can't run behind the edge (EDGE-16, agentcloud.toml); the rule is the starter's. robots.txt and the header
//            are Off's, as everywhere.
//   Preview  a private preview (AGC_PREVIEW_EXPIRES_AT, or X-Agc-Preview: private on the request): as Edge.
// There's no switch to turn indexing on: nothing needs one.
import { readFileSync } from 'node:fs';
import type { Context } from 'hono';
import { parse } from 'smol-toml';

export type Mode = 'off' | 'edge' | 'preview';

type Manifest = { auth?: { provider?: string } };
let manifest: Manifest | null = null;
function readManifest(): Manifest {
  if (manifest) return manifest;
  try { manifest = parse(readFileSync('agentcloud.toml', 'utf8')) as Manifest; } catch { manifest = {}; }
  return manifest;
}

// The starter's provider precedence (its main.ts): edge if either the runtime or the manifest says edge; otherwise the
// runtime value when it's none, else the manifest's.
export function resolveProvider(manifestProvider: string | undefined, runtime: string | undefined): string | undefined {
  if (runtime === 'edge' || manifestProvider === 'edge') return 'edge';
  return runtime === 'none' ? 'none' : manifestProvider;
}
export const provider = () => resolveProvider(readManifest().auth?.provider, process.env.AGC_AUTH_PROVIDER);

export function visibility(c: Context, p: string | undefined = provider()): Mode {
  if (p === 'edge') return 'edge';
  if (process.env.AGC_PREVIEW_EXPIRES_AT || c.req.header('X-Agc-Preview') === 'private') return 'preview';
  return 'off';
}

// WEB-2's header, on every response the app sends, in every mode, a mirror's included (dev.ts).
export const ROBOTS_HEADER = 'noindex, nofollow';
// robots.txt, the same wherever the app answers it (production, Edge, Preview, a mirror, a suspended registry): it lets
// crawlers in, so they read the noindex every response carries, and says no to search, AI input and training.
export const ROBOTS_TXT = 'User-agent: *\nContent-Signal: search=no, ai-input=no, ai-train=no\nAllow: /\n';
