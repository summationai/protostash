// WEB-1 to WEB-3: the starter's prerender (v1.2.54), adapted to this app. It runs during npm run build, never in the app
// process or the browser, from the repo root:
//   vite build                                                        the UI, into web/dist
//   vite build --ssr src/prerender.tsx --outDir ../build/.prerender   this file, for node
//   node build/.prerender/prerender.js                                writes build/pages.json, removes build/.prerender
// The bundle lives in build/, outside every served tree: neither Vite on a mirror (web/) nor the static branch (web/dist)
// can reach it. The server reads it as JSON (server/readable.ts) and never loads React. No registry is indexed
// (server/visibility.ts), so unlike the starter's this writes no sitemap, llms.txt or robots allow-list.
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { renderToString } from 'react-dom/server';
import Turndown from 'turndown';
import { createRequire } from 'node:module';
import { ID_ROOT, NAME_SLOT } from '../../server/readable.ts';
import { signedOutPage, views, type View } from './pages.tsx';

const fail = (why: string): never => { throw new Error(`prerender: ${why}`); };
const dist = 'web/dist';
const index = readFileSync(`${dist}/index.html`, 'utf8');

// The root is matched by id, keeping its attributes, and the build fails unless there's exactly one empty one; likewise
// one <title>. Every insertion uses a function replacer, so a `$` in the content is never a replacement pattern.
const ROOT = new RegExp(String.raw`<div\b([^>]*${ID_ROOT}[^>]*)><\/div>`, 'gi');
// As the browser reads it: an HTML parser's elements whose id is root (entities decoded, comments and scripts skipped).
// Domino, the parser Turndown uses in Node; its own typings name another module, so it's loaded with its one signature.
const domino = createRequire(import.meta.url)('@mixmark-io/domino') as { createDocument(html: string): Document };
const roots = (html: string) => Array.from(domino.createDocument(html).getElementsByTagName('*')).filter((e) => e.id === 'root');
const parsed = roots(index);
if (parsed.length !== 1 || parsed[0]!.tagName !== 'DIV' || parsed[0]!.childNodes.length !== 0 || (index.match(ROOT) ?? []).length !== 1) fail('web/dist/index.html has no single empty <div id="root">');
if ((index.match(/<title>[^<]*<\/title>/g) ?? []).length !== 1) fail('web/dist/index.html has no single <title>');
const escape = (s: string) => s.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
const html = (view: View, body: string, head = '', title?: string) => {
  let out = index.replace(ROOT, (_, attrs: string) => `<div${attrs} data-prerendered data-page="${view}">${body}</div>`);
  if (title !== undefined) out = out.replace(/<title>[^<]*<\/title>/, () => `<title>${escape(title)}</title>`);
  out = out.replace('</head>', () => `${head}</head>`);
  // The page as the browser will read it: its one root is the one stamped (not a look-alike in a comment, say).
  const [root, ...more] = roots(out);
  if (!root || more.length || !root.hasAttribute('data-prerendered') || root.getAttribute('data-page') !== view) fail(`the prerendered ${view} page's root isn't the one the browser mounts into`);
  return out;
};
const render = (view: View) => renderToString(views[view]({ name: NAME_SLOT }));

// The signed-out page: its words, with the registry's name left as a slot the server fills per request.
const body = render('signed-out');
if (body.split(NAME_SLOT).length !== 2) fail('the signed-out page must show the registry’s name exactly once');
// Sibling elements that a flex layout separates visually (the Sign in button and the guide link) get a space between
// them first, or their Markdown runs together.
const spaced = body.replace(/(<\/[a-z][a-z0-9]*>)(?=<[a-z])/g, '$1 ');
const markdown = `${new Turndown({ headingStyle: 'atx' }).remove((node) => node.nodeName.toLowerCase() === 'svg').turndown(spaced)}\n`;
if (markdown.split(NAME_SLOT).length !== 2) fail('the signed-out page’s Markdown must show the registry’s name exactly once');
const desc = escape(signedOutPage.description);
const t = escape(signedOutPage.title);
const head = `<meta name="description" content="${desc}"><link rel="canonical" href="__PAGE_URL__">`
  + `<meta property="og:title" content="${t}"><meta property="og:description" content="${desc}">`
  + '<meta property="og:url" content="__PAGE_URL__"><meta property="og:type" content="website">';

mkdirSync('build', { recursive: true });
writeFileSync('build/pages.json', JSON.stringify({
  signedOut: { html: html('signed-out', body, head, signedOutPage.title), markdown },
  notFound: html('not-found', render('not-found'), '', `Page not found · ${signedOutPage.title}`),
}));
rmSync('build/.prerender', { recursive: true, force: true });
