import { pathToFileURL } from 'node:url';
import pg from 'pg';
import { config } from './config.js';
import type { Db } from './db.js';
import { materializeMessage } from './knowledge.js';

/**
 * Replay the message log through the knowledge materializer.
 *
 * The extractor is deterministic and the materializer is idempotent per
 * (message, kind, ordinal), so this can run any number of times: it folds in
 * messages that predate the knowledge layer (or arrived through a write path
 * without the live hook) without disturbing records that already exist.
 * Events are processed in id order so status supersession and thread
 * resolutions land the same way they would have live. Edits are folded
 * (the current text is what materializes) and deleted messages are skipped.
 * ASK: queries are never answered here — replay must not post messages.
 */

interface BackfillRow {
  id: number;
  workspace_id: string;
  channel_id: string;
  thread_root_event_id: number | null;
  actor_id: string | null;
  text: string | null;
  edited_text: string | null;
  is_deleted: boolean | null;
}

export interface BackfillResult {
  scanned: number;
  materialized: number;
  changes: number;
}

export async function backfillKnowledgeFromLog(
  pool: Db,
  opts: { batchSize?: number; log?: (line: string) => void } = {},
): Promise<BackfillResult> {
  const batchSize = Math.min(Math.max(opts.batchSize ?? 500, 1), 5000);
  const log = opts.log ?? (() => {});
  let afterId = 0;
  const result: BackfillResult = { scanned: 0, materialized: 0, changes: 0 };

  for (;;) {
    const batch = await pool.query<BackfillRow>(
      `SELECT e.id, e.workspace_id, e.channel_id, e.thread_root_event_id, e.actor_id,
              e.payload->>'text' AS text, ms.edited_text, ms.is_deleted
       FROM events e
       LEFT JOIN message_state ms ON ms.event_id = e.id
       WHERE e.type = 'message.posted' AND e.channel_id IS NOT NULL AND e.id > $1
       ORDER BY e.id ASC
       LIMIT $2`,
      [afterId, batchSize],
    );
    if (batch.rows.length === 0) break;
    for (const row of batch.rows) {
      afterId = Number(row.id);
      result.scanned++;
      if (row.is_deleted) continue;
      const text = row.edited_text ?? row.text ?? '';
      if (text === '') continue;
      const changes = await materializeMessage(pool, {
        eventId: Number(row.id),
        workspaceId: row.workspace_id,
        channelId: row.channel_id,
        threadRootEventId: row.thread_root_event_id == null ? null : Number(row.thread_root_event_id),
        text,
        actorId: row.actor_id,
      });
      if (changes.length > 0) {
        result.materialized++;
        result.changes += changes.length;
      }
    }
    log(
      `knowledge backfill: scanned ${result.scanned}, materialized ${result.materialized} (${result.changes} changes)`,
    );
  }
  return result;
}

// CLI entry: `pnpm knowledge:backfill` (same guard pattern as migrate.ts).
const invokedDirectly =
  !!process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href &&
  /(^|[\\/])knowledge-backfill\.[cm]?[jt]s$/.test(process.argv[1]);
if (invokedDirectly) {
  const pool = new pg.Pool({ connectionString: config.databaseUrl });
  backfillKnowledgeFromLog(pool, { log: (line) => console.log(line) })
    .then((result) => {
      console.log(
        `knowledge backfill done: scanned ${result.scanned}, materialized ${result.materialized}, ${result.changes} changes`,
      );
      return pool.end();
    })
    .catch((err) => {
      console.error(err.message);
      process.exit(1);
    });
}
