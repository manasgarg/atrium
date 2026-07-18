import {
  extractKnowledge,
  type KnowledgeKind,
  type KnowledgeQuery,
  type KnowledgeState,
} from '@atrium/surface-client/knowledge';
import type { Db } from './db.js';
import { postMessage, type WireEvent } from './events.js';
import type { KnowledgeRecordRow } from './knowledge.js';

/**
 * The read half of the in-stream grammar: `ASK:` lines are queries against the
 * knowledge base, answered as a thread reply by the Knowledge system user —
 * so reads leave a trace in the same log the writes travel on.
 */

/** Fixed identity for the answering user; the handle is best-effort. */
const KNOWLEDGE_USER_ID = 'c0c0a000-0000-4000-8000-000000000001';
const KNOWLEDGE_HANDLES = ['knowledge', 'knowledge-kb', 'knowledge-bot'];

const ANSWER_STATES: KnowledgeState[] = ['open', 'resolved'];
const MAX_ANSWER_RECORDS = 6;

export async function ensureKnowledgeUser(pool: Db): Promise<string> {
  const existing = await pool.query<{ id: string }>('SELECT id FROM users WHERE id = $1', [KNOWLEDGE_USER_ID]);
  if (existing.rows[0]) return existing.rows[0].id;
  for (const handle of KNOWLEDGE_HANDLES) {
    try {
      await pool.query(`INSERT INTO users (id, handle, display_name) VALUES ($1, $2, 'Knowledge')`, [
        KNOWLEDGE_USER_ID,
        handle,
      ]);
      return KNOWLEDGE_USER_ID;
    } catch (err) {
      if ((err as { code?: string }).code === '23505') {
        // Handle taken by a human — try the next one; id conflicts mean a
        // concurrent ensure won, which is success.
        const race = await pool.query<{ id: string }>('SELECT id FROM users WHERE id = $1', [KNOWLEDGE_USER_ID]);
        if (race.rows[0]) return race.rows[0].id;
        continue;
      }
      throw err;
    }
  }
  throw new Error('knowledge user handles exhausted');
}

interface AnswerRecordRow extends KnowledgeRecordRow {
  channel_name: string;
}

async function queryAnswerRecords(
  pool: Db,
  args: { workspaceId: string; channelId: string; kind?: KnowledgeKind; ownerId?: string; q?: string },
): Promise<AnswerRecordRow[]> {
  const params: unknown[] = [args.workspaceId, args.channelId, ANSWER_STATES];
  // Leak guard: an answer posted into this channel may only cite records from
  // public channels (visible to the whole workspace) or from this channel.
  const where: string[] = [
    'r.workspace_id = $1',
    `(c.kind = 'public' OR r.channel_id = $2)`,
    'r.state = ANY($3::text[])',
  ];
  if (args.kind) {
    params.push(args.kind);
    where.push(`r.kind = $${params.length}`);
  }
  if (args.ownerId) {
    params.push(args.ownerId);
    where.push(`r.owner_id = $${params.length}`);
  }
  if (args.q) {
    params.push(args.q);
    where.push(`r.tsv @@ websearch_to_tsquery('english', $${params.length})`);
  }
  params.push(MAX_ANSWER_RECORDS + 1);
  const res = await pool.query<AnswerRecordRow>(
    `SELECT r.*, u.handle AS owner_handle, u.display_name AS owner_display_name, c.name AS channel_name
     FROM knowledge_records r
     JOIN channels c ON c.id = r.channel_id
     LEFT JOIN users u ON u.id = r.owner_id
     WHERE ${where.join(' AND ')}
     ORDER BY r.rev DESC
     LIMIT $${params.length}`,
    params,
  );
  return res.rows;
}

function describeQuery(query: KnowledgeQuery): string {
  const parts: string[] = [];
  if (query.kind) parts.push(`${query.kind}s`);
  if (query.ownerHandle) parts.push(`owned by @${query.ownerHandle}`);
  if (query.text) parts.push(`matching “${query.text}”`);
  return parts.length > 0 ? parts.join(' ') : 'recent records';
}

function formatAnswer(query: KnowledgeQuery, rows: AnswerRecordRow[], ownerMissing: boolean): string {
  if (ownerMissing) {
    return `No records for ${describeQuery(query)} — I don't know @${query.ownerHandle}.`;
  }
  if (rows.length === 0) {
    return `No records for ${describeQuery(query)}.`;
  }
  const overflow = rows.length > MAX_ANSWER_RECORDS;
  const shown = rows.slice(0, MAX_ANSWER_RECORDS);
  const lines = shown.map((row) => {
    const owner = row.owner_handle ? ` · @${row.owner_handle}` : '';
    const state = row.state === 'open' ? '' : ` · ${row.state}`;
    const source = row.source_event_id != null ? ` · /e/evt_${row.source_event_id}` : '';
    return `- ${row.kind} · ${row.title}${owner}${state} · #${row.channel_name}${source}`;
  });
  const header = `Found ${overflow ? `${MAX_ANSWER_RECORDS}+` : String(shown.length)} for ${describeQuery(query)}:`;
  return [header, ...lines].join('\n');
}

export interface AnswerMessageArgs {
  eventId: number;
  workspaceId: string;
  channelId: string;
  threadRootEventId?: number | null;
  text: string;
  actorId: string | null;
}

/**
 * Answer the `ASK:` queries in one message, if any. The reply is a single
 * thread message under the asking message (or in its thread), authored by the
 * Knowledge user. Returns the posted reply event, or null when there was
 * nothing to answer.
 */
export async function answerMessageQueries(pool: Db, args: AnswerMessageArgs): Promise<WireEvent | null> {
  if (args.actorId === KNOWLEDGE_USER_ID) return null;
  const { queries } = extractKnowledge(args.text);
  if (queries.length === 0) return null;

  const sections: string[] = [];
  for (const query of queries) {
    let ownerId: string | undefined;
    let ownerMissing = false;
    if (query.ownerHandle) {
      const owner = await pool.query<{ id: string }>('SELECT id FROM users WHERE handle = $1', [query.ownerHandle]);
      if (owner.rows[0]) ownerId = owner.rows[0].id;
      else ownerMissing = true;
    }
    const rows = ownerMissing
      ? []
      : await queryAnswerRecords(pool, {
          workspaceId: args.workspaceId,
          channelId: args.channelId,
          kind: query.kind,
          ownerId,
          q: query.text || undefined,
        });
    sections.push(formatAnswer(query, rows, ownerMissing));
  }

  const knowledgeUserId = await ensureKnowledgeUser(pool);
  const reply = await postMessage(pool, {
    workspaceId: args.workspaceId,
    channelId: args.channelId,
    actorId: knowledgeUserId,
    text: sections.join('\n\n'),
    threadRootEventId: args.threadRootEventId ?? args.eventId,
  });
  const { channelUnarchivedEvent: _unused, ...event } = reply;
  return event;
}
