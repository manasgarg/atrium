import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type pg from 'pg';
import { withTx } from './db.js';
import { createChannel, deleteMessageTx, editMessageTx, postMessage, type WireEvent } from './events.js';
import { materializeMessage, transitionKnowledgeRecord } from './knowledge.js';
import { answerMessageQueries, ensureKnowledgeUser } from './knowledge-answer.js';
import { backfillKnowledgeFromLog } from './knowledge-backfill.js';
import { createTestPool, seedFixture, truncateAll, type Fixture } from '../test/helpers.js';

let pool: pg.Pool;
let fx: Fixture;

beforeAll(async () => {
  pool = await createTestPool();
});

afterAll(async () => {
  await pool.end();
});

beforeEach(async () => {
  await truncateAll(pool);
  fx = await seedFixture(pool);
});

async function post(text: string, opts: { channelId?: string; threadRootEventId?: number } = {}): Promise<WireEvent> {
  return postMessage(pool, {
    workspaceId: fx.workspaceId,
    channelId: opts.channelId ?? fx.channelId,
    actorId: fx.userId,
    text,
    threadRootEventId: opts.threadRootEventId ?? null,
  });
}

async function postAndMaterialize(text: string, opts: { channelId?: string } = {}): Promise<WireEvent> {
  const event = await post(text, opts);
  await materializeMessage(pool, {
    eventId: event.id,
    workspaceId: event.workspaceId,
    channelId: event.channelId!,
    threadRootEventId: event.threadRootEventId,
    text,
    actorId: event.actorId,
  });
  return event;
}

async function ask(text: string, opts: { channelId?: string } = {}): Promise<WireEvent | null> {
  const event = await post(text, opts);
  return answerMessageQueries(pool, {
    eventId: event.id,
    workspaceId: event.workspaceId,
    channelId: event.channelId!,
    threadRootEventId: event.threadRootEventId,
    text,
    actorId: event.actorId,
  });
}

describe('answerMessageQueries', () => {
  it('answers an ASK as a thread reply from the Knowledge user', async () => {
    await postAndMaterialize('DECISION: use Postgres for the knowledge layer');
    const asking = await post('ASK(decision): postgres');
    const answer = await answerMessageQueries(pool, {
      eventId: asking.id,
      workspaceId: asking.workspaceId,
      channelId: asking.channelId!,
      threadRootEventId: null,
      text: 'ASK(decision): postgres',
      actorId: asking.actorId,
    });

    expect(answer).not.toBeNull();
    expect(answer!.threadRootEventId).toBe(asking.id);
    expect(answer!.author).toMatchObject({ displayName: 'Knowledge' });
    const text = String(answer!.payload.text);
    expect(text).toContain('decision · use Postgres for the knowledge layer');
    expect(text).toContain('/e/evt_');
    expect(text).toContain('#general');
  });

  it('returns null when the message has no queries', async () => {
    expect(await ask('just chatting about the weather')).toBeNull();
  });

  it('reports an empty result honestly', async () => {
    const answer = await ask('ASK: something nobody ever recorded');
    expect(String(answer!.payload.text)).toMatch(/^No records for/);
  });

  it('filters by owner handle and reports unknown owners', async () => {
    await postAndMaterialize('TODO: @alice ship the panel');
    const owned = await ask('ASK(commitment): @alice');
    expect(String(owned!.payload.text)).toContain('commitment · @alice ship the panel');

    const unknown = await ask('ASK(commitment): @nobody-here');
    expect(String(unknown!.payload.text)).toContain("I don't know @nobody-here");
  });

  it('never cites private-channel records in another channel', async () => {
    const { channel: secret } = await createChannel(pool, {
      workspaceId: fx.workspaceId,
      name: 'secret',
      actorId: fx.userId,
      private: true,
    });
    await postAndMaterialize('FACT: the secret launch date is June 9', { channelId: secret.id });

    const publicAnswer = await ask('ASK: launch date');
    expect(String(publicAnswer!.payload.text)).toMatch(/^No records for/);

    // Asking inside the private channel itself does surface it.
    const privateAnswer = await ask('ASK: launch date', { channelId: secret.id });
    expect(String(privateAnswer!.payload.text)).toContain('secret launch date');
  });

  it('answers multiple queries in one combined reply', async () => {
    await postAndMaterialize('DECISION: alpha\nTODO: beta');
    const answer = await ask('ASK(decision):\nASK(commitment):');
    const text = String(answer!.payload.text);
    expect(text).toContain('decision · alpha');
    expect(text).toContain('commitment · beta');
  });

  it('never answers the Knowledge user itself', async () => {
    const knowledgeUserId = await ensureKnowledgeUser(pool);
    const event = await postMessage(pool, {
      workspaceId: fx.workspaceId,
      channelId: fx.channelId,
      actorId: knowledgeUserId,
      text: 'ASK: recursive?',
    });
    const answer = await answerMessageQueries(pool, {
      eventId: event.id,
      workspaceId: event.workspaceId,
      channelId: event.channelId!,
      threadRootEventId: null,
      text: 'ASK: recursive?',
      actorId: knowledgeUserId,
    });
    expect(answer).toBeNull();
  });
});

describe('backfillKnowledgeFromLog', () => {
  it('materializes pre-existing messages in log order', async () => {
    // Raw posts with NO live materialization — the pre-knowledge-layer world.
    await post('DECISION: adopt the inversion');
    await post('STATUS(deploy): at 20%');
    await post('STATUS(deploy): at 90%');
    const q = await post('Q: who reviews?');
    await post('ANSWERED: alice does', { threadRootEventId: q.id });

    const result = await backfillKnowledgeFromLog(pool, { batchSize: 2 });
    expect(result.materialized).toBe(5);

    const records = await pool.query<{ kind: string; state: string; title: string }>(
      `SELECT kind, state, title FROM knowledge_records ORDER BY created_at ASC, title ASC`,
    );
    expect(records.rows).toMatchObject([
      { kind: 'decision', state: 'open', title: 'adopt the inversion' },
      { kind: 'status', state: 'superseded', title: 'at 20%' },
      { kind: 'status', state: 'open', title: 'at 90%' },
      { kind: 'question', state: 'resolved', title: 'who reviews?' },
    ]);
  });

  it('is idempotent and respects manual reopens on replay', async () => {
    const q = await post('Q: is replay safe?');
    await post('ANSWERED: yes', { threadRootEventId: q.id });
    await backfillKnowledgeFromLog(pool);

    const first = await pool.query<{ id: string; state: string }>(`SELECT id, state FROM knowledge_records`);
    expect(first.rows).toMatchObject([{ state: 'resolved' }]);

    // A human reopens the question; replay must not silently re-resolve it.
    await transitionKnowledgeRecord(pool, { recordId: first.rows[0]!.id, actorId: fx.userId, action: 'reopen' });
    const again = await backfillKnowledgeFromLog(pool);
    expect(again.changes).toBe(0);

    const after = await pool.query<{ state: string }>(`SELECT state FROM knowledge_records`);
    expect(after.rows[0]!.state).toBe('open');
  });

  it('folds edits and skips deleted messages', async () => {
    const kept = await post('TODO: original wording');
    const gone = await post('TODO: doomed item');
    await withTx(pool, (client) =>
      editMessageTx(client, { targetEventId: kept.id, actorId: fx.userId, text: 'TODO: edited wording' }),
    );
    await withTx(pool, (client) => deleteMessageTx(client, { targetEventId: gone.id, actorId: fx.userId }));

    await backfillKnowledgeFromLog(pool);
    const records = await pool.query<{ title: string }>(`SELECT title FROM knowledge_records`);
    expect(records.rows).toMatchObject([{ title: 'edited wording' }]);
  });
});
