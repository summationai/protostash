-- SDK packages. One row per file the Python index or the npm registry serves: built by the worker from a commit
-- (source 'generated'), or copied byte for byte from buf.build (source 'copied'), whose lockfile checksums consumers
-- already pin. The bytes are in the app's bucket (storage_key).
CREATE TABLE sdk_packages (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id         uuid NOT NULL REFERENCES orgs (id),
  registry       text NOT NULL CHECK (registry IN ('python', 'npm')),
  name           text NOT NULL CHECK (length(name) BETWEEN 3 AND 214),
  version        text NOT NULL CHECK (length(version) BETWEEN 1 AND 128),
  filename       text NOT NULL CHECK (filename ~ '^[A-Za-z0-9._+-]+$'),
  plugin         text NOT NULL,
  module         text NOT NULL,
  commit_id      uuid REFERENCES commits (id),
  sha256         bytea NOT NULL CHECK (length(sha256) = 32),
  sha1           bytea NOT NULL CHECK (length(sha1) = 20),
  sha512         bytea NOT NULL CHECK (length(sha512) = 64),
  size           int NOT NULL CHECK (size >= 0),
  storage_key    text NOT NULL,
  requires_python text,
  manifest       jsonb,
  source         text NOT NULL CHECK (source IN ('generated', 'copied')),
  created_at     timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, registry, name, version)
);
CREATE INDEX ON sdk_packages (org_id, registry, name);
CREATE INDEX ON sdk_packages (commit_id);
COMMENT ON TABLE sdk_packages IS 'agc:kept: consumers pin these versions in lockfiles; a served version never disappears';
