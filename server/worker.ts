// Background work: jobs from the `jobs` table, claimed with a lease (AGENTS.md "Background work"). A job a dead worker
// held runs again once its lease lapses, so every job is safe to run twice: emails carry a key that names the message,
// and agent.cloud sends each key once. On SIGTERM the worker finishes the job in hand and exits.
//
// With nothing to do it backs off (10 s, 20 s, 40 s … up to 10 minutes) and holds no database connection between polls,
// so the database can go to sleep. A job a request queues doesn't wait for that: the web process runs it just after it
// answers (JOB-5, jobs.ts), and this loop is its backstop.
//
// When it starts and once a day after, it deletes jobs done over 30 days ago (JOB-6), just before a poll, so that never
// wakes the database on its own. Not in a rehearsal (AGC_RUN=rehearsal).
import { required } from './env.ts';
import { claim, prune, work } from './jobs.ts';
import { log } from './log.ts';
import { moveFilesToStorage } from './registry/blobs.ts';
import { pruneRegistry } from './registry/retention.ts';
import { dailyParity } from './registry/parity.ts';
import { queueMissingSdks } from './registry/sdk.ts';
import { selfTest } from './registry/selftest.ts';
import { startRegistry } from './registry/startup.ts';

required('DATABASE_URL', 'AGC_EMAIL_URL', 'AGC_EMAIL_TOKEN'); // a missing one stops the worker at once, with its name
const POLL_S = Number(process.env.WORKER_POLL_SECONDS ?? 10);
const IDLE_MAX_S = Number(process.env.WORKER_IDLE_MAX_SECONDS ?? 600);
const DAY_MS = 86_400_000;

let stopping = false;
let wake: () => void = () => {};

async function main() {
  await startRegistry();
  log.info('worker ready');
  // Prove the image's SDK toolchain runs, once per start, off the job loop (registry/selftest.ts).
  void selfTest().catch((e: Error) => log.error('toolchain self-test failed', { error: e.message }));
  // Proto bytes kept in Postgres by early versions of this app move to object storage, once (content-addressed, safe to
  // repeat).
  if (process.env.AGC_RUN !== 'rehearsal' && process.env.AGC_STORAGE_BUCKET) {
    void moveFilesToStorage().then(() => queueMissingSdks())
      .catch((e: Error) => log.error('moving commit files or queueing sdk builds failed', { error: e.message }));
  }
  let wait = POLL_S;
  let pruneAt = Date.now();
  while (!stopping) {
    if (Date.now() >= pruneAt && process.env.AGC_RUN !== 'rehearsal') {
      pruneAt = Date.now() + DAY_MS;
      await prune().then((count) => log.info('deleted jobs done over 30 days ago', { count }),
        (e) => log.warn('couldn\u2019t delete old done jobs', { error: (e as Error).message }));
      await pruneRegistry().then((deleted) => log.info('pruned registry rows', deleted),
        (e) => log.warn('couldn\u2019t prune registry rows', { error: (e as Error).message }));
    }
    // The daily check against buf.build (registry/parity.ts), once a day from 03:30 UTC, never in a rehearsal. Only where
    // BUF_BUILD_TOKEN is set: a registry that isn't moving from buf.build has nothing to compare with.
    if (process.env.AGC_RUN !== 'rehearsal' && process.env.BUF_BUILD_TOKEN && new Date().getUTCHours() * 60 + new Date().getUTCMinutes() >= 3 * 60 + 30) {
      await dailyParity().catch((e: Error) => log.warn('parity check failed', { error: e.message }));
    }
    const job = await claim().catch((e) => { log.warn('couldn’t claim a job', { error: (e as Error).message }); return null; });
    if (job) {
      await work(job);
      wait = POLL_S; // busy again: back to the short interval
      continue;
    }
    await new Promise<void>((r) => { const t = setTimeout(r, wait * 1000); wake = () => { clearTimeout(t); r(); }; });
    wait = Math.min(wait * 2, IDLE_MAX_S);
  }
  log.info('worker stopped');
  process.exit(0);
}

process.on('SIGTERM', () => { stopping = true; wake(); });
process.on('SIGINT', () => { stopping = true; wake(); });
void main();
