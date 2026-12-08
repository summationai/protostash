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

export async function startRegistry() {
  await ownerFromConfig();
  const { id } = await theOrg();
  const saved = await tx(async (db) => {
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
  if (saved) finishUpload(saved);
}
