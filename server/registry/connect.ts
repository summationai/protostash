// A small Connect unary server for the Buf registry API: POST /<package>.<Service>/<Method>.
// The buf CLI speaks the Connect protocol with binary protobuf (application/proto); JSON (application/json) also works,
// which `buf curl` and tests use. Errors are Connect's JSON error body with its HTTP status.
// https://connectrpc.com/docs/protocol#unary-request
import { create, fromBinary, fromJson, toBinary, toJson, type DescMessage, type MessageInitShape, type MessageShape } from '@bufbuild/protobuf';
import type { GenService } from '@bufbuild/protobuf/codegenv2';
import type { Context, Hono } from 'hono';
import { gunzipSync } from 'node:zlib';
import { log } from '../log.ts';

export type Code = 'invalid_argument' | 'unauthenticated' | 'permission_denied' | 'not_found' | 'already_exists' | 'failed_precondition' | 'unimplemented' | 'internal';
const STATUS: Record<Code, 400 | 401 | 403 | 404 | 409 | 412 | 501 | 500> = {
  invalid_argument: 400, unauthenticated: 401, permission_denied: 403, not_found: 404,
  already_exists: 409, failed_precondition: 412, unimplemented: 501, internal: 500,
};

export class ConnectError extends Error {
  readonly code: Code;
  constructor(code: Code, message: string) { super(message); this.code = code; }
}

const MAX_BODY = 32 * 1024 * 1024;

// One handler per method; the request is decoded and the response encoded for it.
type Handler<I extends DescMessage, O extends DescMessage> = (req: MessageShape<I>, c: Context) => Promise<MessageInitShape<O>>;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyService = GenService<any>;

export function serve<S extends AnyService>(
  app: Hono<any>, // eslint-disable-line @typescript-eslint/no-explicit-any
  service: S,
  handlers: { [M in keyof S['method']]?: Handler<S['method'][M]['input'], S['method'][M]['output']> },
) {
  for (const [localName, method] of Object.entries(service.method) as [string, { name: string; input: DescMessage; output: DescMessage }][]) {
    const handler = handlers[localName as keyof typeof handlers] as Handler<DescMessage, DescMessage> | undefined;
    app.post(`/${service.typeName}/${method.name}`, async (c) => {
      const json = (c.req.header('content-type') ?? '').startsWith('application/json');
      try {
        // No credentials at all: refused before the body is read (agent.cloud's rule for paths outside its sign-in gate).
        if (!c.req.header('authorization')) throw new ConnectError('unauthenticated', 'missing token: run `buf registry login`');
        if (!handler) throw new ConnectError('unimplemented', `${service.typeName}/${method.name} is not supported by this registry`);
        let body = new Uint8Array(await c.req.arrayBuffer());
        if (body.length > MAX_BODY) throw new ConnectError('invalid_argument', 'request too large');
        if ((c.req.header('content-encoding') ?? '').toLowerCase() === 'gzip') body = new Uint8Array(gunzipSync(body, { maxOutputLength: MAX_BODY }));
        else if (c.req.header('content-encoding') && c.req.header('content-encoding') !== 'identity') throw new ConnectError('unimplemented', 'unsupported content-encoding');
        let req;
        try {
          req = json ? fromJson(method.input, body.length ? JSON.parse(new TextDecoder().decode(body)) : {}) : fromBinary(method.input, body);
        } catch {
          throw new ConnectError('invalid_argument', 'request body is not a valid message');
        }
        const out = create(method.output, await handler(req, c));
        return json
          ? c.json(toJson(method.output, out) as object)
          : c.body(toBinary(method.output, out), 200, { 'content-type': 'application/proto' });
      } catch (e) {
        const err = e instanceof ConnectError ? e : null;
        if (!err) log.error('registry call failed', { rpc: `${service.typeName}/${method.name}`, error: (e as Error).message, stack: (e as Error).stack });
        const code: Code = err?.code ?? 'internal';
        return c.json({ code, message: err?.message ?? 'internal error' }, STATUS[code]);
      }
    });
  }
}
