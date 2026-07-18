import { describe, expect, it } from 'vitest';
import { extractKnowledge } from '../src/knowledge';
import { encodeEventHandle } from '../src/handle';

describe('extractKnowledge', () => {
  it('extracts nothing from plain conversation', () => {
    const out = extractKnowledge('hey, are we still on for tomorrow?\nyeah I think so');
    expect(out.candidates).toEqual([]);
    expect(out.resolutions).toEqual([]);
  });

  it('extracts a decision with a body up to the first blank line', () => {
    const out = extractKnowledge(
      'DECISION: use Postgres for the knowledge layer\nIt already runs the rest.\n\ntrailing chat',
    );
    expect(out.candidates).toHaveLength(1);
    expect(out.candidates[0]).toMatchObject({
      kind: 'decision',
      ordinal: 0,
      title: 'use Postgres for the knowledge layer',
      body: 'It already runs the rest.',
      quote: 'DECISION: use Postgres for the knowledge layer',
    });
  });

  it('requires uppercase markers — lowercase prose never extracts', () => {
    const out = extractKnowledge('todo: maybe later\ndecision: nah\nq: hm?');
    expect(out.candidates).toEqual([]);
  });

  it('requires line anchoring — mid-line markers never extract', () => {
    const out = extractKnowledge('the big DECISION: was made yesterday');
    expect(out.candidates).toEqual([]);
  });

  it('never extracts from quoted lines', () => {
    const out = extractKnowledge('> DECISION: the thing they said');
    expect(out.candidates).toEqual([]);
  });

  it('extracts bulleted markers and assigns per-kind ordinals', () => {
    const out = extractKnowledge(
      '- TODO: ship the migration\n- TODO: write the docs\nDECISION: knowledge layer is core',
    );
    expect(out.candidates).toMatchObject([
      { kind: 'commitment', ordinal: 0, title: 'ship the migration' },
      { kind: 'commitment', ordinal: 1, title: 'write the docs' },
      { kind: 'decision', ordinal: 0, title: 'knowledge layer is core' },
    ]);
  });

  it('picks up commitment owners from @handle and <@uuid> tokens', () => {
    const uuid = '4f9c62e6-93a5-4bfb-8f6d-1f2f2f2f2f2f';
    const out = extractKnowledge(`TODO: @sam ship the thing\nACTION: <@${uuid}> review the PR`);
    expect(out.candidates[0]).toMatchObject({ ownerHandle: 'sam' });
    expect(out.candidates[1]).toMatchObject({ ownerUserId: uuid });
  });

  it('parses STATUS subjects into normalized subject keys', () => {
    const out = extractKnowledge('STATUS(Deploy): rollout at 60%\nSTATUS: all quiet');
    expect(out.candidates).toMatchObject([
      { kind: 'status', subjectKey: 'deploy', title: 'rollout at 60%' },
      { kind: 'status', subjectKey: '', title: 'all quiet' },
    ]);
  });

  it('treats subject syntax on non-status markers as prose', () => {
    const out = extractKnowledge('TODO(sam): ship it');
    expect(out.candidates).toEqual([]);
  });

  it('skips empty markers and falls back to the first body line for a title', () => {
    const out = extractKnowledge('DECISION:\nuse the fallback title\nrest of body');
    expect(out.candidates).toHaveLength(1);
    expect(out.candidates[0]).toMatchObject({ title: 'use the fallback title', body: 'rest of body' });
    expect(extractKnowledge('TODO:').candidates).toEqual([]);
  });

  it('extracts question and fact kinds', () => {
    const out = extractKnowledge(
      'Q: who owns the deploy key?\nFACT: staging db is on port 5433\nTIL: biome checks formatting',
    );
    expect(out.candidates.map((c) => c.kind)).toEqual(['question', 'fact', 'fact']);
  });

  it('parses resolution directives with explicit entry links', () => {
    const handle = encodeEventHandle(4212);
    const out = extractKnowledge(`DONE: /e/${handle} shipped it`);
    expect(out.resolutions).toHaveLength(1);
    expect(out.resolutions[0]).toMatchObject({ eventIds: [4212] });
    expect(out.resolutions[0]!.note).toContain('shipped it');
  });

  it('parses bare resolutions (thread rule targets resolved by the server)', () => {
    const out = extractKnowledge('RESOLVED: went with option B\nANSWERED: it is 42');
    expect(out.resolutions).toMatchObject([
      { ordinal: 0, note: 'went with option B', eventIds: [] },
      { ordinal: 1, note: 'it is 42', eventIds: [] },
    ]);
  });

  it('is deterministic', () => {
    const text = 'DECISION: a\nTODO: @b c\nSTATUS(x): y\nDONE: z';
    expect(extractKnowledge(text)).toEqual(extractKnowledge(text));
  });

  it('caps candidates at 20 per message', () => {
    const text = Array.from({ length: 30 }, (_, i) => `FACT: fact number ${i}`).join('\n');
    expect(extractKnowledge(text).candidates).toHaveLength(20);
  });
});

describe('extractKnowledge queries', () => {
  it('parses a bare ASK into a free-text query', () => {
    const out = extractKnowledge('ASK: what did we decide about the database');
    expect(out.queries).toEqual([{ ordinal: 0, text: 'what did we decide about the database' }]);
    expect(out.candidates).toEqual([]);
  });

  it('parses ASK(kind) with kind names and marker aliases', () => {
    const out = extractKnowledge('ASK(status): deploy\nASK(todo): pending work\nASK(commitment): open items');
    expect(out.queries).toMatchObject([
      { kind: 'status', text: 'deploy' },
      { kind: 'commitment', text: 'pending work' },
      { kind: 'commitment', text: 'open items' },
    ]);
  });

  it('treats ASK with an unknown kind as prose', () => {
    expect(extractKnowledge('ASK(everything): all of it').queries).toEqual([]);
  });

  it('lifts @handle into an owner filter and strips it from the text', () => {
    const out = extractKnowledge('ASK(commitment): @alice open work');
    expect(out.queries).toEqual([{ ordinal: 0, kind: 'commitment', ownerHandle: 'alice', text: 'open work' }]);
  });

  it('allows an empty query text (list recent)', () => {
    expect(extractKnowledge('ASK(decision):').queries).toEqual([{ ordinal: 0, kind: 'decision', text: '' }]);
    expect(extractKnowledge('ASK(decision): ').queries).toEqual([{ ordinal: 0, kind: 'decision', text: '' }]);
  });

  it('caps queries at 3 per message', () => {
    const text = Array.from({ length: 5 }, (_, i) => `ASK: query ${i}`).join('\n');
    expect(extractKnowledge(text).queries).toHaveLength(3);
  });

  it('lowercase ask never queries', () => {
    expect(extractKnowledge('ask: something casual').queries).toEqual([]);
  });
});
