import { readFile } from 'node:fs/promises';
import { create } from '@bufbuild/protobuf';
import { tx } from '../db.ts';
import { ModuleRefSchema } from '../gen/buf/registry/module/v1/module_pb.js';
import { log } from '../log.ts';
import { put } from '../storage.ts';
import { createModule, finishUpload, upload } from './service.ts';
import { SUSPENDED } from './suspend.ts';
import { ownerFromConfig, theOrg } from './tokens.ts';

class SeedUnavailable extends Error {}

const TRANSIENT_CODES = new Set([
  'EAI_AGAIN',
  'ENOTFOUND',
  'ECONNREFUSED',
  'ECONNRESET',
  'ETIMEDOUT',
  'EPIPE',
  'EHOSTUNREACH',
  'ENETUNREACH',
  '57P01',
  '57P02',
  '57P03',
]);
const SQLSTATE_CONNECTION = /^08[0-9A-Z]{3}$/;

export const STARTUP_RETRY_DEFAULTS = {
  initialWaitMs: 1_000,
  maxWaitMs: 15_000,
  maxTotalMs: 120_000,
} as const;

export type StartupRetryOptions = {
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  initialWaitMs?: number;
  maxWaitMs?: number;
  maxTotalMs?: number;
};

function classifyTransientDbError(error: unknown, depth: number): string | null {
  if (!error || typeof error !== 'object') return null;
  const code = 'code' in error && typeof error.code === 'string' ? error.code : undefined;
  if (code) {
    if (TRANSIENT_CODES.has(code) || SQLSTATE_CONNECTION.test(code)) return code;
    return null;
  }
  if (depth < 4 && error instanceof AggregateError && error.errors.length > 0) {
    const codes = error.errors.map((inner) => classifyTransientDbError(inner, depth + 1));
    return codes.every((c): c is string => c !== null) ? codes[0]! : null;
  }
  const message = 'message' in error && typeof error.message === 'string' ? error.message : '';
  if (message.includes('timeout exceeded when trying to connect')) return 'connection_timeout';
  if (message.includes('Connection terminated')) return 'connection_terminated';
  return null;
}

// Returns a safe error code or SQLSTATE when `error` is a transient DNS or database connection failure, or null
// otherwise. Never returns the raw error message, which may carry the database host or URL.
export function transientDbErrorCode(error: unknown): string | null {
  return classifyTransientDbError(error, 0);
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

// Retries transient DNS or database connection errors during boot with exponential backoff (1 s, doubling, capped at
// 15 s per wait, at most 120 s total). Any other error throws at once.
export async function withStartupRetry<T>(fn: () => Promise<T>, opts: StartupRetryOptions = {}): Promise<T> {
  const now = opts.now ?? Date.now;
  const sleep = opts.sleep ?? defaultSleep;
  const initialWaitMs = opts.initialWaitMs ?? STARTUP_RETRY_DEFAULTS.initialWaitMs;
  const maxWaitMs = opts.maxWaitMs ?? STARTUP_RETRY_DEFAULTS.maxWaitMs;
  const maxTotalMs = opts.maxTotalMs ?? STARTUP_RETRY_DEFAULTS.maxTotalMs;
  const startedAt = now();
  let delayMs = initialWaitMs;

  for (let attempt = 1; ; attempt++) {
    try {
      return await fn();
    } catch (error) {
      const code = transientDbErrorCode(error);
      if (!code) throw error;
      const elapsedMs = Math.max(0, now() - startedAt);
      const remainingMs = maxTotalMs - elapsedMs;
      if (remainingMs <= 0) {
        log.error('database unavailable at startup, giving up', { code, attempts: attempt, elapsed_ms: elapsedMs });
        throw error;
      }
      const waitMs = Math.min(delayMs, remainingMs);
      log.warn('database unavailable at startup, retrying', { code, attempt, wait_ms: waitMs });
      await sleep(waitMs);
      delayMs = Math.min(delayMs * 2, maxWaitMs);
    }
  }
}

async function writeSeedBlob(key: string, bytes: Uint8Array, contentType?: string) {
  const signal = AbortSignal.timeout(5_000);
  // The SDK can spend time resolving credentials or backing off before it checks the request signal.
  const deadline = new Promise<never>((_, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  });
  try {
    await Promise.race([put(key, bytes, contentType, signal), deadline]);
  } catch (cause) {
    throw new SeedUnavailable('writing sample files to storage', { cause: signal.aborted ? signal.reason : cause });
  }
}

async function startRegistryOnce() {
  await ownerFromConfig();
  const { id } = await theOrg();
  return tx(async (db) => {
    // Lock before asking about modules. The other startup (or a first manual create) sees the committed decision.
    const { rows: [org] } = await db.query<{ name: string; hello_seed_state: 0 | 1 | 2 | null }>(
      'SELECT name, hello_seed_state FROM orgs WHERE id = $1 FOR UPDATE', [id]);
    if (org!.hello_seed_state === 1 || org!.hello_seed_state === 2) return;
    if ((await db.query('SELECT 1 FROM modules WHERE org_id = $1 LIMIT 1', [id])).rowCount) return;
    if (SUSPENDED) {
      if (org!.hello_seed_state === null) await db.query('UPDATE orgs SET hello_seed_state = 0 WHERE id = $1', [id]);
      return;
    }

    // Keep the org lock while undoing seed writes and recording a retryable deferral.
    await db.query('SAVEPOINT hello_seed');
    try {
      // Buf includes the module README in its manifest too. Read both files from the shipped example.
      const files = await Promise.all(['greet/v1/greet.proto', 'README.md'].map(async (path) => ({
        path, content: await readFile(new URL(`../../examples/hello-world/${path}`, import.meta.url)),
      }))).catch((cause: unknown) => { throw new SeedUnavailable('reading sample files', { cause }); });
      // A registry action has neither a person nor a token. Use the same writes as CreateModules and Upload.
      const who = { orgId: id, orgName: org!.name, userId: null, tokenId: null };
      const module = await createModule(db, who, 'hello');
      const result = await upload(db, { contents: [{
        moduleRef: create(ModuleRefSchema, { value: { case: 'id', value: module.id.replaceAll('-', '') } }),
        files, scopedLabelRefs: [], sourceControlUrl: '',
      }], depCommitIds: [] }, who, writeSeedBlob);
      await db.query('UPDATE orgs SET hello_seed_state = 2 WHERE id = $1', [id]);
      return result;
    } catch (error) {
      if (!(error instanceof SeedUnavailable)) throw error;
      await db.query('ROLLBACK TO SAVEPOINT hello_seed');
      if (org!.hello_seed_state === null) await db.query('UPDATE orgs SET hello_seed_state = 0 WHERE id = $1', [id]);
      const cause = error.cause as (Error & { code?: string }) | undefined;
      log.warn('hello seed deferred', { step: error.message, error: cause?.message ?? String(cause), code: cause?.code });
    }
  });
}

export async function startRegistry(opts?: StartupRetryOptions) {
  const saved = await withStartupRetry(startRegistryOnce, opts);
  if (saved) finishUpload(saved);
}
