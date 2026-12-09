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

## 4. Host your own copy (requires an agent.cloud account)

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
