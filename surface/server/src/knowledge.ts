import {
  extractKnowledge,
  type KnowledgeCandidate,
  type KnowledgeChange,
  type KnowledgeChangeKind,
  type KnowledgeKind,
  type KnowledgeOrigin,
  type KnowledgeProvenanceEntry,
  type KnowledgeRecord,
  type KnowledgeState,
  type KnowledgeUserRef,
} from '@atrium/surface-client/knowledge';
import type { Db, DbClient } from './db.js';
import { withTx } from './db.js';
import { DomainError } from './events.js';

/**
 * Knowledge layer persistence: the message log is the write path, these
 * functions maintain the materialized record set, its provenance links back
 * to the log, and the append-only change feed used for catch-up.
 */

export interface KnowledgeRecordRow {
  id: string;
  rev: number;
  workspace_id: string;
  channel_id: string;
  kind: KnowledgeKind;
  state: KnowledgeState;
  title: string;
  body: string;
  data: Record<string, unknown>;
  owner_id: string | null;
  created_by: string | null;
  origin: KnowledgeOrigin;
  source_event_id: number | null;
  source_ordinal: number | null;
  subject_key: string | null;
  resolved_by: string | null;
  resolved_at: Date | null;
  resolution_note: string | null;
  resolution_event_id: number | null;
  superseded_by: string | null;
  created_at: Date;
  updated_at: Date;
  owner_handle?: string | null;
  owner_display_name?: string | null;
}

const REV_BUMP = `rev = nextval('knowledge_records_rev_seq'), updated_at = now()`;

/** Channel-visibility predicate for the requesting user; `ch` aliases channels. */
function visibleChannelSql(chAlias: string, userParam: string): string {
  return `((${chAlias}.kind = 'public' AND EXISTS (
            SELECT 1 FROM workspace_members wm
            WHERE wm.workspace_id = ${chAlias}.workspace_id AND wm.user_id = ${userParam}))
          OR EXISTS (
            SELECT 1 FROM channel_members cm
            WHERE cm.channel_id = ${chAlias}.id AND cm.user_id = ${userParam}))`;
}

export function rowToKnowledgeRecord(row: KnowledgeRecordRow): KnowledgeRecord {
  const owner: KnowledgeUserRef | null =
    row.owner_id && row.owner_handle
      ? { id: row.owner_id, handle: row.owner_handle, displayName: row.owner_display_name ?? row.owner_handle }
      : null;
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    channelId: row.channel_id,
    kind: row.kind,
    state: row.state,
    title: row.title,
    body: row.body,
    data: row.data ?? {},
    ownerId: row.owner_id,
    owner,
    createdBy: row.created_by,
    origin: row.origin,
    sourceEventId: row.source_event_id == null ? null : Number(row.source_event_id),
    subjectKey: row.subject_key,
    resolvedBy: row.resolved_by,
    resolvedAt: row.resolved_at ? new Date(row.resolved_at).toISOString() : null,
    resolutionNote: row.resolution_note,
    resolutionEventId: row.resolution_event_id == null ? null : Number(row.resolution_event_id),
    supersededBy: row.superseded_by,
    createdAt: new Date(row.created_at).toISOString(),
    updatedAt: new Date(row.updated_at).toISOString(),
  };
}

async function insertChange(
  client: DbClient,
  args: {
    record: KnowledgeRecordRow;
    change: KnowledgeChangeKind;
    actorId: string | null;
    causeEventId: number | null;
  },
): Promise<KnowledgeChange> {
  const record = rowToKnowledgeRecord(args.record);
  const res = await client.query<{ id: number; created_at: Date }>(
    `INSERT INTO knowledge_changes (record_id, workspace_id, channel_id, change, actor_id, cause_event_id, snapshot)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     RETURNING id, created_at`,
    [
      record.id,
      record.workspaceId,
      record.channelId,
      args.change,
      args.actorId,
      args.causeEventId,
      JSON.stringify(record),
    ],
  );
  const row = res.rows[0]!;
  return {
    id: Number(row.id),
    recordId: record.id,
    change: args.change,
    actorId: args.actorId,
    causeEventId: args.causeEventId,
    createdAt: new Date(row.created_at).toISOString(),
    record,
  };
}

async function attachProvenance(
  client: DbClient,
  args: { recordId: string; eventId: number; role: 'source' | 'evidence' | 'resolution'; quote?: string | null },
): Promise<void> {
  await client.query(
    `INSERT INTO knowledge_provenance (record_id, event_id, role, quote)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (record_id, event_id, role) DO NOTHING`,
    [args.recordId, args.eventId, args.role, args.quote ?? null],
  );
}

async function resolveOwnerIds(
  client: DbClient,
  workspaceId: string,
  candidates: KnowledgeCandidate[],
): Promise<Map<KnowledgeCandidate, string>> {
  const handles = new Set<string>();
  const userIds = new Set<string>();
  for (const candidate of candidates) {
    if (candidate.ownerHandle) handles.add(candidate.ownerHandle);
    if (candidate.ownerUserId) userIds.add(candidate.ownerUserId);
  }
  const out = new Map<KnowledgeCandidate, string>();
  if (handles.size === 0 && userIds.size === 0) return out;

  const users = await client.query<{ id: string; handle: string }>(
    `SELECT u.id, u.handle FROM users u
     JOIN workspace_members wm ON wm.user_id = u.id AND wm.workspace_id = $1
     WHERE u.id = ANY($2::uuid[]) OR u.handle = ANY($3::text[])`,
    [workspaceId, [...userIds], [...handles]],
  );
  const byHandle = new Map(users.rows.map((u) => [u.handle, u.id]));
  const byId = new Set(users.rows.map((u) => u.id));
  for (const candidate of candidates) {
    if (candidate.ownerUserId && byId.has(candidate.ownerUserId)) {
      out.set(candidate, candidate.ownerUserId);
    } else if (candidate.ownerHandle && byHandle.has(candidate.ownerHandle)) {
      out.set(candidate, byHandle.get(candidate.ownerHandle)!);
    }
  }
  return out;
}

async function refetchWithOwner(client: DbClient, recordId: string): Promise<KnowledgeRecordRow> {
  const res = await client.query<KnowledgeRecordRow>(
    `SELECT r.*, u.handle AS owner_handle, u.display_name AS owner_display_name
     FROM knowledge_records r
     LEFT JOIN users u ON u.id = r.owner_id
     WHERE r.id = $1`,
    [recordId],
  );
  const row = res.rows[0];
  if (!row) throw new Error(`knowledge record vanished mid-transaction: ${recordId}`);
  return row;
}

export interface MaterializeMessageArgs {
  eventId: number;
  workspaceId: string;
  channelId: string;
  threadRootEventId?: number | null;
  text: string;
  actorId: string | null;
  /** Event that caused this run when it differs from the source (an edit). */
  causeEventId?: number;
}

/**
 * Run the deterministic extractors over one message and fold the results into
 * the record set. Idempotent per (message, kind, ordinal): re-running on an
 * edit updates in place, and markers that disappeared retract their records.
 */
export async function materializeMessage(pool: Db, args: MaterializeMessageArgs): Promise<KnowledgeChange[]> {
  const extraction = extractKnowledge(args.text);
  const causeEventId = args.causeEventId ?? args.eventId;

  return withTx(pool, async (client) => {
    const changes: KnowledgeChange[] = [];
    const owners = await resolveOwnerIds(client, args.workspaceId, extraction.candidates);
    const seen: Array<{ kind: KnowledgeKind; ordinal: number }> = [];

    for (const candidate of extraction.candidates) {
      seen.push({ kind: candidate.kind, ordinal: candidate.ordinal });
      const upserted = await client.query<KnowledgeRecordRow & { inserted: boolean }>(
        `INSERT INTO knowledge_records AS kr
           (workspace_id, channel_id, kind, title, body, owner_id, created_by, origin,
            source_event_id, source_ordinal, subject_key)
         VALUES ($1, $2, $3, $4, $5, $6, $7, 'extractor', $8, $9, $10)
         ON CONFLICT (source_event_id, kind, source_ordinal) WHERE origin = 'extractor'
         DO UPDATE SET title = EXCLUDED.title, body = EXCLUDED.body, owner_id = EXCLUDED.owner_id,
           subject_key = EXCLUDED.subject_key, ${REV_BUMP}
           WHERE (kr.title, kr.body, kr.owner_id, kr.subject_key) IS DISTINCT FROM
                 (EXCLUDED.title, EXCLUDED.body, EXCLUDED.owner_id, EXCLUDED.subject_key)
         RETURNING *, (xmax = 0) AS inserted`,
        [
          args.workspaceId,
          args.channelId,
          candidate.kind,
          candidate.title,
          candidate.body,
          owners.get(candidate) ?? null,
          args.actorId,
          args.eventId,
          candidate.ordinal,
          candidate.subjectKey ?? null,
        ],
      );
      const row = upserted.rows[0];
      if (!row) continue; // conflicting row exists and nothing changed
      await attachProvenance(client, {
        recordId: row.id,
        eventId: args.eventId,
        role: 'source',
        quote: candidate.quote,
      });
      const withOwner = await refetchWithOwner(client, row.id);
      changes.push(
        await insertChange(client, {
          record: withOwner,
          change: row.inserted ? 'created' : 'updated',
          actorId: args.actorId,
          causeEventId,
        }),
      );

      if (candidate.kind === 'status' && row.inserted) {
        changes.push(...(await supersedeStatuses(client, withOwner, args.actorId, causeEventId)));
      }
    }

    // Markers removed by an edit retract their still-open records.
    const stale = await client.query<KnowledgeRecordRow>(
      `SELECT r.*, u.handle AS owner_handle, u.display_name AS owner_display_name
       FROM knowledge_records r
       LEFT JOIN users u ON u.id = r.owner_id
       WHERE r.source_event_id = $1 AND r.origin = 'extractor' AND r.state = 'open'`,
      [args.eventId],
    );
    for (const row of stale.rows) {
      const kept = seen.some((s) => s.kind === row.kind && s.ordinal === Number(row.source_ordinal));
      if (kept) continue;
      const retracted = await client.query<KnowledgeRecordRow>(
        `UPDATE knowledge_records SET state = 'retracted', ${REV_BUMP} WHERE id = $1 AND state = 'open' RETURNING *`,
        [row.id],
      );
      if (!retracted.rows[0]) continue;
      changes.push(
        await insertChange(client, {
          record: { ...row, ...retracted.rows[0] },
          change: 'retracted',
          actorId: args.actorId,
          causeEventId,
        }),
      );
    }

    // Resolution directives: explicit /e/… links first, then the thread rule
    // (a DONE/RESOLVED/ANSWERED reply resolves records born from the root).
    for (const resolution of extraction.resolutions) {
      const targetEventIds =
        resolution.eventIds.length > 0
          ? resolution.eventIds
          : args.threadRootEventId != null
            ? [args.threadRootEventId]
            : [];
      if (targetEventIds.length === 0) continue;
      // The provenance row is the applied-marker: if this message already
      // resolved a record once, replaying it (backfill, edit re-run) must not
      // re-resolve after a manual reopen.
      const targets = await client.query<{ id: string }>(
        `SELECT r.id FROM knowledge_records r
         WHERE r.source_event_id = ANY($1::bigint[]) AND r.channel_id = $2 AND r.state = 'open'
           AND NOT EXISTS (
             SELECT 1 FROM knowledge_provenance p
             WHERE p.record_id = r.id AND p.event_id = $3 AND p.role = 'resolution'
           )`,
        [targetEventIds, args.channelId, args.eventId],
      );
      for (const target of targets.rows) {
        const resolved = await client.query<KnowledgeRecordRow>(
          `UPDATE knowledge_records
           SET state = 'resolved', resolved_by = $2, resolved_at = now(), resolution_note = $3,
               resolution_event_id = $4, ${REV_BUMP}
           WHERE id = $1 AND state = 'open'
           RETURNING *`,
          [target.id, args.actorId, resolution.note || null, args.eventId],
        );
        if (!resolved.rows[0]) continue;
        await attachProvenance(client, {
          recordId: target.id,
          eventId: args.eventId,
          role: 'resolution',
          quote: resolution.note || null,
        });
        changes.push(
          await insertChange(client, {
            record: await refetchWithOwner(client, target.id),
            change: 'resolved',
            actorId: args.actorId,
            causeEventId,
          }),
        );
      }
    }

    return changes;
  });
}

/** A newer status on the same subject supersedes the older open one — in both directions. */
async function supersedeStatuses(
  client: DbClient,
  record: KnowledgeRecordRow,
  actorId: string | null,
  causeEventId: number | null,
): Promise<KnowledgeChange[]> {
  const changes: KnowledgeChange[] = [];
  // A record with no source event (direct write) counts as newest at its
  // creation moment: nothing outranks it, and it supersedes all open peers.
  const effectiveSeq = record.source_event_id == null ? Number.MAX_SAFE_INTEGER : Number(record.source_event_id);
  const newer = await client.query<{ id: string }>(
    `SELECT id FROM knowledge_records
     WHERE channel_id = $1 AND kind = 'status' AND state = 'open' AND id <> $2
       AND subject_key IS NOT DISTINCT FROM $3
       AND source_event_id IS NOT NULL AND source_event_id > $4
     ORDER BY source_event_id DESC
     LIMIT 1`,
    [record.channel_id, record.id, record.subject_key, effectiveSeq],
  );
  if (newer.rows[0]) {
    // A later status already exists (out-of-order materialization, e.g. an
    // old message was edited): the new record is the superseded one.
    const updated = await client.query<KnowledgeRecordRow>(
      `UPDATE knowledge_records SET state = 'superseded', superseded_by = $2, ${REV_BUMP}
       WHERE id = $1 AND state = 'open' RETURNING *`,
      [record.id, newer.rows[0].id],
    );
    if (updated.rows[0]) {
      changes.push(
        await insertChange(client, {
          record: await refetchWithOwner(client, record.id),
          change: 'superseded',
          actorId,
          causeEventId,
        }),
      );
    }
    return changes;
  }

  const older = await client.query<{ id: string }>(
    `UPDATE knowledge_records SET state = 'superseded', superseded_by = $2, ${REV_BUMP}
     WHERE channel_id = $1 AND kind = 'status' AND state = 'open' AND id <> $2
       AND subject_key IS NOT DISTINCT FROM $3
       AND (source_event_id IS NULL OR source_event_id < $4)
     RETURNING id`,
    [record.channel_id, record.id, record.subject_key, effectiveSeq],
  );
  for (const row of older.rows) {
    changes.push(
      await insertChange(client, {
        record: await refetchWithOwner(client, row.id),
        change: 'superseded',
        actorId,
        causeEventId,
      }),
    );
  }
  return changes;
}

/** Re-run extraction over an edited message with the new text. */
export async function reconcileEditedMessage(
  pool: Db,
  args: { sourceEventId: number; causeEventId: number; text: string; actorId: string | null },
): Promise<KnowledgeChange[]> {
  const source = await pool.query<{
    workspace_id: string;
    channel_id: string | null;
    thread_root_event_id: number | null;
  }>(`SELECT workspace_id, channel_id, thread_root_event_id FROM events WHERE id = $1`, [args.sourceEventId]);
  const row = source.rows[0];
  if (!row || !row.channel_id) return [];
  return materializeMessage(pool, {
    eventId: args.sourceEventId,
    workspaceId: row.workspace_id,
    channelId: row.channel_id,
    threadRootEventId: row.thread_root_event_id == null ? null : Number(row.thread_root_event_id),
    text: args.text,
    actorId: args.actorId,
    causeEventId: args.causeEventId,
  });
}

/** A deleted message retracts every still-open record it materialized. */
export async function retractForDeletedMessage(
  pool: Db,
  args: { sourceEventId: number; causeEventId: number; actorId: string | null },
): Promise<KnowledgeChange[]> {
  return withTx(pool, async (client) => {
    const rows = await client.query<{ id: string }>(
      `UPDATE knowledge_records SET state = 'retracted', ${REV_BUMP}
       WHERE source_event_id = $1 AND origin = 'extractor' AND state = 'open'
       RETURNING id`,
      [args.sourceEventId],
    );
    const changes: KnowledgeChange[] = [];
    for (const row of rows.rows) {
      changes.push(
        await insertChange(client, {
          record: await refetchWithOwner(client, row.id),
          change: 'retracted',
          actorId: args.actorId,
          causeEventId: args.causeEventId,
        }),
      );
    }
    return changes;
  });
}

// ---------------------------------------------------------------------------
// Direct write path (users and agents acting as the ETL layer)
// ---------------------------------------------------------------------------

const KINDS: ReadonlySet<string> = new Set(['decision', 'commitment', 'question', 'status', 'fact']);

export async function createKnowledgeRecord(
  pool: Db,
  args: {
    workspaceId: string;
    channelId: string;
    kind: string;
    title: string;
    body?: string;
    data?: Record<string, unknown>;
    ownerId?: string | null;
    subjectKey?: string | null;
    createdBy: string | null;
    origin: 'user' | 'agent';
    sourceEventId?: number | null;
  },
): Promise<KnowledgeChange> {
  if (!KINDS.has(args.kind)) throw new DomainError(400, 'bad_kind', 'unknown knowledge record kind');
  const title = args.title.trim();
  if (title.length === 0 || title.length > 300) {
    throw new DomainError(400, 'bad_title', 'title must be 1-300 chars');
  }
  return withTx(pool, async (client) => {
    const inserted = await client.query<KnowledgeRecordRow>(
      `INSERT INTO knowledge_records
         (workspace_id, channel_id, kind, title, body, data, owner_id, created_by, origin, source_event_id, subject_key)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
       RETURNING *`,
      [
        args.workspaceId,
        args.channelId,
        args.kind,
        title,
        args.body ?? '',
        JSON.stringify(args.data ?? {}),
        args.ownerId ?? null,
        args.createdBy,
        args.origin,
        args.sourceEventId ?? null,
        args.subjectKey ?? null,
      ],
    );
    const row = inserted.rows[0]!;
    if (args.sourceEventId != null) {
      await attachProvenance(client, { recordId: row.id, eventId: args.sourceEventId, role: 'source' });
    }
    const record = await refetchWithOwner(client, row.id);
    const change = await insertChange(client, {
      record,
      change: 'created',
      actorId: args.createdBy,
      causeEventId: args.sourceEventId ?? null,
    });
    if (record.kind === 'status') {
      // Direct-write statuses participate in supersession like extracted ones.
      await supersedeStatuses(client, record, args.createdBy, args.sourceEventId ?? null);
    }
    return change;
  });
}

export async function updateKnowledgeRecord(
  pool: Db,
  args: {
    recordId: string;
    actorId: string;
    title?: string;
    body?: string;
    data?: Record<string, unknown>;
    ownerId?: string | null;
  },
): Promise<KnowledgeChange | null> {
  if (args.title !== undefined && (args.title.trim().length === 0 || args.title.length > 300)) {
    throw new DomainError(400, 'bad_title', 'title must be 1-300 chars');
  }
  return withTx(pool, async (client) => {
    const updated = await client.query<KnowledgeRecordRow>(
      `UPDATE knowledge_records
       SET title = COALESCE($2, title),
           body = COALESCE($3, body),
           data = COALESCE($4, data),
           owner_id = CASE WHEN $5 THEN $6::uuid ELSE owner_id END,
           ${REV_BUMP}
       WHERE id = $1
       RETURNING *`,
      [
        args.recordId,
        args.title?.trim() ?? null,
        args.body ?? null,
        args.data === undefined ? null : JSON.stringify(args.data),
        args.ownerId !== undefined,
        args.ownerId ?? null,
      ],
    );
    if (!updated.rows[0]) return null;
    return insertChange(client, {
      record: await refetchWithOwner(client, args.recordId),
      change: 'updated',
      actorId: args.actorId,
      causeEventId: null,
    });
  });
}

export type KnowledgeTransition = 'resolve' | 'reopen' | 'retract' | 'supersede';

const TRANSITIONS: Record<KnowledgeTransition, { from: KnowledgeState[]; to: KnowledgeState }> = {
  resolve: { from: ['open'], to: 'resolved' },
  reopen: { from: ['resolved', 'superseded', 'retracted'], to: 'open' },
  retract: { from: ['open'], to: 'retracted' },
  supersede: { from: ['open'], to: 'superseded' },
};

const CHANGE_BY_TRANSITION: Record<KnowledgeTransition, KnowledgeChangeKind> = {
  resolve: 'resolved',
  reopen: 'reopened',
  retract: 'retracted',
  supersede: 'superseded',
};

export async function transitionKnowledgeRecord(
  pool: Db,
  args: {
    recordId: string;
    actorId: string;
    action: KnowledgeTransition;
    note?: string | null;
    supersededBy?: string | null;
  },
): Promise<KnowledgeChange> {
  const spec = TRANSITIONS[args.action];
  if (!spec) throw new DomainError(400, 'bad_transition', 'unknown transition');
  if (args.action === 'supersede' && !args.supersededBy) {
    throw new DomainError(400, 'bad_transition', 'supersede requires supersededBy');
  }
  return withTx(pool, async (client) => {
    const current = await client.query<{ state: KnowledgeState }>(
      `SELECT state FROM knowledge_records WHERE id = $1 FOR UPDATE`,
      [args.recordId],
    );
    if (!current.rows[0]) throw new DomainError(404, 'record_not_found', 'knowledge record not found');
    if (!spec.from.includes(current.rows[0].state)) {
      throw new DomainError(409, 'bad_state', `cannot ${args.action} a ${current.rows[0].state} record`);
    }
    await client.query(
      `UPDATE knowledge_records
       SET state = $2,
           resolved_by = CASE WHEN $3 = 'resolved' THEN $4::uuid ELSE NULL END,
           resolved_at = CASE WHEN $3 = 'resolved' THEN now() ELSE NULL END,
           resolution_note = CASE WHEN $3 = 'resolved' THEN $5 ELSE NULL END,
           resolution_event_id = NULL,
           superseded_by = CASE WHEN $3 = 'superseded' THEN $6::uuid ELSE NULL END,
           ${REV_BUMP}
       WHERE id = $1`,
      [args.recordId, spec.to, spec.to, args.actorId, args.note ?? null, args.supersededBy ?? null],
    );
    return insertChange(client, {
      record: await refetchWithOwner(client, args.recordId),
      change: CHANGE_BY_TRANSITION[args.action],
      actorId: args.actorId,
      causeEventId: null,
    });
  });
}

// ---------------------------------------------------------------------------
// Read model: the query surface that replaces scroll-back
// ---------------------------------------------------------------------------

export interface ListKnowledgeArgs {
  userId: string;
  workspaceId: string;
  channelId?: string;
  kinds?: KnowledgeKind[];
  states?: KnowledgeState[];
  ownerId?: string;
  /** websearch-style full-text query over title + body. */
  q?: string;
  limit?: number;
  /** Keyset cursor: return records with rev strictly below this. */
  beforeRev?: number;
}

export async function listKnowledgeRecords(
  pool: Db,
  args: ListKnowledgeArgs,
): Promise<{ records: KnowledgeRecord[]; nextCursor: number | null }> {
  const limit = Math.min(Math.max(args.limit ?? 50, 1), 200);
  const params: unknown[] = [args.userId, args.workspaceId];
  const where: string[] = ['r.workspace_id = $2', visibleChannelSql('c', '$1')];
  if (args.channelId) {
    params.push(args.channelId);
    where.push(`r.channel_id = $${params.length}`);
  }
  if (args.kinds && args.kinds.length > 0) {
    params.push(args.kinds);
    where.push(`r.kind = ANY($${params.length}::text[])`);
  }
  if (args.states && args.states.length > 0) {
    params.push(args.states);
    where.push(`r.state = ANY($${params.length}::text[])`);
  }
  if (args.ownerId) {
    params.push(args.ownerId);
    where.push(`r.owner_id = $${params.length}`);
  }
  if (args.q) {
    params.push(args.q);
    where.push(`r.tsv @@ websearch_to_tsquery('english', $${params.length})`);
  }
  if (args.beforeRev != null) {
    params.push(args.beforeRev);
    where.push(`r.rev < $${params.length}`);
  }
  params.push(limit + 1);
  const res = await pool.query<KnowledgeRecordRow>(
    `SELECT r.*, u.handle AS owner_handle, u.display_name AS owner_display_name
     FROM knowledge_records r
     JOIN channels c ON c.id = r.channel_id
     LEFT JOIN users u ON u.id = r.owner_id
     WHERE ${where.join(' AND ')}
     ORDER BY r.rev DESC
     LIMIT $${params.length}`,
    params,
  );
  const page = res.rows.slice(0, limit);
  const nextCursor = res.rows.length > limit ? Number(page[page.length - 1]!.rev) : null;
  return { records: page.map(rowToKnowledgeRecord), nextCursor };
}

export interface KnowledgeRecordDetail {
  record: KnowledgeRecord;
  provenance: KnowledgeProvenanceEntry[];
  changes: KnowledgeChange[];
}

export async function getKnowledgeRecord(
  pool: Db,
  args: { userId: string; recordId: string },
): Promise<KnowledgeRecordDetail | null> {
  const res = await pool.query<KnowledgeRecordRow>(
    `SELECT r.*, u.handle AS owner_handle, u.display_name AS owner_display_name
     FROM knowledge_records r
     JOIN channels c ON c.id = r.channel_id
     LEFT JOIN users u ON u.id = r.owner_id
     WHERE r.id = $2 AND ${visibleChannelSql('c', '$1')}`,
    [args.userId, args.recordId],
  );
  const row = res.rows[0];
  if (!row) return null;

  const provenance = await pool.query<{
    event_id: number;
    role: 'source' | 'evidence' | 'resolution';
    quote: string | null;
    created_at: Date;
    author_id: string | null;
    author_handle: string | null;
    author_display_name: string | null;
  }>(
    `SELECT p.event_id, p.role, p.quote, p.created_at,
            e.actor_id AS author_id, au.handle AS author_handle, au.display_name AS author_display_name
     FROM knowledge_provenance p
     JOIN events e ON e.id = p.event_id
     LEFT JOIN users au ON au.id = e.actor_id
     WHERE p.record_id = $1
     ORDER BY p.created_at ASC, p.event_id ASC`,
    [args.recordId],
  );
  const changes = await pool.query<{
    id: number;
    change: KnowledgeChangeKind;
    actor_id: string | null;
    cause_event_id: number | null;
    snapshot: KnowledgeRecord;
    created_at: Date;
  }>(
    `SELECT id, change, actor_id, cause_event_id, snapshot, created_at
     FROM knowledge_changes WHERE record_id = $1 ORDER BY id ASC`,
    [args.recordId],
  );
  return {
    record: rowToKnowledgeRecord(row),
    provenance: provenance.rows.map((p) => ({
      eventId: Number(p.event_id),
      role: p.role,
      quote: p.quote,
      createdAt: new Date(p.created_at).toISOString(),
      author:
        p.author_id && p.author_handle
          ? { id: p.author_id, handle: p.author_handle, displayName: p.author_display_name ?? p.author_handle }
          : null,
    })),
    changes: changes.rows.map((c) => ({
      id: Number(c.id),
      recordId: args.recordId,
      change: c.change,
      actorId: c.actor_id,
      causeEventId: c.cause_event_id == null ? null : Number(c.cause_event_id),
      createdAt: new Date(c.created_at).toISOString(),
      record: c.snapshot,
    })),
  };
}

/**
 * The catch-up read: everything that changed in the workspace's knowledge
 * base since a cursor, so "catching up" means diffing state, not scroll-back.
 */
export async function knowledgeCatchup(
  pool: Db,
  args: { userId: string; workspaceId: string; sinceId: number; limit?: number },
): Promise<{ changes: KnowledgeChange[]; latestId: number }> {
  const limit = Math.min(Math.max(args.limit ?? 200, 1), 500);
  const res = await pool.query<{
    id: number;
    record_id: string;
    change: KnowledgeChangeKind;
    actor_id: string | null;
    cause_event_id: number | null;
    snapshot: KnowledgeRecord;
    created_at: Date;
  }>(
    `SELECT k.id, k.record_id, k.change, k.actor_id, k.cause_event_id, k.snapshot, k.created_at
     FROM knowledge_changes k
     JOIN channels c ON c.id = k.channel_id
     WHERE k.workspace_id = $2 AND k.id > $3 AND ${visibleChannelSql('c', '$1')}
     ORDER BY k.id ASC
     LIMIT $4`,
    [args.userId, args.workspaceId, args.sinceId, limit],
  );
  const latest = await pool.query<{ latest: number | null }>(
    `SELECT max(id) AS latest FROM knowledge_changes WHERE workspace_id = $1`,
    [args.workspaceId],
  );
  return {
    changes: res.rows.map((c) => ({
      id: Number(c.id),
      recordId: c.record_id,
      change: c.change,
      actorId: c.actor_id,
      causeEventId: c.cause_event_id == null ? null : Number(c.cause_event_id),
      createdAt: new Date(c.created_at).toISOString(),
      record: c.snapshot,
    })),
    latestId: Number(latest.rows[0]?.latest ?? 0),
  };
}
