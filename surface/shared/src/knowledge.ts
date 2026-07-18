import { tryDecodeHandle } from './handle.js';

/**
 * Knowledge layer wire contract + extraction grammar.
 *
 * The inversion this module implements: channel messages are the write-ahead
 * log, and knowledge records are the database materialized from it. Extraction
 * is deliberately deterministic — a marker must be typed in UPPERCASE at the
 * start of a line, so a record is always an intentional act, never a guess.
 */

export const KNOWLEDGE_KINDS = ['decision', 'commitment', 'question', 'status', 'fact'] as const;
export type KnowledgeKind = (typeof KNOWLEDGE_KINDS)[number];
export type KnowledgeState = 'open' | 'resolved' | 'superseded' | 'retracted';
export type KnowledgeOrigin = 'extractor' | 'user' | 'agent';
export type KnowledgeChangeKind = 'created' | 'updated' | 'resolved' | 'reopened' | 'superseded' | 'retracted';

export interface KnowledgeUserRef {
  id: string;
  handle: string;
  displayName: string;
}

export interface KnowledgeRecord {
  id: string;
  workspaceId: string;
  channelId: string;
  kind: KnowledgeKind;
  state: KnowledgeState;
  title: string;
  body: string;
  data: Record<string, unknown>;
  ownerId: string | null;
  owner: KnowledgeUserRef | null;
  createdBy: string | null;
  origin: KnowledgeOrigin;
  sourceEventId: number | null;
  subjectKey: string | null;
  resolvedBy: string | null;
  resolvedAt: string | null;
  resolutionNote: string | null;
  resolutionEventId: number | null;
  supersededBy: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface KnowledgeProvenanceEntry {
  eventId: number;
  role: 'source' | 'evidence' | 'resolution';
  quote: string | null;
  createdAt: string;
  author: KnowledgeUserRef | null;
}

/** One row of the append-only change feed; `id` is the catch-up cursor. */
export interface KnowledgeChange {
  id: number;
  recordId: string;
  change: KnowledgeChangeKind;
  actorId: string | null;
  causeEventId: number | null;
  createdAt: string;
  record: KnowledgeRecord;
}

// ---------------------------------------------------------------------------
// Extraction grammar
// ---------------------------------------------------------------------------

export interface KnowledgeCandidate {
  kind: KnowledgeKind;
  /** Per-kind ordinal within one message; part of the record's extractor identity. */
  ordinal: number;
  title: string;
  body: string;
  /** The raw marker line, kept as the provenance quote. */
  quote: string;
  /** Commitments: `@handle` named right after the marker, if any. */
  ownerHandle?: string;
  /** Commitments: `<@uuid>` mention token named right after the marker, if any. */
  ownerUserId?: string;
  /** Status records: normalized subject key ('' = channel-global status). */
  subjectKey?: string;
}

export interface KnowledgeResolution {
  ordinal: number;
  note: string;
  /** Event ids of `/e/evt_…` links on the resolution line (explicit targets). */
  eventIds: number[];
}

/** An in-stream read: `ASK:` / `ASK(kind):` — the query half of the grammar. */
export interface KnowledgeQuery {
  ordinal: number;
  /** Kind filter from `ASK(kind):`; absent = all kinds. */
  kind?: KnowledgeKind;
  /** Owner filter from an `@handle` token in the query text. */
  ownerHandle?: string;
  /** Free text for full-text search; may be empty ("list recent"). */
  text: string;
}

export interface KnowledgeExtraction {
  candidates: KnowledgeCandidate[];
  resolutions: KnowledgeResolution[];
  queries: KnowledgeQuery[];
}

const KIND_BY_MARKER: Record<string, KnowledgeKind> = {
  DECISION: 'decision',
  DECIDED: 'decision',
  TODO: 'commitment',
  ACTION: 'commitment',
  Q: 'question',
  QUESTION: 'question',
  STATUS: 'status',
  FACT: 'fact',
  TIL: 'fact',
};

const RESOLUTION_MARKERS = new Set(['DONE', 'RESOLVED', 'ANSWERED']);
const QUERY_MARKER = 'ASK';

/** Uppercase-only, line-anchored, optional list bullet. Quoted lines (`>`) never extract. */
const MARKER_RE =
  /^(?:[-*]\s+)?(DECISION|DECIDED|TODO|ACTION|QUESTION|Q|STATUS|FACT|TIL|DONE|RESOLVED|ANSWERED|ASK)(?:\(([^)\n]{1,64})\))?:(?:\s(.*))?$/;

const OWNER_HANDLE_RE = /^@([a-z0-9][a-z0-9_-]{1,31})(?![a-z0-9_-])/i;
const QUERY_OWNER_RE = /(?:^|\s)@([a-z0-9][a-z0-9_-]{1,31})(?![a-z0-9_-])/i;
const OWNER_TOKEN_RE = /^<@([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})>/i;
const ENTRY_LINK_RE = /(?:https?:\/\/[^/\s?#]+)?\/e\/([A-Za-z0-9_-]+)/g;

const MAX_CANDIDATES = 20;
const MAX_RESOLUTIONS = 10;
const MAX_QUERIES = 3;
const MAX_TITLE_CHARS = 300;
const MAX_BODY_CHARS = 2000;
const MAX_QUOTE_CHARS = 500;

function extractEventIds(line: string): number[] {
  const out: number[] = [];
  for (const match of line.matchAll(ENTRY_LINK_RE)) {
    const decoded = match[1] ? tryDecodeHandle(match[1]) : null;
    if (decoded?.type === 'event' && !out.includes(decoded.eventId)) out.push(decoded.eventId);
    if (out.length >= 10) break;
  }
  return out;
}

function isMarkerLine(line: string): boolean {
  return MARKER_RE.test(line);
}

/** Body = subsequent non-marker lines up to the first blank line. */
function collectBody(lines: string[], start: number): { body: string; next: number } {
  const collected: string[] = [];
  let index = start;
  while (index < lines.length) {
    const line = lines[index] ?? '';
    if (line.trim() === '' || isMarkerLine(line) || line.startsWith('>')) break;
    collected.push(line);
    index++;
  }
  return { body: collected.join('\n').slice(0, MAX_BODY_CHARS).trim(), next: index };
}

/**
 * Parse one message into knowledge candidates and resolution directives.
 * Deterministic and pure: same text in, same extraction out.
 */
export function extractKnowledge(text: string): KnowledgeExtraction {
  const candidates: KnowledgeCandidate[] = [];
  const resolutions: KnowledgeResolution[] = [];
  const queries: KnowledgeQuery[] = [];
  const perKindOrdinal = new Map<string, number>();
  const lines = text.split('\n');

  let index = 0;
  while (index < lines.length) {
    const line = lines[index] ?? '';
    const match = MARKER_RE.exec(line);
    if (!match) {
      index++;
      continue;
    }
    const marker = match[1]!;
    const subject = match[2];
    const remainder = (match[3] ?? '').trim();
    const { body, next } = collectBody(lines, index + 1);
    index = next;

    if (RESOLUTION_MARKERS.has(marker)) {
      if (resolutions.length >= MAX_RESOLUTIONS) continue;
      resolutions.push({
        ordinal: resolutions.length,
        note: (remainder || body).slice(0, MAX_TITLE_CHARS),
        eventIds: extractEventIds(line),
      });
      continue;
    }

    if (marker === QUERY_MARKER) {
      // ASK(kind) accepts kind names and marker aliases; unknown reads as prose.
      const subjectKey = subject?.trim().toUpperCase();
      const kindFilter =
        subjectKey === undefined
          ? undefined
          : (KIND_BY_MARKER[subjectKey] ?? KNOWLEDGE_KINDS.find((k) => k.toUpperCase() === subjectKey));
      if (subject !== undefined && kindFilter === undefined) continue;
      if (queries.length >= MAX_QUERIES) continue;
      const ownerMatch = QUERY_OWNER_RE.exec(remainder);
      const queryText = remainder.replace(QUERY_OWNER_RE, ' ').replace(/\s+/g, ' ').trim().slice(0, MAX_TITLE_CHARS);
      const query: KnowledgeQuery = { ordinal: queries.length, text: queryText };
      if (kindFilter) query.kind = kindFilter;
      if (ownerMatch) query.ownerHandle = ownerMatch[1]!.toLowerCase();
      queries.push(query);
      continue;
    }

    const kind = KIND_BY_MARKER[marker];
    // Subject syntax is only meaningful on STATUS; elsewhere it reads as prose.
    if (!kind || (subject !== undefined && kind !== 'status')) continue;
    if (candidates.length >= MAX_CANDIDATES) break;

    const bodyLines = body === '' ? [] : body.split('\n');
    let title = remainder;
    let candidateBody = body;
    if (title === '' && bodyLines.length > 0) {
      title = bodyLines[0]!.trim();
      candidateBody = bodyLines.slice(1).join('\n').trim();
    }
    if (title === '') continue;

    const ordinal = perKindOrdinal.get(kind) ?? 0;
    perKindOrdinal.set(kind, ordinal + 1);

    const candidate: KnowledgeCandidate = {
      kind,
      ordinal,
      title: title.slice(0, MAX_TITLE_CHARS),
      body: candidateBody,
      quote: line.trim().slice(0, MAX_QUOTE_CHARS),
    };
    if (kind === 'status') {
      candidate.subjectKey = (subject ?? '').trim().toLowerCase();
    }
    if (kind === 'commitment') {
      const handleMatch = OWNER_HANDLE_RE.exec(title);
      if (handleMatch) candidate.ownerHandle = handleMatch[1]!.toLowerCase();
      const tokenMatch = OWNER_TOKEN_RE.exec(title);
      if (tokenMatch) candidate.ownerUserId = tokenMatch[1]!.toLowerCase();
    }
    candidates.push(candidate);
  }

  return { candidates, resolutions, queries };
}
