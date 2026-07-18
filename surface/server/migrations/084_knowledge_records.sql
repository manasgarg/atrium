-- Knowledge layer: durable, queryable records materialized from the message
-- log. Messages stay the write-ahead log; these tables are the database.

-- Monotonic revision stamp: bumped on every record mutation, so "recently
-- active" ordering gets an exact keyset cursor instead of a timestamp one.
CREATE SEQUENCE knowledge_records_rev_seq;

CREATE TABLE knowledge_records (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  rev bigint NOT NULL DEFAULT nextval('knowledge_records_rev_seq'),
  workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  channel_id uuid NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('decision', 'commitment', 'question', 'status', 'fact')),
  state text NOT NULL DEFAULT 'open' CHECK (state IN ('open', 'resolved', 'superseded', 'retracted')),
  title text NOT NULL,
  body text NOT NULL DEFAULT '',
  data jsonb NOT NULL DEFAULT '{}',
  -- Who the record is on (commitment assignee / question owner), when known.
  owner_id uuid REFERENCES users(id) ON DELETE SET NULL,
  -- The human whose message produced the record (or who created it by hand).
  created_by uuid REFERENCES users(id) ON DELETE SET NULL,
  origin text NOT NULL DEFAULT 'extractor' CHECK (origin IN ('extractor', 'user', 'agent')),
  -- Extractor identity: the message the record was materialized from, plus the
  -- ordinal of the marker within that message (a message can carry several).
  source_event_id bigint REFERENCES events(id) ON DELETE SET NULL,
  source_ordinal int,
  -- Status records: normalized subject key; a newer status with the same
  -- subject in the same channel supersedes the older one.
  subject_key text,
  resolved_by uuid REFERENCES users(id) ON DELETE SET NULL,
  resolved_at timestamptz,
  resolution_note text,
  resolution_event_id bigint REFERENCES events(id) ON DELETE SET NULL,
  superseded_by uuid REFERENCES knowledge_records(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  tsv tsvector GENERATED ALWAYS AS (to_tsvector('english', title || ' ' || body)) STORED
);

-- Re-extraction on edit must be idempotent: one record per (message, kind,
-- marker ordinal) for extractor-origin records.
CREATE UNIQUE INDEX knowledge_records_source_idx
  ON knowledge_records (source_event_id, kind, source_ordinal)
  WHERE origin = 'extractor';

CREATE INDEX knowledge_records_workspace_idx
  ON knowledge_records (workspace_id, rev DESC);

CREATE INDEX knowledge_records_channel_idx
  ON knowledge_records (channel_id, rev DESC);

CREATE INDEX knowledge_records_owner_idx
  ON knowledge_records (owner_id, state)
  WHERE owner_id IS NOT NULL;

CREATE INDEX knowledge_records_subject_idx
  ON knowledge_records (channel_id, kind, subject_key)
  WHERE subject_key IS NOT NULL AND state = 'open';

CREATE INDEX knowledge_records_tsv_idx
  ON knowledge_records USING GIN (tsv);

-- Every message that contributed to a record, and how. This is the
-- log-as-provenance side of the inversion: records cite their messages.
CREATE TABLE knowledge_provenance (
  record_id uuid NOT NULL REFERENCES knowledge_records(id) ON DELETE CASCADE,
  event_id bigint NOT NULL REFERENCES events(id) ON DELETE CASCADE,
  role text NOT NULL DEFAULT 'source' CHECK (role IN ('source', 'evidence', 'resolution')),
  quote text,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (record_id, event_id, role)
);

CREATE INDEX knowledge_provenance_event_idx
  ON knowledge_provenance (event_id);

-- Append-only change feed over the record set. The bigserial id is the
-- catch-up cursor: "what changed since I last looked" is a range scan here.
CREATE TABLE knowledge_changes (
  id bigserial PRIMARY KEY,
  record_id uuid NOT NULL REFERENCES knowledge_records(id) ON DELETE CASCADE,
  workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  channel_id uuid NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
  change text NOT NULL CHECK (change IN ('created', 'updated', 'resolved', 'reopened', 'superseded', 'retracted')),
  actor_id uuid REFERENCES users(id) ON DELETE SET NULL,
  cause_event_id bigint REFERENCES events(id) ON DELETE SET NULL,
  snapshot jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX knowledge_changes_workspace_idx
  ON knowledge_changes (workspace_id, id);

CREATE INDEX knowledge_changes_record_idx
  ON knowledge_changes (record_id, id);
