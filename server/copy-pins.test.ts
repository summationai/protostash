// scripts/copy-from-bsr.ts reads the pins to copy from consumers' lockfiles: only buf.build's packages, each once.
import assert from 'node:assert/strict';
import test from 'node:test';
import { pinsIn } from '../scripts/copy-from-bsr.ts';

const PY = 'acme-common-grpc-python==1.78.1.1.20261102101530+0b5e2a1c9d4f';
const NPM = '@buf/acme_common.bufbuild_es@2.11.0-20261102101530-0b5e2a1c9d4f.1';

test('uv.lock: packages whose source is buf.build, nothing from other indexes', () => {
  const lock = `version = 1

[[package]]
name = "acme-common-grpc-python"
version = "1.78.1.1.20261102101530+0b5e2a1c9d4f"
source = { registry = "https://buf.build/gen/python" }
dependencies = [
    { name = "grpcio" },
]
wheels = [
    { url = "https://buf.build/gen/python/acme-common-grpc-python/acme_common_grpc_python-1.78.1.1.20261102101530+0b5e2a1c9d4f-py3-none-any.whl" },
]

[[package]]
name = "grpcio"
version = "1.78.1"
source = { registry = "https://pypi.org/simple" }

[[package]]
name = "acme-other-grpc-python"
version = "1.85.2.1.20261102101530+0b5e2a1c9d4f"
source = { registry = "https://acme--protostash.ac0.app/gen/python" }
`;
  assert.deepEqual(pinsIn('/repo/uv.lock', lock), [PY]);
});

test('yarn.lock: @buf packages from Yarn 2+ and Yarn 1 lockfiles', () => {
  const berry = `__metadata:
  version: 8

"@buf/acme_common.bufbuild_es@npm:2.11.0-20261102101530-0b5e2a1c9d4f.1":
  version: 2.11.0-20261102101530-0b5e2a1c9d4f.1
  resolution: "@buf/acme_common.bufbuild_es@npm:2.11.0-20261102101530-0b5e2a1c9d4f.1"
  checksum: 10c0/00
  languageName: node

"@bufbuild/protobuf@npm:2.11.0":
  resolution: "@bufbuild/protobuf@npm:2.11.0"
`;
  assert.deepEqual(pinsIn('yarn.lock', berry), [NPM]);
  const classic = `"@buf/acme_common.bufbuild_es@2.11.0-20261102101530-0b5e2a1c9d4f.1":
  version "2.11.0-20261102101530-0b5e2a1c9d4f.1"
  resolved "https://buf.build/gen/npm/v1/@buf/acme_common.bufbuild_es/-/acme_common.bufbuild_es-2.11.0-20261102101530-0b5e2a1c9d4f.1.tgz#abc"
`;
  assert.deepEqual(pinsIn('yarn.lock', classic), [NPM]);
});

test('package-lock.json: @buf packages, nested ones too', () => {
  const lock = JSON.stringify({ packages: {
    '': { name: 'app' },
    'node_modules/@buf/acme_common.bufbuild_es': { version: '2.11.0-20261102101530-0b5e2a1c9d4f.1' },
    'node_modules/x/node_modules/@buf/acme_common.bufbuild_es': { version: '2.11.0-20261102101530-0b5e2a1c9d4f.1' },
    'node_modules/@bufbuild/protobuf': { version: '2.11.0' },
  } });
  assert.deepEqual(pinsIn('package-lock.json', lock), [NPM, NPM]);
});

test('a pin file: one pin per line, # comments at the start of a line or after a pin', () => {
  assert.deepEqual(pinsIn('uv.lock', `[[package]]\r\nname = "acme-common-grpc-python"\r\nversion = "1.78.1.1.20261102101530+0b5e2a1c9d4f"\r\nsource = { registry = "https://buf.build/gen/python" }\r\n`), [PY], 'CRLF lockfiles');
  assert.deepEqual(pinsIn('pins.txt', `# from uv.lock\n${PY}  # service a\n\n${NPM}\n`), [PY, NPM]);
});
