import react from '@vitejs/plugin-react';
import { lstatSync, readdirSync, realpathSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig, type Plugin } from 'vite';

// Vite's build copies web/public into web/dist following links, so a link there would publish its target (anything on
// the machine) as an ordinary file the production server then serves. The build refuses any link or special file there.
function noLinksInPublic(): Plugin {
  return {
    name: 'protostash:no-links-in-public',
    apply: 'build',
    buildStart() {
      const root = 'web/public';
      const walk = (dir: string) => {
        for (const entry of readdirSync(dir)) {
          const path = join(dir, entry);
          const stat = lstatSync(path);
          if (stat.isDirectory()) walk(path);
          else if (!stat.isFile()) this.error(`web/public/${relative(root, path)} is a link or a special file: put the file itself there, or nothing`);
        }
      };
      let top;
      try { top = lstatSync(root); } catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') return; throw e; }
      if (!top.isDirectory()) this.error('web/public is a link or a file: make it a folder of files, or remove it');
      walk(root);
    },
  };
}

// Vite's own default server.fs.deny (vite 8). Vite doesn't export it, and setting deny replaces it, so it's copied here;
// server/dev-mirror.test.ts compares it with what resolveConfig() gives with no override, so an upgrade that adds a
// default fails a test.
export const VITE_DEFAULT_DENY = ['.env', '.env.*', '*.{crt,pem,key,p12,pfx,cer,der}', '.npmrc', '.yarnrc.yml', '**/.git/**'];
// On a mirror, Vite must never serve the prerender's bundle and intermediates (build/), a local build's output (web/dist),
// or a discovery file under web/public (the server always generates those). Vite matches these globs against absolute
// real paths, so each is anchored to this checkout's own real path, glob characters escaped: a checkout that itself sits
// under a folder named build (/tmp/build/protostash) still serves its source.
const HERE = realpathSync(dirname(fileURLToPath(import.meta.url))).replace(/[\\*?[\]{}()!+@]/g, '\\$&');
export const APP_DENY = ['build/**', 'web/dist/**', 'web/public/robots.txt', 'web/public/sitemap.xml', 'web/public/llms.txt'].map((p) => `${HERE}/${p}`);

// The UI lives in web/ and builds to web/dist, which the server serves in production. The prerender's SSR build
// (npm run build's second step) copies no public files. server/dev.ts loads this file by name (configFile), since with
// root: 'web' Vite would look for a config in web/.
export default defineConfig(({ isSsrBuild }) => ({
  root: 'web',
  plugins: [react(), noLinksInPublic()],
  build: { outDir: 'dist', emptyOutDir: true, copyPublicDir: !isSsrBuild },
  server: { fs: { deny: [...VITE_DEFAULT_DENY, ...APP_DENY] } },
}));
