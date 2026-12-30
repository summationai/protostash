// Startup database retry (server/registry/startup.ts): transient DNS and Postgres connection failures during boot
// retry with exponential backoff up to the budget; other errors throw at once. Runs with a fake clock and no database.
import assert from 'node:assert/strict';
import { test } from 'node:test';

process.env.DATABASE_URL ??= 'postgres://test@127.0.0.1:9/test'; // db.ts needs one; nothing here connects
const { startRegistry, transientDbErrorCode, withStartupRetry } = await import('./registry/startup.ts');

type LogLine = { level: string; msg: string; code?: string; attempt?: number; attempts?: number; wait_ms?: number; elapsed_ms?: number };

function fakeClock() {
  let time = 0;
  const waits: number[] = [];
  return {
    now: () => time,
    advance: (ms: number) => { time += ms; },
    sleep: async (ms: number) => { waits.push(ms); time += ms; },
    waits,
  };
}

async function captureStderr<T>(fn: () => Promise<T>): Promise<{ value?: T; error?: unknown; raw: string; lines: LogLine[] }> {
  const write = process.stderr.write;
  let raw = '';
  process.stderr.write = ((chunk: string | Uint8Array) => {
    raw += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
    return true;
  }) as typeof process.stderr.write;
  try {
    const value = await fn();
    return { value, raw, lines: parseLines(raw) };
  } catch (error) {
    return { error, raw, lines: parseLines(raw) };
  } finally {
    process.stderr.write = write;
  }
}

function parseLines(raw: string): LogLine[] {
  return raw.split('\n').filter(Boolean).map((line) => JSON.parse(line) as LogLine);
}

const coded = (code: string, message = `error ${code}`) => Object.assign(new Error(message), { code });

test('classifier: Node DNS/socket codes, pg connection errors and Postgres connection/shutdown SQLSTATEs are transient', () => {
  for (const code of ['EAI_AGAIN', 'ENOTFOUND', 'ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'EPIPE', 'EHOSTUNREACH', 'ENETUNREACH']) {
    assert.equal(transientDbErrorCode(coded(code, `getaddrinfo ${code} db.internal.example`)), code, code);
  }
  for (const sqlstate of ['08000', '08001', '08003', '08004', '08006', '08007', '08P01', '57P01', '57P02', '57P03']) {
    assert.equal(transientDbErrorCode(coded(sqlstate, 'database connection failed')), sqlstate, sqlstate);
  }
  assert.equal(transientDbErrorCode(new Error('timeout exceeded when trying to connect')), 'connection_timeout');
  assert.equal(transientDbErrorCode(new Error('Connection terminated')), 'connection_terminated');
  assert.equal(transientDbErrorCode(new Error('Connection terminated unexpectedly')), 'connection_terminated');
  assert.equal(transientDbErrorCode(new Error('Connection terminated due to connection timeout')), 'connection_terminated');
  assert.equal(
    transientDbErrorCode(new AggregateError([coded('ECONNREFUSED'), coded('ENETUNREACH')])),
    'ECONNREFUSED',
  );
});

test('classifier: SQL, config and plain errors are not transient', () => {
  for (const err of [
    coded('42P01', 'relation "orgs" does not exist'),
    coded('23505', 'duplicate key value violates unique constraint'),
    coded('28P01', 'password authentication failed'),
    coded('57014', 'canceling statement due to user request'),
    coded('ENOENT', 'no such file or directory'),
    coded('08', 'not a five-character sqlstate'),
    coded('42P01', 'relation "Connection terminated" does not exist'),
    new Error('something went wrong'),
    new Error('the registry has no organization; it serves exactly one'),
    new AggregateError([coded('ECONNREFUSED'), coded('42P01')]),
    new AggregateError([]),
    null,
    undefined,
    'EAI_AGAIN',
  ]) {
    assert.equal(transientDbErrorCode(err), null, String(err));
  }
});

test('retries a transient error twice, logs two warn lines without the host, and resolves on success', async () => {
  const clock = fakeClock();
  let calls = 0;
  const host = 'db-primary.internal.example';

  const result = await captureStderr(() => withStartupRetry(async () => {
    calls++;
    if (calls <= 2) throw coded('EAI_AGAIN', `getaddrinfo EAI_AGAIN ${host}`);
    return 'ready';
  }, { now: clock.now, sleep: clock.sleep }));

  assert.equal(result.error, undefined);
  assert.equal(result.value, 'ready');
  assert.equal(calls, 3);
  assert.deepEqual(clock.waits, [1_000, 2_000]);
  assert.equal(result.lines.length, 2);
  assert.deepEqual(
    result.lines.map(({ level, code, attempt, wait_ms }) => ({ level, code, attempt, wait_ms })),
    [
      { level: 'warn', code: 'EAI_AGAIN', attempt: 1, wait_ms: 1_000 },
      { level: 'warn', code: 'EAI_AGAIN', attempt: 2, wait_ms: 2_000 },
    ],
  );
  assert.ok(!result.raw.includes(host), 'warn log must not include the database host');
});

test('a non-transient error throws at once with zero retries', async () => {
  const clock = fakeClock();
  let calls = 0;
  const failure = coded('42P01', 'relation "orgs" does not exist');

  const result = await captureStderr(() => withStartupRetry(async () => {
    calls++;
    throw failure;
  }, { now: clock.now, sleep: clock.sleep }));

  assert.equal(result.error, failure);
  assert.equal(calls, 1);
  assert.deepEqual(clock.waits, []);
  assert.deepEqual(result.lines, []);
});

test('startRegistry throws a bad REGISTRY_OWNER at once with zero retries', async () => {
  const clock = fakeClock();
  const prev = process.env.REGISTRY_OWNER;
  process.env.REGISTRY_OWNER = 'Bad_Owner';
  try {
    const result = await captureStderr(() => startRegistry({ now: clock.now, sleep: clock.sleep }));
    assert.ok(result.error instanceof Error);
    assert.match(result.error.message, /isn't an owner name/);
    assert.deepEqual(clock.waits, []);
    assert.deepEqual(result.lines, []);
  } finally {
    if (prev === undefined) delete process.env.REGISTRY_OWNER;
    else process.env.REGISTRY_OWNER = prev;
  }
});

test('transient errors past the 120 s budget log one error line with code and total, then throw the original error', async () => {
  const clock = fakeClock();
  const host = 'db-primary.internal.example';
  const lastError = coded('EAI_AGAIN', `getaddrinfo EAI_AGAIN ${host}`);
  let calls = 0;

  const result = await captureStderr(() => withStartupRetry(async () => {
    calls++;
    throw calls === 12 ? lastError : coded('EAI_AGAIN', `getaddrinfo EAI_AGAIN ${host}`);
  }, { now: clock.now, sleep: clock.sleep }));

  assert.equal(result.error, lastError);
  assert.equal(calls, 12);
  assert.deepEqual(clock.waits, [1_000, 2_000, 4_000, 8_000, 15_000, 15_000, 15_000, 15_000, 15_000, 15_000, 15_000]);
  assert.equal(clock.now(), 120_000);

  const warns = result.lines.filter((l) => l.level === 'warn');
  const errors = result.lines.filter((l) => l.level === 'error');
  assert.equal(warns.length, 11);
  assert.equal(errors.length, 1);
  assert.equal(errors[0]!.code, 'EAI_AGAIN');
  assert.equal(errors[0]!.elapsed_ms, 120_000);
  assert.ok(!result.raw.includes(host), 'logs must not include the database host');
});

test('slow failing attempts clamp the final wait to the remaining 120 s budget', async () => {
  const clock = fakeClock();
  const failure = coded('57P03', 'the database system is starting up');

  const result = await captureStderr(() => withStartupRetry(async () => {
    clock.advance(10_000);
    throw failure;
  }, { now: clock.now, sleep: clock.sleep }));

  assert.equal(result.error, failure);
  // Attempt 1..7 take 10 s each and wait 1, 2, 4, 8, 15, 15, 5 s (clamped to the 120 s budget); attempt 8 fails past 120 s.
  assert.deepEqual(clock.waits, [1_000, 2_000, 4_000, 8_000, 15_000, 15_000, 5_000]);
  const errors = result.lines.filter((l) => l.level === 'error');
  assert.equal(errors.length, 1);
  assert.equal(errors[0]!.code, '57P03');
  assert.equal(errors[0]!.elapsed_ms, 130_000);
});
