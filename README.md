# protostash

A private protobuf registry for the buf CLI, on agent.cloud. Website: [protostash.agent.cloud](https://protostash.agent.cloud/).

A drop-in replacement for the parts of the [Buf Schema Registry](https://buf.build) most teams use. The stock buf CLI
pushes to it, it serves Python and npm SDK packages under buf.build's names and versions, and it shows your modules and
their files. Consumers change one URL and one token, and nothing else. It runs on [agent.cloud](https://agent.cloud).

This is an independent project, not affiliated with or endorsed by Buf Technologies. Buf and the Buf Schema Registry
are trademarks of Buf Technologies.

## Get a registry

[![Deploy on agent.cloud](docs/deploy-on-agent-cloud.svg)](https://protostash.agent.cloud/new) Hosted for $25 a month at `https://<name>--protostash.ac0.app`.

In module paths, the owner of your hosted registry is `<name>`.

## Using it with the buf CLI

1. Open `https://<name>--protostash.ac0.app` and sign in. A fresh registry starts with `<name>/hello` on **Modules**,
   with one commit from [`examples/hello-world`](examples/hello-world). The registry builds its Python and npm SDKs
   automatically.
2. Sign the buf CLI in once per machine:

   ```sh
   buf registry login <name>--protostash.ac0.app          # opens the browser: approve to get a token
   buf registry login <name>--protostash.ac0.app --prompt # or paste a token from the Tokens page
   ```

   An owner's approval gives an admin token, which `buf push --create` needs; a member's gives a write token.
   A `BUF_TOKEN` in your environment wins over `~/.netrc` for every host, so unset it when it holds a buf.build token.
3. In `buf.yaml`, name modules with the registry's host and owner:

   ```yaml
   version: v2
   modules:
     - path: .
       name: <name>--protostash.ac0.app/<name>/<module>
   ```

   Run `buf push --create` to create a module, or `buf push` to update one. You can also push the example to the
   existing `hello` module: unchanged files reuse its commit, and changed files make a new commit. You can use the
   sample's SDK packages without pushing it first.

The registry shows your modules at `/`, each module's files, history and install lines at `/<owner>/<module>`,
any commit or label at `/<owner>/<module>/commits/<ref>`, and your tokens at `/tokens`.

## Installing SDKs

The same package names and versions as buf.build; only the host changes.

```toml
# pyproject.toml (uv reads the token from ~/.netrc, which buf registry login writes)
[[tool.uv.index]]
url = "https://<name>--protostash.ac0.app/gen/python"
```

```yaml
# .yarnrc.yml
npmScopes:
  buf:
    npmRegistryServer: "https://<name>--protostash.ac0.app/gen/npm/v1/"
    npmAuthToken: "${BSR_TOKEN}"
```

Every commit gets packages for `protocolbuffers/python`, `protocolbuffers/pyi`, `grpc/python` and `bufbuild/es`, built
by the worker after the push. Python packages come in two plugin versions: the latest (v36.2 / gRPC v1.85.2, for
protobuf 7) and v33.5 / gRPC v1.78.1 for projects on protobuf 6. Pin the gRPC package `<1.79` (or the Python package `<34`) to get the
second; each package requires its own runtime and sibling versions, so the two are never mixed.

Moving from buf.build:

- Versions consumers already pinned can be copied byte for byte, so existing lockfiles keep working:
  `scripts/copy-from-bsr.ts` reads the buf.build pins from consumers' `uv.lock`, `yarn.lock` or `package-lock.json` (or
  `name==version` and `@buf/name@version` lines from a pin file), copies them, and checks each against buf.build's file
  (`--check` only checks). A registry's `/agents.md` ("Move from buf.build") has the steps.
- While both registries take the same pushes, a daily check compares each module's digest and generated code with
  buf.build's (`server/registry/parity.ts`). It runs only where the `BUF_BUILD_TOKEN` secret is set.

## Host your own copy (requires an agent.cloud account)

Agent.cloud sign-up is invite-only today.

1. Get the code: `git clone https://github.com/summationai/protostash <app>`.
2. Bring it to agent.cloud, as AGENTS.md's "Making a copy" says: set `[app] name` in `agentcloud.toml` to `<app>` and
   leave no `org` line under it, then run `agc init --bring` with no `--name`. agc makes the app in your organization
   and writes its `org`; commit both lines.
3. Settings, as needed, in `env` on both services (`[service.web]` and `[service.worker]`) in `agentcloud.toml`:
   - `REGISTRY_OWNER`: the owner in module paths. Unset, a new registry takes the app's name. An owner is 2 to 48
     lowercase letters, digits and hyphens, starting with a letter: an app name outside that needs it.
   - `REGISTRY_ADMINS`: email addresses (comma-separated) that count as owners of the registry, for someone who isn't
     in your agent.cloud organization, such as the person you run this copy for.
   - `PARITY_REPORT_TO`: who gets the daily buf.build comparison (only where `BUF_BUILD_TOKEN` is set); one address
     or several, comma-separated. Unset, the organization's owners get it.
4. Ship it: `agc ship`. It runs at `https://<app>.ac0.app`.
5. Set the app's audience on agent.cloud, an owner's setting, so the people who use the registry can sign in (for a
   copy run for one person, their address).

For the usage steps above, replace the hosted hostname with `<app>.ac0.app` and use the owner from step 3 in
module paths (`<app>.ac0.app/<owner>/<module>`). Sign-in is for owners and members of your agent.cloud organization
and addresses in `REGISTRY_ADMINS`; organization owners and those listed addresses can approve admin tokens.

`REGISTRY_SUSPENDED`, also optional, is how a hosting operator stops a registry whose subscription ended; it takes effect
when the app is shipped with it, and anything other than these values stops the app at start:

- `read`: read-only. The Python and npm package downloads and buf's reads (`buf registry module info`,
  `buf registry whoami`) keep working. Pushes and new modules are refused, as are the pages' changes (making or revoking a token, starting or approving a
  `buf registry login`, even one approved before the switch) and agents over MCP with their sign-in. The pages still show.
- `all`: suspended. Every request is refused, every registry token included, except:
  - the health check and sign-in;
  - the signed-out page at `/`, with the files it loads (`/assets/*`, `/icon.svg`);
  - the coding-agent guide (`/agents.md`) and `/robots.txt`.

Each refusal says "This registry is read-only" or "This registry is suspended", so a CI log says why. Neither mode seeds
`hello`; the next normal start does if the registry has never held a module. Removing `hello` does not bring it back on restart.

## How it works

- **Registry API** (`server/registry/`): a small Connect server for the calls the buf CLI makes, typed from Buf's own
  public API definitions (`proto/`, generated into `server/gen/` by `npm run gen:proto`). Those paths are open to callers
  without agent.cloud's sign-in, and every call needs a registry token (`tokens.ts`); a call with none gets 401 before its
  body is read.
- **Digests** (`digest.ts`): Buf's b5 algorithm, ported from buf and checked against the digests the stock buf CLI
  computes for the test modules (`server/digest.test.ts`, `scripts/b5-from-buf-cli.sh`). A push infers which modules
  depend on which from their `import` lines.
- **SDK toolchain** (`toolchain.ts`, `Dockerfile`, `tools/`): buf 1.75, protoc 36.2, grpc_python_plugin 1.85.2 and
  protoc-gen-es 2.17.0, the versions buf.build uses. `tools/README.md` says why each is installed the way it is and how
  to rebuild the gRPC plugin.
- **Sign-in**: agent.cloud's sign-in on the registry's own pages, not agent.cloud's edge gate: npm and yarn request
  `/gen/npm/v1/@buf%2f<name>`, and the gate refuses %-encoded paths it would otherwise let through. the registry checks every
  request itself: a registry token on the CLI and package-manager paths, a signed-in owner or member of the
  organization on its pages (`registry/member.ts`).
- **Readable pages** (`server/readable.ts`, `web/src/prerender.tsx`): `npm run build` prerenders the signed-out page at
  `/` and the 404 into `build/pages.json`, outside every served tree, so a signed-out visitor and your own coding agents
  read them without JavaScript. `/` also answers in Markdown (`Accept: text/markdown` or `?format=markdown`).
- **Not indexed:** every registry is private, so no copy is indexed by search engines (`server/visibility.ts`).
  - Every response says `X-Robots-Tag: noindex, nofollow`.
  - `robots.txt` lets crawlers in, so they can read that, and says `search=no, ai-input=no, ai-train=no`.
  - There's no `sitemap.xml` or `llms.txt`. Never put any of these files in `web/public/`.
- **404s:** a path that is no page's shape answers 404. The registry's own pages still need sign-in.
- **SDK packages** (`sdk.ts`, `packages.ts`): wheels and tarballs laid out as buf.build's (METADATA, RECORD,
  package.json and tar headers; `server/packages.test.ts` spells them out), served at the same paths buf.build uses.
- **Data**: Postgres (`migrations/0006_registry.sql`): organizations, tokens (only their SHA-256), modules, commits,
  labels and an audit log. Proto file bytes are in the app's object storage, content-addressed (`blobs.ts`).

## Developing

```sh
npm ci                        # once, and after a dependency changes
agc up --detach       # your mirror: the app and worker on this machine, against a copy of the database
npm test                      # the server's tests; npm run typecheck for tsc
agc ship              # rehearse and release
```

Only Node 24 is needed for the app. The SDK toolchain is in the image; locally, point `BSR_TOOLCHAIN` at a folder with
the same layout (`buf`, `protoc/bin/protoc`, `grpc_python_plugin`, `es/node_modules/.bin/protoc-gen-es`).

The app grew from the agent.cloud TypeScript starter: `AGENTS.md` covers how agent.cloud apps work (routes, tables,
jobs, checks, sign-in), and `STORAGE.md` covers file storage.
