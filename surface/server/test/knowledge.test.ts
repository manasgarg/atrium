import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type pg from 'pg';
import { buildApp } from '../src/app.js';
import { createTestPool, seedFixture, truncateAll, type Fixture } from './helpers.js';

let pool: pg.Pool;
let app: Awaited<ReturnType<typeof buildApp>>;
let fx: Fixture;
let cookie: string;

beforeAll(async () => {
  pool = await createTestPool();
});

afterAll(async () => {
  await pool.end();
});

beforeEach(async () => {
  await truncateAll(pool);
  fx = await seedFixture(pool);
  app = await buildApp({
    pool,
    sessionRuns: { baseUrl: 'http://127.0.0.1:1', apiKey: 'test', autoResume: false },
  });
  await app.ready();
  const login = await app.inject({
    method: 'POST',
    url: '/auth/login',
    payload: { handle: 'alice', displayName: 'Alice' },
  });
  cookie = login.headers['set-cookie'] as string;
});

afterEach(async () => {
  await app.close();
});

describe('knowledge routes', () => {
  it('materializes posted messages into queryable records end to end', async () => {
    const posted = await app.inject({
      method: 'POST',
      url: '/api/messages',
      headers: { cookie },
      payload: { channelId: fx.channelId, text: 'DECISION: messages are the WAL\nTODO: @alice build the panel' },
    });
    expect(posted.statusCode).toBe(201);

    const list = await app.inject({
      method: 'GET',
      url: `/api/knowledge/records?workspaceId=${fx.workspaceId}`,
      headers: { cookie },
    });
    expect(list.statusCode).toBe(200);
    const { records } = list.json();
    expect(records).toHaveLength(2);
    const kinds = records.map((r: { kind: string }) => r.kind).sort();
    expect(kinds).toEqual(['commitment', 'decision']);

    const commitment = records.find((r: { kind: string }) => r.kind === 'commitment');
    expect(commitment.owner).toMatchObject({ handle: 'alice' });

    const detail = await app.inject({
      method: 'GET',
      url: `/api/knowledge/records/${commitment.id}`,
      headers: { cookie },
    });
    expect(detail.statusCode).toBe(200);
    expect(detail.json().provenance).toHaveLength(1);
  });

  it('edits and deletes flow through to the record set', async () => {
    const posted = await app.inject({
      method: 'POST',
      url: '/api/messages',
      headers: { cookie },
      payload: { channelId: fx.channelId, text: 'TODO: temporary work item' },
    });
    const eventId = posted.json().event.id;

    const edited = await app.inject({
      method: 'PATCH',
      url: `/api/messages/${eventId}`,
      headers: { cookie },
      payload: { text: 'no marker anymore' },
    });
    expect(edited.statusCode).toBe(200);
    // The reconcile hook is fire-and-forget; give it a beat.
    await new Promise((resolve) => setTimeout(resolve, 200));

    const list = await app.inject({
      method: 'GET',
      url: `/api/knowledge/records?workspaceId=${fx.workspaceId}&states=retracted`,
      headers: { cookie },
    });
    expect(list.json().records).toHaveLength(1);
  });

  it('supports manual records, transitions, and catch-up', async () => {
    const created = await app.inject({
      method: 'POST',
      url: '/api/knowledge/records',
      headers: { cookie },
      payload: { channelId: fx.channelId, kind: 'decision', title: 'written by hand' },
    });
    expect(created.statusCode).toBe(201);
    const recordId = created.json().record.id;

    const transitioned = await app.inject({
      method: 'POST',
      url: `/api/knowledge/records/${recordId}/transition`,
      headers: { cookie },
      payload: { action: 'resolve', note: 'done' },
    });
    expect(transitioned.statusCode).toBe(200);
    expect(transitioned.json().record.state).toBe('resolved');

    const catchup = await app.inject({
      method: 'GET',
      url: `/api/knowledge/catchup?workspaceId=${fx.workspaceId}&since=0`,
      headers: { cookie },
    });
    expect(catchup.statusCode).toBe(200);
    const { changes, latestId } = catchup.json();
    expect(changes.map((c: { change: string }) => c.change)).toEqual(['created', 'resolved']);
    expect(latestId).toBe(changes[1].id);
  });

  it('answers an in-stream ASK with a threaded Knowledge reply', async () => {
    await app.inject({
      method: 'POST',
      url: '/api/messages',
      headers: { cookie },
      payload: { channelId: fx.channelId, text: 'DECISION: chat is the write-ahead log' },
    });
    const asked = await app.inject({
      method: 'POST',
      url: '/api/messages',
      headers: { cookie },
      payload: { channelId: fx.channelId, text: 'ASK(decision): write-ahead' },
    });
    expect(asked.statusCode).toBe(201);
    const askEventId = asked.json().event.id;

    const thread = await app.inject({
      method: 'GET',
      url: `/api/threads/${askEventId}/messages`,
      headers: { cookie },
    });
    expect(thread.statusCode).toBe(200);
    const replies = thread.json().messages ?? thread.json().events ?? [];
    const answer = replies.find((m: { author?: { displayName?: string } }) => m.author?.displayName === 'Knowledge');
    expect(answer).toBeDefined();
    expect(String(answer.payload.text)).toContain('decision · chat is the write-ahead log');
  });

  it('rejects unauthenticated and non-member access', async () => {
    const anon = await app.inject({
      method: 'GET',
      url: `/api/knowledge/records?workspaceId=${fx.workspaceId}`,
    });
    expect(anon.statusCode).toBe(401);

    // Dev login auto-joins the default workspace, so scope the negative case
    // to a workspace the user is genuinely not a member of.
    const denied = await app.inject({
      method: 'GET',
      url: '/api/knowledge/records?workspaceId=7f9d3c2a-0000-4000-8000-000000000000',
      headers: { cookie },
    });
    expect(denied.statusCode).toBe(404);
  });
});
