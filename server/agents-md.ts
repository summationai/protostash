// Public Markdown guide served at GET /agents.md for coding agents deploying or using this registry.
import { PRODUCT_NAME } from '../web/src/brand.ts';

function sanitizeHost(raw: string | undefined): string {
  const cleaned = (raw ?? '').trim().replace(/[^a-zA-Z0-9.:-]/g, '');
  return cleaned || '<host>';
}

export function renderAgentsMd(rawHost?: string): string {
  const host = sanitizeHost(rawHost);
  return `# ${PRODUCT_NAME} — guide for coding agents

${PRODUCT_NAME} is an open-source, private protobuf registry for the stock \`buf\` CLI, running on agent.cloud. It accepts \`buf push\`, serves a browser UI for organization members, and builds Python and npm SDK packages under \`buf.build\`'s package names and version scheme.

This is an independent project, not affiliated with or endorsed by Buf Technologies. Buf and the Buf Schema Registry are trademarks of Buf Technologies.

## 1. Get a registry

[Deploy on agent.cloud](https://protostash.agent.cloud/new) to get a hosted registry for $25 a month with a hostname of the form \`<name>--protostash.ac0.app\`.

## 2. Log in and push with \`buf\`

For \`<owner>\`, use the name you chose when you created your hosted registry; for a self-hosted copy, use \`REGISTRY_OWNER\` if set, or the app name otherwise.

1. Sign in once in the browser at \`https://${host}/auth/sign-in?return_to=/\`.
2. Authenticate the \`buf\` CLI:

\`\`\`sh
buf registry login ${host}
\`\`\`

This opens \`https://${host}/device\` in the browser. An owner's approval grants an \`admin\` token (required for \`buf push --create\`); a member's approval grants a \`write\` token. Alternatively, create a token on \`https://${host}/tokens\` (owners can also create bot tokens for CI) and pass it via \`buf registry login ${host} --prompt\`.

Note: \`BUF_TOKEN\` in the environment overrides \`~/.netrc\` for every host. Unset \`BUF_TOKEN\` if it holds a \`buf.build\` token.

3. Configure \`buf.yaml\` in your schema repository:

\`\`\`yaml
version: v2
modules:
  - path: .
    name: ${host}/<owner>/hello
\`\`\`

Example schema at \`greet/v1/greet.proto\`:

\`\`\`protobuf
syntax = "proto3";

package greet.v1;

service GreetService {
  rpc Hello(HelloRequest) returns (HelloResponse);
}

message HelloRequest {
  string name = 1;
}

message HelloResponse {
  string message = 1;
}
\`\`\`

4. Push the module:

\`\`\`sh
buf push --create   # first push: creates the module (requires an admin token)
buf push            # subsequent pushes (requires a write token)
\`\`\`

## 3. Install generated SDKs

After each push, the background worker compiles the commit and publishes packages for four plugins:

- \`protocolbuffers/python\` -> \`<owner>-<module>-protocolbuffers-python\`
- \`protocolbuffers/pyi\` -> \`<owner>-<module>-protocolbuffers-pyi\`
- \`grpc/python\` -> \`<owner>-<module>-grpc-python\`
- \`bufbuild/es\` -> \`@buf/<owner>_<module>.bufbuild_es\`

### Python (uv / pip)

Index URL: \`https://${host}/gen/python\` (PEP 503). Authenticate with HTTP Basic (any username, registry token as password). \`buf registry login ${host}\` writes this credential to \`~/.netrc\`, which \`uv\` and \`pip\` read automatically.

\`\`\`toml
# pyproject.toml (uv)
[[tool.uv.index]]
url = "https://${host}/gen/python"
\`\`\`

\`\`\`sh
uv add <owner>-hello-grpc-python
# or with pip:
pip install --extra-index-url https://${host}/gen/python <owner>-hello-grpc-python
\`\`\`

Each commit has Python packages for two plugin versions. The latest (\`protocolbuffers/python\` v36.2, \`grpc/python\` v1.85.2) needs protobuf 7.36.2 or later and grpcio 1.85.1 or later. For a project on protobuf 6, use the v33.5 / v1.78.1 packages (protobuf 6.33.5 or later, grpcio 1.78.1 or later): pin \`<owner>-<module>-grpc-python<1.79\` (or \`<owner>-<module>-protocolbuffers-python<34\` without gRPC). \`protobuf<7\` alone also works for commits pushed from now on, but packages built before each wheel named its protobuf minimum say \`protobuf>=3.20\`. Each package requires its own version's runtime and sibling packages, so a resolver never mixes the two.

### npm / yarn

Registry URL for the \`@buf\` scope: \`https://${host}/gen/npm/v1/\`. Authenticate with a Bearer token: make a read token on \`https://${host}/tokens\` and export it as \`BSR_TOKEN\` (npm doesn't read the \`~/.netrc\` that \`buf registry login\` writes).

\`\`\`ini
# .npmrc
@buf:registry=https://${host}/gen/npm/v1/
//${host}/gen/npm/v1/:_authToken=\${BSR_TOKEN}
\`\`\`

\`\`\`sh
npm install @buf/<owner>_hello.bufbuild_es @bufbuild/protobuf
\`\`\`

For Yarn (\`.yarnrc.yml\`):

\`\`\`yaml
npmScopes:
  buf:
    npmRegistryServer: "https://${host}/gen/npm/v1/"
    npmAuthToken: "\${BSR_TOKEN}"
\`\`\`

## 4. Move from buf.build: copy the versions you pin

Your consumers' lockfiles pin exact buf.build package versions. Copy those files here byte for byte, then point each consumer at this registry: package names and versions stay the same, and nothing is upgraded.

You need:

- Node 24 or later and a clone of https://github.com/summationai/protostash. The script, \`scripts/copy-from-bsr.ts\`, uses only Node's built-ins, so there's nothing to install.
- A buf.build user name and a token that can read your packages.
- An admin token for this registry: an owner makes one at \`https://${host}/tokens\`.

1. Collect each consumer's lockfiles (\`uv.lock\`, \`yarn.lock\`, \`package-lock.json\`) from its default branch, while it still resolves from buf.build. The script reads the buf.build packages from them: in \`uv.lock\`, packages whose \`source\` is \`https://buf.build/gen/python\`; in \`yarn.lock\` and \`package-lock.json\`, every \`@buf/\` package. You can also list pins in a text file, one per line: \`name==version\` for Python, \`@buf/name@version\` for npm, with \`#\` starting a comment.
2. Copy them (from the clone's folder):

\`\`\`sh
export BUF_BUILD_USER=<buf.build user> BUF_BUILD_TOKEN=<buf.build token>
export BSR_URL=https://${host} BSR_TOKEN=<admin token for this registry>
node scripts/copy-from-bsr.ts ../service-a/uv.lock ../web/yarn.lock
\`\`\`

   It prints one line, like \`{"pins":12,"copied":12,"identical":12,"failed":0}\` (a version that was already here counts as \`kept\`). After copying, it compares every pin with buf.build's file: the bytes this registry serves, and the hash its index or packument states. Exit 0 means every pin is here and identical. Running it again is safe: a version already here is kept, never replaced, and checked again. A \`differs:\` line means this registry already holds another file under that version; don't switch the consumers that pin it.
3. To check again later without copying anything, run the same command with \`--check\` (\`node scripts/copy-from-bsr.ts --check ../service-a/uv.lock …\`). Any token that reads this registry works as \`BSR_TOKEN\` then.
4. Switch each consumer, and keep buf.build's settings until its lockfile resolves here:
   - **uv:** in the \`[[tool.uv.index]]\` entry whose \`url\` is \`https://buf.build/gen/python\`, change the \`url\` to \`https://${host}/gen/python\` and add \`name = "protostash"\`, then run \`uv lock\` with the uv version that wrote the lockfile (a newer uv also rewrites the whole lockfile in its own format). Git dependencies from private repositories still need their own credentials. Remove any other mention of \`https://buf.build/gen/python\` in the project's uv settings (\`extra-index-url\` or \`index-url\` under \`[tool.uv]\`), or uv keeps resolving those packages from buf.build. If \`uv lock\` changes other packages too, the lockfile was already out of date with \`pyproject.toml\`: uv brings it up to date at the same time. Locally, \`buf registry login ${host}\` writes the credential uv reads from \`~/.netrc\`. In CI, set \`UV_INDEX_PROTOSTASH_USERNAME\` (any value) and \`UV_INDEX_PROTOSTASH_PASSWORD\` (a read token). In \`uv.lock\`, expect each buf.build package's \`source\` and wheel \`url\` lines to change, and each wheel to gain a \`hash = "sha256:…"\`: buf.build's index states no hash, and this one does (step 2 compared it with buf.build's file). No version changes. If one does, that lockfile wasn't copied: run step 2 on it.
   - **Yarn 2+:** change the \`@buf\` scope's \`npmRegistryServer\` to \`https://${host}/gen/npm/v1/\`, and its \`npmAuthToken\` to a read token, then run \`yarn install\`. The \`yarn.lock\` entries stay the same.
   - **npm:** change the \`@buf:registry\` line and the token in \`.npmrc\` (section 3), then run \`npm install\`. In \`package-lock.json\`, each \`resolved\` URL changes and \`integrity\` stays the same.
5. Copied versions keep buf.build's package names, which start with your buf.build owner's name. Packages this registry builds from your pushes use this registry's owner. If the two owners are the same, a consumer upgrades in place. Otherwise, it changes package names when it moves to a newer commit.

### The daily parity check

For a self-hosted copy, while you push the same modules to both buf.build and here. Once a day, the worker compares each module with buf.build's module of the same owner and name. It checks the commit digest on \`main\`, and the generated code inside the current Python, gRPC and npm packages, without the version stamps each registry writes. It covers your modules, not copied versions: \`--check\` covers those.

- It runs only on a self-hosted copy whose app has the \`BUF_BUILD_TOKEN\` secret; a person sets it with \`agc secret set BUF_BUILD_TOKEN\`. Hosted registries don't run it: check their copies with \`--check\`.
- It emails the report to \`PARITY_REPORT_TO\`, or to the organization's owners.
- With an admin token, \`GET https://${host}/gen/parity\` returns the last 14 reports, and \`POST https://${host}/gen/parity/run\` runs the check now.
- Without the secret, a report says it was skipped. A module whose owner or name differs on buf.build shows as missing there.

## 5. Host your own copy (requires an agent.cloud account)

Agent.cloud sign-up is invite-only today. Follow the "Making a copy" section of \`AGENTS.md\` in the repository:

1. Clone the repository.
2. In \`agentcloud.toml\`, set \`[app] name\` to the copy's name, and make sure there is no \`org\` line under \`[app]\`.
3. Run \`agc init --bring\` with no \`--name\` flag. \`agc\` creates the app in your person's organization and writes its \`org\` line.
4. Commit both lines in \`agentcloud.toml\`.
5. Run \`agc ship\`.

- By default, a new registry with no modules takes the app's name as its owner.
- An owner must be 2 to 48 lowercase letters, digits, and hyphens, starting with a letter.
- To choose a different owner (or if the app name does not fit that rule), set \`REGISTRY_OWNER\` in both \`[service.web] env\` and \`[service.worker] env\` in \`agentcloud.toml\`.
- Web sign-in is restricted to owners and members of the agent.cloud organization, plus addresses in \`REGISTRY_ADMINS\`. To run a copy for someone outside that organization, add their email address to \`REGISTRY_ADMINS\` (comma-separate several): each listed address counts as a registry owner. Set \`PARITY_REPORT_TO\` to send the daily buf.build comparison to them.
- The repository README explains how operators can use \`REGISTRY_SUSPENDED\` to make a registry read-only or suspend it.

## Scope and limits

- SDK packages are generated inside the registry for \`protocolbuffers/python\`, \`protocolbuffers/pyi\`, \`grpc/python\`, and \`bufbuild/es\` only. There are no remote plugins for \`buf generate\`.
- Covers \`buf registry login\`, \`buf registry whoami\`, \`buf push\` (\`--create\`), browsing \`.proto\` files and commit history, and Python/npm SDK registries. Does not implement schema search, generated reference docs, or server-side lint/breaking checks.
- Implements \`CommitService\`, \`GraphService\`, and \`DownloadService\`. The registry tests verify resolving a commit, looking up its graph, and downloading its source files through those RPCs. They do not verify end-to-end \`buf dep update\` or \`buf export\` with the stock CLI.
`;
}
