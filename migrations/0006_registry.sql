-- The registry: one organization owns modules; a push makes a commit per module whose content changed; labels point at
-- commits. Ids are uuids, sent on the wire without dashes as the Buf registry API expects. Every row carries org_id so
-- more organizations can come later without reshaping anything.
CREATE TABLE orgs (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name       text NOT NULL UNIQUE CHECK (name ~ '^[a-z][a-z0-9-]{1,47}$'),
  created_at timestamptz NOT NULL DEFAULT now()
);
-- The one organization, under a placeholder name: at start (registry/tokens.ts, ownerFromConfig) a registry with no
-- modules yet takes REGISTRY_OWNER, or else the app's own name.
INSERT INTO orgs (name) VALUES ('registry');

-- Registry tokens for the buf CLI and package managers. Only a SHA-256 of the token is kept; it's shown once.
CREATE TABLE tokens (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id       uuid NOT NULL REFERENCES orgs (id),
  user_id      uuid REFERENCES users (id) ON DELETE CASCADE,  -- null: a bot token an owner made, e.g. for CI
  name         text NOT NULL CHECK (length(name) BETWEEN 1 AND 100),
  hash         bytea NOT NULL UNIQUE,
  scope        text NOT NULL CHECK (scope IN ('read', 'write', 'admin')),
  created_by   uuid NOT NULL REFERENCES users (id),
  created_at   timestamptz NOT NULL DEFAULT now(),
  expires_at   timestamptz NOT NULL,
  last_used_at timestamptz,
  revoked_at   timestamptz
);
CREATE INDEX ON tokens (org_id);
CREATE INDEX ON tokens (user_id);
CREATE INDEX ON tokens (created_by);

CREATE TABLE modules (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id        uuid NOT NULL REFERENCES orgs (id),
  name          text NOT NULL CHECK (name ~ '^[a-z0-9][a-z0-9_-]{1,99}$'),
  description   text NOT NULL DEFAULT '',
  default_label text NOT NULL DEFAULT 'main',
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, name)
);

-- One commit per distinct content (b5 digest) of a module: pushing the same content again returns the same commit.
CREATE TABLE commits (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id             uuid NOT NULL REFERENCES orgs (id),
  module_id          uuid NOT NULL REFERENCES modules (id),
  b5                 bytea NOT NULL CHECK (length(b5) = 64),
  created_by         uuid REFERENCES users (id),
  source_control_url text NOT NULL DEFAULT '',
  created_at         timestamptz NOT NULL DEFAULT now(),
  UNIQUE (module_id, b5)
);
CREATE INDEX ON commits (org_id);
CREATE INDEX ON commits (created_by);

-- File bytes lived here at first; 0007 moves them to object storage, keyed by their SHA-256.
CREATE TABLE commit_files (
  commit_id uuid NOT NULL REFERENCES commits (id) ON DELETE CASCADE,
  path      text NOT NULL,
  content   bytea NOT NULL,
  PRIMARY KEY (commit_id, path)
);

-- Every module a commit depends on, transitive ones included, as Buf counts them in the digest.
CREATE TABLE commit_deps (
  commit_id     uuid NOT NULL REFERENCES commits (id) ON DELETE CASCADE,
  dep_commit_id uuid NOT NULL REFERENCES commits (id),
  PRIMARY KEY (commit_id, dep_commit_id)
);
CREATE INDEX ON commit_deps (dep_commit_id);

CREATE TABLE labels (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id     uuid NOT NULL REFERENCES orgs (id),
  module_id  uuid NOT NULL REFERENCES modules (id),
  name       text NOT NULL CHECK (length(name) BETWEEN 1 AND 250),
  commit_id  uuid NOT NULL REFERENCES commits (id),
  updated_by uuid REFERENCES users (id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (module_id, name)
);
CREATE INDEX ON labels (org_id);
CREATE INDEX ON labels (commit_id);
CREATE INDEX ON labels (updated_by);

CREATE TABLE audit_events (
  id        bigserial PRIMARY KEY,
  org_id    uuid NOT NULL REFERENCES orgs (id),
  actor     uuid REFERENCES users (id),
  token_id  uuid REFERENCES tokens (id),
  action    text NOT NULL,
  target    text NOT NULL,
  at        timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ON audit_events (org_id, at);
CREATE INDEX ON audit_events (actor);
CREATE INDEX ON audit_events (token_id);
