import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { Schema } from 'effect';
import type { KnowledgeKind, KnowledgeState } from '@atrium/surface-client/knowledge';
import type { Db } from '../db.js';
import { canAccessChannel, type UserRef } from '../events.js';
import type { WsHub } from '../hub.js';
import { isUuid } from '../idempotency.js';
import {
  createKnowledgeRecord,
  getKnowledgeRecord,
  knowledgeCatchup,
  listKnowledgeRecords,
  transitionKnowledgeRecord,
  updateKnowledgeRecord,
  type KnowledgeTransition,
} from '../knowledge.js';
import { isWorkspaceMember } from '../membership.js';
import { decodeRouteBody, decodeRouteParams, decodeRouteQuery } from '../route-schema.js';

const KINDS = new Set<string>(['decision', 'commitment', 'question', 'status', 'fact']);
const STATES = new Set<string>(['open', 'resolved', 'superseded', 'retracted']);
const TRANSITIONS = new Set<string>(['resolve', 'reopen', 'retract', 'supersede']);

const ListQuerySchema = Schema.Struct({
  workspaceId: Schema.optional(Schema.Unknown),
  channelId: Schema.optional(Schema.Unknown),
  kinds: Schema.optional(Schema.Unknown),
  states: Schema.optional(Schema.Unknown),
  ownerId: Schema.optional(Schema.Unknown),
  q: Schema.optional(Schema.Unknown),
  limit: Schema.optional(Schema.Unknown),
  before: Schema.optional(Schema.Unknown),
});

const CatchupQuerySchema = Schema.Struct({
  workspaceId: Schema.optional(Schema.Unknown),
  since: Schema.optional(Schema.Unknown),
  limit: Schema.optional(Schema.Unknown),
});

const RecordIdParamsSchema = Schema.Struct({
  id: Schema.String,
});

const CreateRecordBodySchema = Schema.Struct({
  channelId: Schema.String,
  kind: Schema.String,
  title: Schema.String,
  body: Schema.optional(Schema.Unknown),
  data: Schema.optional(Schema.Unknown),
  ownerId: Schema.optional(Schema.Unknown),
  subjectKey: Schema.optional(Schema.Unknown),
  sourceEventId: Schema.optional(Schema.Unknown),
});

const UpdateRecordBodySchema = Schema.Struct({
  title: Schema.optional(Schema.Unknown),
  body: Schema.optional(Schema.Unknown),
  data: Schema.optional(Schema.Unknown),
  ownerId: Schema.optional(Schema.Unknown),
});

const TransitionBodySchema = Schema.Struct({
  action: Schema.String,
  note: Schema.optional(Schema.Unknown),
  supersededBy: Schema.optional(Schema.Unknown),
});

export interface KnowledgeRouteDeps {
  pool: Db;
  hub: WsHub;
  requireUser(req: FastifyRequest, reply: FastifyReply): UserRef | null;
}

function csvFilter<T extends string>(input: unknown, allowed: Set<string>): T[] | undefined {
  if (typeof input !== 'string' || input.length === 0) return undefined;
  const values = input
    .split(',')
    .map((v) => v.trim())
    .filter((v) => allowed.has(v));
  return values.length > 0 ? (values as T[]) : undefined;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

export function registerKnowledgeRoutes(app: FastifyInstance, deps: KnowledgeRouteDeps): void {
  const { pool, hub, requireUser } = deps;

  app.get('/api/knowledge/records', async (req, reply) => {
    const user = requireUser(req, reply);
    if (!user) return;
    const q = decodeRouteQuery(ListQuerySchema, req.query);
    const workspaceId = typeof q.workspaceId === 'string' ? q.workspaceId : '';
    if (!isUuid(workspaceId) || !(await isWorkspaceMember(pool, user.id, workspaceId))) {
      return reply.code(404).send({ error: 'workspace_not_found', message: 'workspace not found' });
    }
    const limit = q.limit != null ? Number(q.limit) : undefined;
    const beforeRev = q.before != null ? Number(q.before) : undefined;
    if ([limit, beforeRev].some((v) => v !== undefined && !Number.isFinite(v))) {
      return reply.code(400).send({ error: 'bad_query', message: 'numeric query params expected' });
    }
    const channelId = typeof q.channelId === 'string' && isUuid(q.channelId) ? q.channelId : undefined;
    const ownerId = typeof q.ownerId === 'string' && isUuid(q.ownerId) ? q.ownerId : undefined;
    return listKnowledgeRecords(pool, {
      userId: user.id,
      workspaceId,
      channelId,
      kinds: csvFilter<KnowledgeKind>(q.kinds, KINDS),
      states: csvFilter<KnowledgeState>(q.states, STATES),
      ownerId,
      q: typeof q.q === 'string' && q.q.trim().length > 0 ? q.q.trim() : undefined,
      limit,
      beforeRev,
    });
  });

  app.get('/api/knowledge/catchup', async (req, reply) => {
    const user = requireUser(req, reply);
    if (!user) return;
    const q = decodeRouteQuery(CatchupQuerySchema, req.query);
    const workspaceId = typeof q.workspaceId === 'string' ? q.workspaceId : '';
    if (!isUuid(workspaceId) || !(await isWorkspaceMember(pool, user.id, workspaceId))) {
      return reply.code(404).send({ error: 'workspace_not_found', message: 'workspace not found' });
    }
    const sinceId = q.since != null ? Number(q.since) : 0;
    const limit = q.limit != null ? Number(q.limit) : undefined;
    if (!Number.isFinite(sinceId) || (limit !== undefined && !Number.isFinite(limit))) {
      return reply.code(400).send({ error: 'bad_query', message: 'numeric query params expected' });
    }
    return knowledgeCatchup(pool, { userId: user.id, workspaceId, sinceId, limit });
  });

  app.get('/api/knowledge/records/:id', async (req, reply) => {
    const user = requireUser(req, reply);
    if (!user) return;
    const { id } = decodeRouteParams(RecordIdParamsSchema, req.params);
    if (!isUuid(id)) {
      return reply.code(404).send({ error: 'record_not_found', message: 'knowledge record not found' });
    }
    const detail = await getKnowledgeRecord(pool, { userId: user.id, recordId: id });
    if (!detail) {
      return reply.code(404).send({ error: 'record_not_found', message: 'knowledge record not found' });
    }
    return detail;
  });

  app.post('/api/knowledge/records', async (req, reply) => {
    const user = requireUser(req, reply);
    if (!user) return;
    const body = decodeRouteBody(CreateRecordBodySchema, req.body, { message: 'channelId, kind, title required' });
    if (!isUuid(body.channelId) || !(await canAccessChannel(pool, user.id, body.channelId))) {
      return reply.code(404).send({ error: 'channel_not_found', message: 'channel not found' });
    }
    const channel = await pool.query<{ workspace_id: string }>('SELECT workspace_id FROM channels WHERE id = $1', [
      body.channelId,
    ]);
    const ownerId = typeof body.ownerId === 'string' && isUuid(body.ownerId) ? body.ownerId : null;
    const sourceEventId = body.sourceEventId != null ? Number(body.sourceEventId) : null;
    if (sourceEventId !== null && !Number.isFinite(sourceEventId)) {
      return reply.code(400).send({ error: 'bad_request', message: 'sourceEventId must be numeric' });
    }
    if (sourceEventId !== null) {
      const source = await pool.query<{ channel_id: string | null }>('SELECT channel_id FROM events WHERE id = $1', [
        sourceEventId,
      ]);
      if (source.rows[0]?.channel_id !== body.channelId) {
        return reply.code(400).send({ error: 'bad_source', message: 'sourceEventId must be a message in channelId' });
      }
    }
    const change = await createKnowledgeRecord(pool, {
      workspaceId: channel.rows[0]!.workspace_id,
      channelId: body.channelId,
      kind: body.kind,
      title: body.title,
      body: typeof body.body === 'string' ? body.body : '',
      data: isPlainObject(body.data) ? body.data : {},
      ownerId,
      subjectKey: typeof body.subjectKey === 'string' ? body.subjectKey.trim().toLowerCase() : null,
      createdBy: user.id,
      origin: 'user',
      sourceEventId,
    });
    hub.publishKnowledgeChanges(body.channelId, [change]);
    return reply.code(201).send({ change, record: change.record });
  });

  app.patch('/api/knowledge/records/:id', async (req, reply) => {
    const user = requireUser(req, reply);
    if (!user) return;
    const { id } = decodeRouteParams(RecordIdParamsSchema, req.params);
    if (!isUuid(id)) {
      return reply.code(404).send({ error: 'record_not_found', message: 'knowledge record not found' });
    }
    const existing = await getKnowledgeRecord(pool, { userId: user.id, recordId: id });
    if (!existing) {
      return reply.code(404).send({ error: 'record_not_found', message: 'knowledge record not found' });
    }
    const body = decodeRouteBody(UpdateRecordBodySchema, req.body);
    const ownerId =
      body.ownerId === null
        ? null
        : typeof body.ownerId === 'string' && isUuid(body.ownerId)
          ? body.ownerId
          : undefined;
    const change = await updateKnowledgeRecord(pool, {
      recordId: id,
      actorId: user.id,
      title: typeof body.title === 'string' ? body.title : undefined,
      body: typeof body.body === 'string' ? body.body : undefined,
      data: isPlainObject(body.data) ? body.data : undefined,
      ownerId,
    });
    if (!change) {
      return reply.code(404).send({ error: 'record_not_found', message: 'knowledge record not found' });
    }
    hub.publishKnowledgeChanges(change.record.channelId, [change]);
    return { change, record: change.record };
  });

  app.post('/api/knowledge/records/:id/transition', async (req, reply) => {
    const user = requireUser(req, reply);
    if (!user) return;
    const { id } = decodeRouteParams(RecordIdParamsSchema, req.params);
    if (!isUuid(id)) {
      return reply.code(404).send({ error: 'record_not_found', message: 'knowledge record not found' });
    }
    const existing = await getKnowledgeRecord(pool, { userId: user.id, recordId: id });
    if (!existing) {
      return reply.code(404).send({ error: 'record_not_found', message: 'knowledge record not found' });
    }
    const body = decodeRouteBody(TransitionBodySchema, req.body, { message: 'action required' });
    if (!TRANSITIONS.has(body.action)) {
      return reply.code(400).send({ error: 'bad_transition', message: 'unknown transition action' });
    }
    const supersededBy = typeof body.supersededBy === 'string' && isUuid(body.supersededBy) ? body.supersededBy : null;
    const change = await transitionKnowledgeRecord(pool, {
      recordId: id,
      actorId: user.id,
      action: body.action as KnowledgeTransition,
      note: typeof body.note === 'string' ? body.note.slice(0, 300) : null,
      supersededBy,
    });
    hub.publishKnowledgeChanges(change.record.channelId, [change]);
    return { change, record: change.record };
  });
}
