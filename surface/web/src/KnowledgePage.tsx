import { useCallback, useEffect, useMemo, useState } from 'react';
import type { KnowledgeKind, KnowledgeRecord, KnowledgeState, UserRef } from '@atrium/surface-client';
import { api, type Workspace } from './api';

/** /knowledge — the workspace knowledge base as a standalone, full-viewport page. */
export function knowledgeRouteFromPath(pathname: string): boolean {
  return pathname === '/knowledge';
}

const KIND_LABELS: Record<KnowledgeKind, string> = {
  decision: 'Decision',
  commitment: 'Commitment',
  question: 'Question',
  status: 'Status',
  fact: 'Fact',
};

const STATE_LABELS: Record<KnowledgeState, string> = {
  open: 'Open',
  resolved: 'Resolved',
  superseded: 'Superseded',
  retracted: 'Retracted',
};

const STATE_BADGE: Record<KnowledgeState, string> = {
  open: 'bg-accent/15 text-accent',
  resolved: 'bg-success/15 text-success',
  superseded: 'bg-surface-overlay text-fg-muted',
  retracted: 'bg-surface-overlay text-fg-muted line-through',
};

const ALL_KINDS: KnowledgeKind[] = ['decision', 'commitment', 'question', 'status', 'fact'];
const ALL_STATES: KnowledgeState[] = ['open', 'resolved', 'superseded', 'retracted'];

interface KnowledgePageProps {
  me: UserRef;
  workspace: Workspace;
}

export function KnowledgePage({ me, workspace }: KnowledgePageProps) {
  const [records, setRecords] = useState<KnowledgeRecord[]>([]);
  const [kindFilter, setKindFilter] = useState<KnowledgeKind | null>(null);
  const [stateFilter, setStateFilter] = useState<KnowledgeState | null>('open');
  const [query, setQuery] = useState('');
  const [search, setSearch] = useState('');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  const reload = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const { records: loaded } = await api.listKnowledgeRecords({
        workspaceId: workspace.id,
        kinds: kindFilter ? [kindFilter] : undefined,
        states: stateFilter ? [stateFilter] : undefined,
        q: search || undefined,
        limit: 200,
      });
      setRecords(loaded);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'failed to load the knowledge base');
    } finally {
      setLoading(false);
    }
  }, [workspace.id, kindFilter, stateFilter, search]);

  useEffect(() => {
    void reload();
  }, [reload]);

  const transition = useCallback(
    async (record: KnowledgeRecord, action: 'resolve' | 'reopen' | 'retract') => {
      setBusyId(record.id);
      try {
        await api.transitionKnowledgeRecord(record.id, { action });
        await reload();
      } catch (err) {
        setError(err instanceof Error ? err.message : 'transition failed');
      } finally {
        setBusyId(null);
      }
    },
    [reload],
  );

  const grouped = useMemo(() => {
    const byKind = new Map<KnowledgeKind, KnowledgeRecord[]>();
    for (const record of records) {
      const bucket = byKind.get(record.kind) ?? [];
      bucket.push(record);
      byKind.set(record.kind, bucket);
    }
    return ALL_KINDS.filter((kind) => byKind.has(kind)).map((kind) => ({ kind, records: byKind.get(kind)! }));
  }, [records]);

  return (
    <main id="main-content" className="mx-auto flex h-dvh max-w-4xl flex-col bg-surface px-6 py-6">
      <header className="flex flex-wrap items-center gap-3">
        <div className="min-w-0 flex-1">
          <h1 className="text-lg font-semibold text-fg">Knowledge</h1>
          <p className="text-sm text-fg-muted">
            Decisions, commitments, questions, statuses, and facts materialized from {workspace.name}'s conversations.
          </p>
        </div>
        <a
          href="/"
          className="rounded-md border border-edge-strong px-3 py-1.5 text-sm font-medium text-fg transition-colors hover:bg-surface-overlay"
        >
          Back to chat
        </a>
      </header>

      <form
        className="mt-4 flex flex-wrap items-center gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          setSearch(query.trim());
        }}
      >
        <input
          type="search"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          placeholder="Search the knowledge base…"
          aria-label="Search knowledge records"
          className="min-w-48 flex-1 rounded-md border border-edge-strong bg-surface px-3 py-1.5 text-sm text-fg placeholder:text-fg-muted"
        />
        <select
          value={kindFilter ?? ''}
          onChange={(event) => setKindFilter((event.target.value || null) as KnowledgeKind | null)}
          aria-label="Filter by kind"
          className="rounded-md border border-edge-strong bg-surface px-2 py-1.5 text-sm text-fg"
        >
          <option value="">All kinds</option>
          {ALL_KINDS.map((kind) => (
            <option key={kind} value={kind}>
              {KIND_LABELS[kind]}
            </option>
          ))}
        </select>
        <select
          value={stateFilter ?? ''}
          onChange={(event) => setStateFilter((event.target.value || null) as KnowledgeState | null)}
          aria-label="Filter by state"
          className="rounded-md border border-edge-strong bg-surface px-2 py-1.5 text-sm text-fg"
        >
          <option value="">All states</option>
          {ALL_STATES.map((state) => (
            <option key={state} value={state}>
              {STATE_LABELS[state]}
            </option>
          ))}
        </select>
        <button
          type="submit"
          className="rounded-md bg-accent px-3 py-1.5 text-sm font-semibold text-on-accent transition-colors hover:bg-accent-hover"
        >
          Search
        </button>
      </form>

      {error && (
        <p role="alert" className="mt-4 text-sm text-danger">
          {error}
        </p>
      )}

      <div className="mt-4 flex-1 overflow-y-auto">
        {loading ? (
          <p role="status" aria-live="polite" className="text-sm text-fg-muted">
            Loading the knowledge base…
          </p>
        ) : records.length === 0 ? (
          <div className="mt-8 text-center text-sm text-fg-muted">
            <p>No records yet.</p>
            <p className="mt-2">
              Start a line with <code className="rounded bg-surface-overlay px-1">DECISION:</code>,{' '}
              <code className="rounded bg-surface-overlay px-1">TODO:</code>,{' '}
              <code className="rounded bg-surface-overlay px-1">Q:</code>,{' '}
              <code className="rounded bg-surface-overlay px-1">STATUS:</code> or{' '}
              <code className="rounded bg-surface-overlay px-1">FACT:</code> in any channel and it lands here.
            </p>
          </div>
        ) : (
          grouped.map(({ kind, records: bucket }) => (
            <section key={kind} className="mt-6 first:mt-0">
              <h2 className="text-sm font-semibold uppercase tracking-wide text-fg-muted">
                {KIND_LABELS[kind]}s ({bucket.length})
              </h2>
              <ul className="mt-2 space-y-2">
                {bucket.map((record) => (
                  <li key={record.id} className="rounded-lg border border-edge-strong bg-surface-overlay/40 px-4 py-3">
                    <div className="flex flex-wrap items-start gap-2">
                      <div className="min-w-0 flex-1">
                        <p className="text-sm font-medium text-fg">{record.title}</p>
                        {record.body && <p className="mt-1 whitespace-pre-wrap text-sm text-fg-muted">{record.body}</p>}
                        <p className="mt-1 text-xs text-fg-muted">
                          {record.owner ? `@${record.owner.handle} · ` : ''}
                          {new Date(record.updatedAt).toLocaleString()}
                          {record.resolutionNote ? ` · ${record.resolutionNote}` : ''}
                          {record.sourceEventId != null && (
                            <>
                              {' · '}
                              <a href={`/e/evt_${record.sourceEventId}`} className="text-accent hover:underline">
                                source
                              </a>
                            </>
                          )}
                        </p>
                      </div>
                      <span className={`rounded-full px-2 py-0.5 text-xs font-medium ${STATE_BADGE[record.state]}`}>
                        {STATE_LABELS[record.state]}
                      </span>
                      {record.state === 'open' && (
                        <button
                          type="button"
                          disabled={busyId === record.id}
                          onClick={() => void transition(record, 'resolve')}
                          className="rounded-md border border-edge-strong px-2 py-1 text-xs font-medium text-fg transition-colors hover:bg-surface-overlay disabled:opacity-50"
                        >
                          Resolve
                        </button>
                      )}
                      {record.state !== 'open' && (
                        <button
                          type="button"
                          disabled={busyId === record.id}
                          onClick={() => void transition(record, 'reopen')}
                          className="rounded-md border border-edge-strong px-2 py-1 text-xs font-medium text-fg transition-colors hover:bg-surface-overlay disabled:opacity-50"
                        >
                          Reopen
                        </button>
                      )}
                    </div>
                  </li>
                ))}
              </ul>
            </section>
          ))
        )}
      </div>
      <footer className="mt-3 border-t border-edge-strong pt-2 text-xs text-fg-muted">
        Signed in as @{me.handle}. Messages are the log; this page is the database.
      </footer>
    </main>
  );
}
