import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type pg from 'pg';
import { createChannel, postMessage, type WireEvent } from './events.js';
import {
  createKnowledgeRecord,
  getKnowledgeRecord,
  knowledgeCatchup,
  listKnowledgeRecords,
  materializeMessage,
  reconcileEditedMessage,
  retractForDeletedMessage,
  transitionKnowledgeRecord,
  updateKnowledgeRecord,
} from './knowledge.js';
import { createTestPool, seedFixture, seedMember, truncateAll, type Fixture } from '../test/helpers.js';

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
  const posted = await postMessage(pool, {
    workspaceId: fx.workspaceId,
    channelId: opts.channelId ?? fx.channelId,
    actorId: fx.userId,
    text,
    threadRootEventId: opts.threadRootEventId ?? null,
  });
  return posted;
}

async function materialize(event: WireEvent, text: string) {
  return materializeMessage(pool, {
    eventId: event.id,
    workspaceId: event.workspaceId,
    channelId: event.channelId!,
    threadRootEventId: event.threadRootEventId,
    text,
    actorId: event.actorId,
  });
}

describe('materializeMessage', () => {
  it('creates records with provenance and change-feed rows', async () => {
    const text = 'DECISION: knowledge layer is core\nTODO: @alice ship it';
    const event = await post(text);
    const changes = await materialize(event, text);

    expect(changes).toHaveLength(2);
    expect(changes.map((c) => c.change)).toEqual(['created', 'created']);

    const decision = changes.find((c) => c.record.kind === 'decision')!.record;
    expect(decision).toMatchObject({
      workspaceId: fx.workspaceId,
      channelId: fx.channelId,
      state: 'open',
      title: 'knowledge layer is core',
      origin: 'extractor',
      sourceEventId: event.id,
    });

    const commitment = changes.find((c) => c.record.kind === 'commitment')!.record;
    expect(commitment.ownerId).toBe(fx.userId);
    expect(commitment.owner).toMatchObject({ handle: 'alice' });

    const detail = await getKnowledgeRecord(pool, { userId: fx.userId, recordId: decision.id });
    expect(detail!.provenance).toMatchObject([{ eventId: event.id, role: 'source' }]);
    expect(detail!.changes.map((c) => c.change)).toEqual(['created']);
  });

  it('is idempotent for unchanged text', async () => {
    const text = 'FACT: staging is on 5433';
    const event = await post(text);
    const first = await materialize(event, text);
    expect(first).toHaveLength(1);
    const second = await materialize(event, text);
    expect(second).toHaveLength(0);
  });

  it('updates in place and retracts removed markers on edit', async () => {
    const text = 'TODO: ship it\nTODO: document it';
    const event = await post(text);
    await materialize(event, text);

    const editEvent = await post('placeholder for the message.edited event');
    const edited = 'TODO: ship it TODAY';
    const changes = await reconcileEditedMessage(pool, {
      sourceEventId: event.id,
      causeEventId: editEvent.id,
      text: edited,
      actorId: fx.userId,
    });

    const byChange = new Map(changes.map((c) => [c.change, c.record]));
    expect(byChange.get('updated')).toMatchObject({ title: 'ship it TODAY', state: 'open' });
    expect(byChange.get('retracted')).toMatchObject({ title: 'document it', state: 'retracted' });
  });

  it('resolves records from a DONE reply in the thread', async () => {
    const rootText = 'Q: who owns the deploy key?';
    const root = await post(rootText);
    await materialize(root, rootText);

    const replyText = 'ANSWERED: alice does';
    const reply = await post(replyText, { threadRootEventId: root.id });
    const changes = await materialize(reply, replyText);

    expect(changes).toHaveLength(1);
    expect(changes[0]!.record).toMatchObject({
      kind: 'question',
      state: 'resolved',
      resolutionNote: 'alice does',
      resolutionEventId: reply.id,
      resolvedBy: fx.userId,
    });
    const detail = await getKnowledgeRecord(pool, { userId: fx.userId, recordId: changes[0]!.record.id });
    expect(detail!.provenance.map((p) => p.role).sort()).toEqual(['resolution', 'source']);
  });

  it('resolves records via explicit /e/ links across the channel', async () => {
    const rootText = 'TODO: rotate the secrets';
    const root = await post(rootText);
    await materialize(root, rootText);

    const doneText = `DONE: /e/evt_${root.id} rotated`;
    const done = await post(doneText);
    const changes = await materialize(done, doneText);

    expect(changes).toHaveLength(1);
    expect(changes[0]!.record.state).toBe('resolved');
  });

  it('never resolves records from another channel via /e/ links', async () => {
    const rootText = 'TODO: rotate the secrets';
    const root = await post(rootText);
    await materialize(root, rootText);

    const doneText = `DONE: /e/evt_${root.id} rotated`;
    const done = await post(doneText, { channelId: fx.otherChannelId });
    const changes = await materialize(done, doneText);
    expect(changes).toHaveLength(0);
  });

  it('supersedes the previous open status on the same subject', async () => {
    const first = 'STATUS(deploy): at 20%';
    const ev1 = await post(first);
    await materialize(ev1, first);

    const second = 'STATUS(deploy): at 80%';
    const ev2 = await post(second);
    const changes = await materialize(ev2, second);

    expect(changes.map((c) => c.change).sort()).toEqual(['created', 'superseded']);
    const superseded = changes.find((c) => c.change === 'superseded')!.record;
    expect(superseded.title).toBe('at 20%');
    expect(superseded.supersededBy).toBe(changes.find((c) => c.change === 'created')!.record.id);

    // Different subject stays open.
    const other = 'STATUS(docs): drafted';
    const ev3 = await post(other);
    const third = await materialize(ev3, other);
    expect(third.map((c) => c.change)).toEqual(['created']);
  });

  it('retracts open records when the source message is deleted', async () => {
    const text = 'TODO: ephemeral thing';
    const event = await post(text);
    await materialize(event, text);

    const deleteEvent = await post('placeholder for the message.deleted event');
    const changes = await retractForDeletedMessage(pool, {
      sourceEventId: event.id,
      causeEventId: deleteEvent.id,
      actorId: fx.userId,
    });
    expect(changes).toHaveLength(1);
    expect(changes[0]!.record.state).toBe('retracted');
  });
});

describe('query surface', () => {
  it('filters by kind, state, owner and supports FTS', async () => {
    const text = [
      'DECISION: adopt the knowledge layer',
      'TODO: @alice write migration docs',
      'Q: what about mobile?',
      'FACT: extraction is deterministic',
    ].join('\n');
    const event = await post(text);
    await materialize(event, text);

    const all = await listKnowledgeRecords(pool, { userId: fx.userId, workspaceId: fx.workspaceId });
    expect(all.records).toHaveLength(4);

    const decisions = await listKnowledgeRecords(pool, {
      userId: fx.userId,
      workspaceId: fx.workspaceId,
      kinds: ['decision'],
    });
    expect(decisions.records.map((r) => r.kind)).toEqual(['decision']);

    const mine = await listKnowledgeRecords(pool, {
      userId: fx.userId,
      workspaceId: fx.workspaceId,
      ownerId: fx.userId,
    });
    expect(mine.records.map((r) => r.kind)).toEqual(['commitment']);

    const fts = await listKnowledgeRecords(pool, {
      userId: fx.userId,
      workspaceId: fx.workspaceId,
      q: 'migration docs',
    });
    expect(fts.records).toHaveLength(1);
    expect(fts.records[0]!.kind).toBe('commitment');
  });

  it('pages with the rev keyset cursor', async () => {
    for (let i = 0; i < 5; i++) {
      const text = `FACT: fact number ${i}`;
      const event = await post(text);
      await materialize(event, text);
    }
    const page1 = await listKnowledgeRecords(pool, { userId: fx.userId, workspaceId: fx.workspaceId, limit: 2 });
    expect(page1.records).toHaveLength(2);
    expect(page1.nextCursor).not.toBeNull();
    const page2 = await listKnowledgeRecords(pool, {
      userId: fx.userId,
      workspaceId: fx.workspaceId,
      limit: 2,
      beforeRev: page1.nextCursor!,
    });
    expect(page2.records).toHaveLength(2);
    const ids = new Set([...page1.records, ...page2.records].map((r) => r.id));
    expect(ids.size).toBe(4);
  });

  it('hides records in private channels from non-members', async () => {
    const { channel } = await createChannel(pool, {
      workspaceId: fx.workspaceId,
      name: 'secret',
      actorId: fx.userId,
      private: true,
    });
    const text = 'DECISION: private things';
    const event = await post(text, { channelId: channel.id });
    await materialize(event, text);

    const bobId = await seedMember(pool, fx.workspaceId, 'bob');
    const bobView = await listKnowledgeRecords(pool, { userId: bobId, workspaceId: fx.workspaceId });
    expect(bobView.records).toHaveLength(0);

    const aliceView = await listKnowledgeRecords(pool, { userId: fx.userId, workspaceId: fx.workspaceId });
    expect(aliceView.records).toHaveLength(1);

    const detailForBob = await getKnowledgeRecord(pool, {
      userId: bobId,
      recordId: aliceView.records[0]!.id,
    });
    expect(detailForBob).toBeNull();

    const bobCatchup = await knowledgeCatchup(pool, { userId: bobId, workspaceId: fx.workspaceId, sinceId: 0 });
    expect(bobCatchup.changes).toHaveLength(0);
  });

  it('catchup returns changes after a cursor in order', async () => {
    const first = 'TODO: step one';
    const ev1 = await post(first);
    await materialize(ev1, first);

    const initial = await knowledgeCatchup(pool, { userId: fx.userId, workspaceId: fx.workspaceId, sinceId: 0 });
    expect(initial.changes).toHaveLength(1);
    const cursor = initial.latestId;

    const doneText = `DONE: /e/evt_${ev1.id}`;
    const ev2 = await post(doneText);
    await materialize(ev2, doneText);

    const delta = await knowledgeCatchup(pool, { userId: fx.userId, workspaceId: fx.workspaceId, sinceId: cursor });
    expect(delta.changes.map((c) => c.change)).toEqual(['resolved']);
    expect(delta.latestId).toBeGreaterThan(cursor);
  });
});

describe('direct writes and transitions', () => {
  it('creates user-origin records and enforces the state machine', async () => {
    const created = await createKnowledgeRecord(pool, {
      workspaceId: fx.workspaceId,
      channelId: fx.channelId,
      kind: 'decision',
      title: 'hand-written decision',
      createdBy: fx.userId,
      origin: 'user',
    });
    expect(created.record).toMatchObject({ origin: 'user', state: 'open' });

    const resolved = await transitionKnowledgeRecord(pool, {
      recordId: created.record.id,
      actorId: fx.userId,
      action: 'resolve',
      note: 'shipped',
    });
    expect(resolved.record).toMatchObject({ state: 'resolved', resolutionNote: 'shipped' });

    await expect(
      transitionKnowledgeRecord(pool, { recordId: created.record.id, actorId: fx.userId, action: 'resolve' }),
    ).rejects.toMatchObject({ statusCode: 409 });

    const reopened = await transitionKnowledgeRecord(pool, {
      recordId: created.record.id,
      actorId: fx.userId,
      action: 'reopen',
    });
    expect(reopened.record).toMatchObject({ state: 'open', resolvedBy: null, resolutionNote: null });
  });

  it('supersede requires a target record', async () => {
    const created = await createKnowledgeRecord(pool, {
      workspaceId: fx.workspaceId,
      channelId: fx.channelId,
      kind: 'status',
      title: 'v1',
      createdBy: fx.userId,
      origin: 'user',
    });
    await expect(
      transitionKnowledgeRecord(pool, { recordId: created.record.id, actorId: fx.userId, action: 'supersede' }),
    ).rejects.toMatchObject({ statusCode: 400 });
  });

  it('updates title/body/owner and stamps a change row', async () => {
    const created = await createKnowledgeRecord(pool, {
      workspaceId: fx.workspaceId,
      channelId: fx.channelId,
      kind: 'fact',
      title: 'first title',
      createdBy: fx.userId,
      origin: 'user',
    });
    const change = await updateKnowledgeRecord(pool, {
      recordId: created.record.id,
      actorId: fx.userId,
      title: 'second title',
      ownerId: fx.userId,
    });
    expect(change!.record).toMatchObject({ title: 'second title', ownerId: fx.userId });

    const detail = await getKnowledgeRecord(pool, { userId: fx.userId, recordId: created.record.id });
    expect(detail!.changes.map((c) => c.change)).toEqual(['created', 'updated']);
  });

  it('a direct-write status supersedes the extracted one', async () => {
    const text = 'STATUS(deploy): halfway';
    const event = await post(text);
    await materialize(event, text);

    await createKnowledgeRecord(pool, {
      workspaceId: fx.workspaceId,
      channelId: fx.channelId,
      kind: 'status',
      title: 'done and dusted',
      subjectKey: 'deploy',
      createdBy: fx.userId,
      origin: 'user',
    });
    const open = await listKnowledgeRecords(pool, {
      userId: fx.userId,
      workspaceId: fx.workspaceId,
      kinds: ['status'],
      states: ['open'],
    });
    expect(open.records).toHaveLength(1);
    expect(open.records[0]!.title).toBe('done and dusted');
  });
});
