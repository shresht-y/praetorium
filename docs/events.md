# Events

Every read and write produces one event. Events feed the live graph, the agents list and the Logs screen.

- **Storage (since slice 2b):** the `events` table of `<vault>/.praetorium/history.db`, next to the version
  history, in direct mode and in the engine alike. Phase 1 wrote `events.jsonl` instead; that file is no longer
  written. `prae events` reads them.
- Recording is best-effort: a failure to log never fails the command.
- Events older than 30 days are pruned (checked every 500 events), except each note's newest `external_change` and
  newest `rename` away from it, which the file watcher needs to know what a note last held. Versions are never pruned.
- **Engine (slice 2d):** events are also streamed at `GET /events` as server-sent events; see Streaming.

## Shape
```json
{"v": 1, "seq": 4182, "ts": "2026-11-24T14:02:11.483Z", "agent": "Finch", "role": "vault", "session": "task-42/3",
 "kind": "append", "note": "Knowledge/Vault recall.md", "section": "Gotchas", "detail": {"hash": "3f9c0a1b2d4e"}}
```

| Field | Meaning |
|---|---|
| `v` | Schema version of the event, currently `1` |
| `seq` | The event's place in the log, increasing; a stream's event id (since slice 2d) |
| `ts` | UTC time, millisecond precision |
| `agent`, `role`, `session` | From `PRAETORIUM_AGENT`, `PRAETORIUM_ROLE` and `PRAETORIUM_SESSION`; `agent` defaults to `guest` |
| `kind` | See below |
| `note` | Vault path of the note, or `null` for vault-wide events such as `search` |
| `section` | Heading, when the event targets one |
| `detail` | Kind-specific fields |

## Kinds
| Kind | Since | `detail` |
|---|---|---|
| `search` | P1 | `query`, `unit`, `results` (paths of the notes returned, in order), `hits` (`[path, line, block id]` per result, in rank order; P2), `recall: true` for a recall search (P2) |
| `read` | P1 | `tier` |
| `append` | P1 | `hash` (new), `line`, `text` (the bullet as written, without its block ID), `block` (its block ID; P2), `review` |
| `supersede` | P1 | `hash` (new), `line`, `match`, `text` (what is true now), `review` |
| `refused` | P1 | `op`, `reason`, `cause` (`check` for a refused write, `lease` when someone else's lease or an earlier waiter blocked it; `check` also covers a note that changed since the caller read it (`--if-match`) or that an outside editor changed while a multi-note write was planned or written: the `reason` says which, and for these, reading again and retrying is the fix); `rewritten` when a `create` or `draft` with `--shared-name` stopped partway: the notes whose links it had already qualified |
| `neighbors`, `backlinks` | P2 | `hops`, `results` |
| `lease` | P2 | `lease` (a digest of the token, never the token), `scope` (e.g. `Knowledge/SQLite.md#Gotchas`), `expires`; `renewed: true` on a renewal, and `limit: true` when the 30-minute hold limit capped it |
| `wait` | P2 | `scope`, and `queue_position` (1 = next) for a writer, or `read: true` for `read --wait`. Logged when the wait starts, every 10 s while it lasts (with `waited`, in seconds), and when it ends, with `outcome`: `in`, `timeout` or `left` (interrupted) |
| `release` | P2 | `lease`, `scope` |
| `expire` | P2 | `lease`, `scope`, and `limit: true` if the 30-minute hold limit ended it; recorded under the holder's agent and session, by whichever process noticed |
| `set-props` | P2 | `hash`, `line`, `props` (what was set; `null` removed a key), `review` |
| `create`, `draft` | P2 | `hash`, `id`, `type`, `review`; with `--shared-name`, when other notes have the name: `shared_name: true`, `rewritten` (other notes whose links were qualified with their full path), `links` (how many), and `own_links` when links in the new note's own text were qualified |
| `write` | P2 | `hash`, `line` (first line of the new text), `review` |
| `rename` | P2 | `hash`, `renamed_from`, `rewritten` (other notes whose links changed), `links` (how many it planned to change), `review`; `shared_name: true` when other notes have the new name (`--shared-name`); `stopped_partway: true` when a rewrite failed after the move: `rewritten` then lists only the notes written before it, and a `refused` event follows |
| `migration` | P2 | `hash` (new), `migration` (`note-ids` or `block-ids`), `plan` (the approved dry run's hash), `changes` (how many in this note), `review` (`false`). One per note changed, by `prae migrate --apply` ([CLI](cli.md#migrations)) |
| `external_change` | P2 | `hash` (new; `null` with `deleted: true` when the file is gone), `source` (`watcher`; `write` when a write through Praetorium found the edit first, under the vault lock, and records it just before its own version; `git` from slice 2e). Recorded under agent `external`, role `watcher`, by the engine's file watcher or by that write, when a note's file doesn't hold what Praetorium last knew of it (its last stored version, its last `external_change`, or its move away by a rename, whichever is newest): an edit in Obsidian, a new note, a deleted or renamed one, a git pull, or one made while the engine was down (reported at start, once, for notes the history knows). Each change is reported once; going back to an earlier text is a change too. One exception: a note Praetorium has no record of at all, edited outside and then written through Praetorium before the watcher looks (about a second), keeps the outside text as that write's `baseline` version, with no event. Writes through Praetorium never produce one |
| `conflict` | P2 | `source: git`, `files` (the conflicting paths), `local` and `remote` (the two commits, 12 characters), `aborted` (whether the vault was left with no merge in progress; it always should be: the conflict is usually
found before merging). A pull's merge conflicted and git sync halted until it is merged by hand ([git sync](sync.md)). Recorded under the reserved agent `praetorium`, role `sync`. (A write refused because the note changed since it was read is a `refused` event, not a conflict) |
| `sync` | P2 | `action` (`commit`, `push`, `pull` or `resume`), `outcome` (`ok`, `rejected` for a push the remote refused, or `error`), and `commit` (12 characters), `files` and `events` (the range it covers) for a commit, `remote` and `branch` for a push, `commit`, `remote` and `notes` (how many it changed) for a pull, `how` (`merged` or `forced`) and `remote` for a resume, `error` (credentials masked) for a failure. Recorded under the reserved agent `praetorium`, role `sync` ([git sync](sync.md)) |

Writes carry their text, and searches their query and results, so one session's events replay what an agent
looked for and what it decided. The Logs screen shows them, and the retrieval eval and any future curator model
(see `docs/research/scale-and-small-models.md`) are built from them.

## Streaming
`GET /events` with `Accept: text/event-stream` is a server-sent event stream (`src/praetorium/server.py`,
`src/praetorium/stream.py`). It takes the listing's `agent` and `note` filters.

- Each event is one message: `id: <seq>` and `data: <the event as JSON>`. There is no `event:` field, so an
  `EventSource`'s `onmessage` gets every kind. The stream starts with `retry: 2000`, and an idle stream sends a
  `: keep-alive` comment every 10 seconds.
- **Where it starts:** a new stream sends events from the moment it connects. With `Last-Event-ID` (which
  `EventSource` sends when it reconnects) it first replays every stored event after that id, then goes live, with
  no gap and no repeat. `last_id=<seq>` in the query does the same, for clients that can't set headers; the
  header wins if both are given. `since=<ISO time>` replays from that time instead.
- **Source:** one broadcaster thread reads new rows from the `events` table about four times a second and hands them
  to every stream. Because it reads the table, streams also carry events recorded by other processes on the vault,
  such as direct-mode CLI runs.
- **Limits** (in code): 16 streams at once, `503 busy` beyond that; a stream that falls 2000 events behind is
  closed, and its client catches up by reconnecting with `Last-Event-ID`. Streams end when the engine stops.
- **Access:** the bearer token, or a browser's sign-in cookie ([HTTP API](http-api.md), "Signing in from a
  browser"). A stream ends within about a second of its credential going: a revoked token, a signed-out or
  expired session. Its client then gets `401` when it reconnects.

## Presence (UI rule)
An agent's state comes from its latest event within the last 20 seconds:
- `editing` after a `lease` or a write (`append`, `supersede`, `set-props`, `write`, `create`, `draft`, `rename`);
- `waiting` after a `wait` that is still going (one without an `outcome`);
- `reading` after any other kind;
- idle once no event has arrived for 20 seconds.

`GET /agents` applies this rule (`src/praetorium/api.py`, `presence`).
