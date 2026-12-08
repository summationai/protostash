-- Proto file bytes move to object storage, buf's device sign-in, and what each registry table keeps.

-- A commit's files are content-addressed in the app's bucket (blobs/sha256/<hex>). sha256 is filled from the bytes still
-- here; the worker copies those to the bucket and then clears `content` (registry/blobs.ts). New pushes never write it.
ALTER TABLE commit_files ADD COLUMN sha256 bytea;
UPDATE commit_files SET sha256 = sha256(content) WHERE sha256 IS NULL;
ALTER TABLE commit_files ALTER COLUMN sha256 SET NOT NULL;
ALTER TABLE commit_files ALTER COLUMN content DROP NOT NULL;
ALTER TABLE commit_files ADD CONSTRAINT commit_files_sha256_len CHECK (length(sha256) = 32);
CREATE INDEX commit_files_moving ON commit_files (commit_id) WHERE content IS NOT NULL;

-- buf registry login's OAuth device flow (RFC 8628): the CLI asks for a code, a signed-in person approves it on
-- /device, and the CLI's next poll receives a new registry token. Only hashes of the device code are kept, and the token
-- is minted at that poll, so its value is never stored.
CREATE TABLE device_grants (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id       uuid NOT NULL REFERENCES orgs (id),
  client_name  text NOT NULL DEFAULT '' CHECK (length(client_name) <= 200),
  device_hash  bytea NOT NULL UNIQUE,
  user_code    text NOT NULL UNIQUE CHECK (user_code ~ '^[B-DF-HJ-NP-TV-Z]{4}-[B-DF-HJ-NP-TV-Z]{4}$'),
  status       text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'denied', 'redeemed')),
  user_id      uuid REFERENCES users (id) ON DELETE CASCADE,
  scope        text CHECK (scope IN ('read', 'write', 'admin')),
  token_id     uuid REFERENCES tokens (id),
  created_at   timestamptz NOT NULL DEFAULT now(),
  expires_at   timestamptz NOT NULL,
  last_poll_at timestamptz
);
CREATE INDEX ON device_grants (org_id);
CREATE INDEX ON device_grants (user_id);
CREATE INDEX ON device_grants (token_id);
CREATE INDEX ON device_grants (expires_at);

-- Kept for good: the registry's history is what consumers pin, and a commit is never rewritten.
COMMENT ON TABLE orgs IS 'agc:kept: one row per organization using the registry';
COMMENT ON TABLE modules IS 'agc:kept: modules are the registry''s content; deleting one is a deliberate admin act';
COMMENT ON TABLE commits IS 'agc:kept: consumers pin commits (buf.lock, SDK versions), so every commit stays resolvable';
COMMENT ON TABLE commit_files IS 'agc:kept: the file list of each kept commit (bytes are in object storage)';
COMMENT ON TABLE commit_deps IS 'agc:kept: the dependency list of each kept commit, part of its digest';
COMMENT ON TABLE labels IS 'agc:kept: one row per module label, moved in place on each push';
-- Pruned by the worker each day (registry/retention.ts): tokens 90 days after they expire or are revoked, device
-- grants a day after they expire, audit events after 400 days.
