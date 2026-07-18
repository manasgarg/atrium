# The knowledge layer — chat as a database, messages as the log

Slack-shaped tools are message queues that people keep trying to use as
databases: "what did we decide about X", "who owns Y", "what's the status of
Z" are all database queries aimed at an append-only delivery stream. Atrium
inverts that. The channel stream stays the **write-ahead log**; the knowledge
layer is the **database materialized from it** — and the primary place durable
truth lives.

## The model

Three tables (migration `084_knowledge_records.sql`):

- **`knowledge_records`** — the materialized state. Five kinds: `decision`,
  `commitment`, `question`, `status`, `fact`. Each record has a lifecycle
  (`open → resolved | superseded | retracted`, reversible via `reopen`), an
  optional owner, a JSONB payload, full-text search, and a monotonic `rev`
  stamp used as the recency keyset cursor.
- **`knowledge_provenance`** — every record cites the exact messages that
  produced, evidenced, or resolved it. The log is the audit trail; the record
  is the asset.
- **`knowledge_changes`** — an append-only change feed over the record set.
  Its bigserial id is the catch-up cursor: "what changed since I last looked"
  is one indexed range scan (`GET /api/knowledge/catchup?since=<id>`), not
  scroll-back.

## The write path: extraction, not entry

Records are materialized from ordinary messages by a **deterministic
extractor** (`@atrium/surface-client/knowledge`, shared so clients can
highlight the same grammar). A marker must be UPPERCASE at the start of a
line — a record is always an intentional act, never a guess:

| Marker | Kind |
|---|---|
| `DECISION:` / `DECIDED:` | decision |
| `TODO:` / `ACTION:` (`@handle` right after names the owner) | commitment |
| `Q:` / `QUESTION:` | question |
| `STATUS:` / `STATUS(subject):` | status |
| `FACT:` / `TIL:` | fact |

Lines up to the next blank line become the record body. Quoted lines (`>`)
never extract. Lifecycle follows the conversation:

- `DONE:` / `RESOLVED:` / `ANSWERED:` in a **thread reply** resolves the
  records born from the thread root; with an `/e/evt_…` link it resolves that
  message's records from anywhere in the channel.
- A newer `STATUS(subject):` **supersedes** the previous open status on the
  same subject in the channel.
- Editing a message re-runs extraction idempotently (update in place, retract
  removed markers); deleting a message retracts its open records.

Extraction runs post-commit in the message routes (same seam as mentions), so
the chat write path never blocks on it. Agents and users can also write
records directly (`POST /api/knowledge/records`) with provenance links —
agents acting as the ETL layer over conversations they observe.

## The read path — in-stream

The stream is also the query interface. `ASK:` lines are the read half of the
grammar, answered in-channel as a thread reply by the **Knowledge** system
user — so reads leave a trace in the same log the writes travel on:

| Query | Meaning |
|---|---|
| `ASK: <text>` | full-text search across the workspace knowledge base |
| `ASK(kind): <text>` | scoped to one kind (`decision`, `todo`, `status`, …) |
| `ASK(commitment): @handle` | filtered to an owner |
| `ASK(decision):` | list recent (no text = no FTS filter) |

Answers cite each record's source message (`/e/evt_…`) and channel. Leak
guard: an answer posted into a channel only draws from public-channel records
plus that channel's own records — never from other private channels.

## The read path — API



- `GET /api/knowledge/records` — filter by channel, kind, state, owner;
  `q=` full-text search; keyset pagination by `rev`.
- `GET /api/knowledge/records/:id` — record + provenance + change history.
- `GET /api/knowledge/catchup` — the state diff since a cursor.
- `POST …/:id/transition` — `resolve | reopen | retract | supersede`.
- Realtime: `knowledge.change` WebSocket frames fan out per channel (same
  path as events, but never touching the `events` table).
- Web: `/knowledge` renders the workspace knowledge base with filters,
  search, and one-click resolve/reopen.

Visibility mirrors chat ACLs: public-channel records are visible to workspace
members, private-channel records to channel members only — enforced in every
list, get, and catch-up query.

## Replay: the log is authoritative

`pnpm --filter @atrium/server knowledge:backfill` replays the whole message
log through the materializer in event order — folding edits, skipping deleted
messages, never answering queries. Because extraction is deterministic and
materialization is idempotent per (message, kind, ordinal), the job is safe
to run repeatedly: it folds in messages that predate the knowledge layer
without disturbing existing records, and a resolution that was applied once
and manually reopened is not silently re-applied on replay (the provenance
row is the applied-marker).

## Why deterministic extraction first

The grammar is the floor, not the ceiling: it makes the layer trustworthy
(same text in, same records out; provenance always exact) and cheap. The
agent write path is the growth surface — session agents can materialize
richer records from free-form conversation and attach the same provenance,
without the platform ever guessing silently on its own.
