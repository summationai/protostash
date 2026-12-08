# Hello world

A fresh copy of the registry already has `hello`, seeded from this folder's `greet/v1/greet.proto` and module README.
The registry builds Python and npm SDK packages for that commit. You can use them without pushing first.

Replace two values in the snippets below: `<registry-host>` (the registry address without `https://`) and `<owner>`
(the owner in module paths and package names).

| Deployment | `<registry-host>` | `<owner>` |
| - | - | - |
| Hosted | `<name>--protostash.ac0.app` | `<name>` |
| Self-hosted | `<app>.ac0.app` | `<app>`, or `REGISTRY_OWNER` if set |

The checked-in files use `<your-app>` for both. Replace the whole `<your-app>.ac0.app` with your registry host in
`buf.yaml`, `python/pyproject.toml`, and `node/.npmrc`. Replace the remaining `<your-app>` with your owner in
`buf.yaml`, `python/pyproject.toml`, `node/package.json`, and `node/hello.mjs`.

## What you need

- A registry (see [Get a registry](../../README.md#get-a-registry) in the main README).
- The buf CLI.
- Python 3.10 or later, with uv or pip.
- Node.js with npm.

## 1. Sign in and optionally push the module

Sign in at `https://<registry-host>`. Set the module name in `buf.yaml` to `<registry-host>/<owner>/hello`, then,
from this folder:

```sh
buf registry login <registry-host>     # approve in the browser; the CLI saves the token in ~/.netrc
buf push --create                      # optional; creates hello only if it doesn't exist
```

If `hello` already exists, a write token is enough. An unchanged push reuses the existing commit; a change to
`greet/v1/greet.proto` or to this module README makes a new one. If `hello` does not exist, an admin token is needed to
create it: an organization owner's approval at login gives one, while a member's gives a write token.

A `BUF_TOKEN` in your environment wins over `~/.netrc` for every host, so unset it if it holds a buf.build token.

## 2. Wait for the packages

The initial seed queues the same SDK build as a push that creates a commit. If that build isn't already done, the
registry's worker picks it up at its next poll (at most 10 minutes later, when it's idle). The module's page,
`https://<registry-host>/<owner>/hello`, shows install lines once the packages exist.

Each commit gets these packages:

| Registry | Package | Holds |
| - | - | - |
| Python | `<owner>-hello-protocolbuffers-python` | `greet/v1/greet_pb2.py` |
| Python | `<owner>-hello-protocolbuffers-pyi` | `greet/v1/greet_pb2.pyi` |
| Python | `<owner>-hello-grpc-python` | `greet/v1/greet_pb2_grpc.py` |
| npm | `@buf/<owner>_hello.bufbuild_es` | `greet/v1/greet_pb.js` and `greet_pb.d.ts` |

The grpc-python package depends on protocolbuffers-python, which depends on protocolbuffers-pyi, so installing the
first brings in the other two.

## 3. Python

pip and uv send the token `buf registry login` saved in `~/.netrc` to the registry's index.

With uv, `python/pyproject.toml` adds the index:

```toml
[project]
dependencies = ["<owner>-hello-grpc-python"]

[[tool.uv.index]]
name = "registry"
url = "https://<registry-host>/gen/python"
```

```sh
cd python
uv run hello.py
```

Or with pip, in a virtual environment:

```sh
pip install --extra-index-url https://<registry-host>/gen/python <owner>-hello-grpc-python
python python/hello.py
```

`python/hello.py` builds a `HelloRequest`, serializes it, and reads it back:

```python
from greet.v1 import greet_pb2, greet_pb2_grpc

request = greet_pb2.HelloRequest(name="world")
data = request.SerializeToString()
print(f"{len(data)} bytes: {data.hex()}")

decoded = greet_pb2.HelloRequest.FromString(data)
print(f"decoded: name={decoded.name!r}")

print(f"stub: {greet_pb2_grpc.GreetServiceStub.__name__}")
```

```text
7 bytes: 0a05776f726c64
decoded: name='world'
stub: GreetServiceStub
```

Leave `protobuf` unpinned, or pin a recent version: the generated code checks at import that the protobuf runtime is at
least as new as the compiler that made it.

## 4. Node

npm doesn't read `~/.netrc`, so it takes the token from an environment variable. Make a read token on your registry's
**Tokens** page (`https://<registry-host>/tokens`) and export it as `BSR_TOKEN` (not `BUF_TOKEN`, which the buf
CLI would then use for every host).

`node/.npmrc` points the `@buf` scope at the registry:

```ini
@buf:registry=https://<registry-host>/gen/npm/v1/
//<registry-host>/gen/npm/v1/:_authToken=${BSR_TOKEN}
```

With yarn (Berry), `.yarnrc.yml` does the same:

```yaml
npmScopes:
  buf:
    npmRegistryServer: "https://<registry-host>/gen/npm/v1/"
    npmAuthToken: "${BSR_TOKEN}"
```

```sh
cd node
export BSR_TOKEN=sbr_...   # the token you made
npm install
node hello.mjs
```

`node/package.json` asks for the `latest` tag. Each version is `2.17.0-<commit time>-<commit id>.1`, a prerelease to
semver, so a range like `^2.17.0` doesn't match it: pin the exact version from the module's page, or use `latest`.
`@bufbuild/protobuf` is the package's peer dependency.

`node/hello.mjs`:

```js
import { create, fromBinary, toBinary, toJson } from "@bufbuild/protobuf";
import { HelloRequestSchema } from "@buf/<owner>_hello.bufbuild_es/greet/v1/greet_pb.js";

const request = create(HelloRequestSchema, { name: "world" });
const data = toBinary(HelloRequestSchema, request);
console.log(`${data.length} bytes: ${Buffer.from(data).toString("hex")}`);

const decoded = fromBinary(HelloRequestSchema, data);
console.log("decoded:", JSON.stringify(toJson(HelloRequestSchema, decoded)));
```

```text
7 bytes: 0a05776f726c64
decoded: {"name":"world"}
```

Both languages write the same 7 bytes: field 1 (`0a`), length 5 (`05`), then `world`.
