# Events

Every read and write produces one event. Events feed the live graph, the agents list and the Logs screen.

- **Storage (since slice 2b):** the `events` table of `<vault>/.praetorium/history.db`, next to the version
  history, in direct mode and in the engine alike. Phase 1 wrote `events.jsonl` instead; that file is no longer
  written. `prae events` reads them.
- Recording is best-effort: a failure to log never fails the command.
- Events older than 30 days are pruned (checked every 500 events). Versions are never pruned.
- **Engine (slice 2d):** events are also streamed at `GET /events` as server-sent events.

## Shape
```json
{"v": 1, "ts": "2026-11-24T14:02:11.483Z", "agent": "Finch", "role": "vault", "session": "task-42/3",
 "kind": "append", "note": "Knowledge/Vault recall.md", "section": "Gotchas", "detail": {"hash": "3f9c0a1b2d4e"}}
```

| Field | Meaning |
|---|---|
| `v` | Schema version of the event, currently `1` |
| `ts` | UTC time, millisecond precision |
| `agent`, `role`, `session` | From `PRAETORIUM_AGENT`, `PRAETORIUM_ROLE` and `PRAETORIUM_SESSION`; `agent` defaults to `guest` |
| `kind` | See below |
| `note` | Vault path of the note, or `null` for vault-wide events such as `search` |
| `section` | Heading, when the event targets one |
| `detail` | Kind-specific fields |

## Kinds
| Kind | Since | `detail` |
|---|---|---|
| `search` | P1 | `query`, `unit`, `results` (paths of the notes returned, in order), `hits` (`[path, line, block id]` per result, in rank order; P2) |
| `read` | P1 | `tier` |
| `append` | P1 | `hash` (new), `line`, `text` (the bullet as written), `review` |
| `supersede` | P1 | `hash` (new), `line`, `match`, `text` (what is true now), `review` |
| `refused` | P1 | `op`, `reason`, `cause` (`check` for a refused write, `lease` when someone else's lease or an earlier waiter blocked it) |
| `neighbors`, `backlinks` | P2 | `hops`, `results` |
| `lease` | P2 | `lease` (a digest of the token, never the token), `scope` (e.g. `Knowledge/SQLite.md#Gotchas`), `expires`; `renewed: true` on a renewal, and `limit: true` when the 30-minute hold limit capped it |
| `wait` | P2 | `scope`, and `queue_position` (1 = next) for a writer, or `read: true` for `read --wait`. Logged when the wait starts, every 10 s while it lasts (with `waited`, in seconds), and when it ends, with `outcome`: `in`, `timeout` or `left` (interrupted) |
| `release` | P2 | `lease`, `scope` |
| `expire` | P2 | `lease`, `scope`, and `limit: true` if the 30-minute hold limit ended it; recorded under the holder's agent and session, by whichever process noticed |
| `set-props` | P2 | `hash`, `line`, `props` (what was set; `null` removed a key), `review` |
| `create`, `draft` | P2 | `hash`, `id`, `type`, `review` |
| `write` | P2 | `hash`, `line` (first line of the new text), `review` |
| `rename` | P2 | `hash`, `renamed_from`, `rewritten` (other notes whose links changed), `links` (how many), `review` |
| `external_change` | P2 | `hash` (new), `source` (`watcher` or `git`) |
| `conflict` | P2 | `expected`, `actual` |

Writes carry their text, and searches their query and results, so one session's events replay what an agent
looked for and what it decided. The Logs screen shows them, and the retrieval eval and any future curator model
(see `docs/research/scale-and-small-models.md`) are built from them.

## Presence (UI rule)
An agent's state comes from its latest event within the last 20 seconds:
- `editing` after a `lease`, `append` or `supersede`;
- `waiting` after a `wait`;
- `reading` after any other kind;
- idle once no event has arrived for 20 seconds.
