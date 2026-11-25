# Events

Every read and write produces one event. Events feed the live graph, the agents list and the Logs screen.

- **Direct mode (Phase 1):** events are appended to `<vault>/.praetorium/events.jsonl`, one JSON object per line.
  Recording is best-effort: a failure to log never fails the command.
- **Engine (Phase 2):** events are stored in SQLite, streamed at `GET /events` as server-sent events, and kept for
  30 days.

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
| `search` | P1 | `query`, `unit`, `results` (paths of the notes returned, in order) |
| `read` | P1 | `tier` |
| `append` | P1 | `hash` (new), `line`, `text` (the bullet as written) |
| `supersede` | P1 | `hash` (new), `line`, `match`, `text` (what is true now) |
| `refused` | P1 | `op`, `reason` |
| `neighbors`, `backlinks` | P2 | `hops`, `results` |
| `lease`, `wait`, `release`, `expire` | P2 | `token`, `scope`, `queue_position` |
| `write`, `create`, `rename`, `set-props` | P2 | `hash`, `op`, `review` |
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
