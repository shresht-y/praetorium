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
The hub's activity log puts each event in words (`ui/src/wording.ts`): a title, chosen by the event's detail as
listed below, and a sentence for its detail panel ("Iris resumed after 9 seconds."). The first name in each cell is
the kind's name in the log's filter. A test reads this table and fails on a kind without words.

| Kind | Since | In the log (Task 3g) | `detail` |
|---|---|---|---|
| `search` | P1 | Search: Searched; Recall searched | `query`, `unit`, `results` (paths of the notes returned, in order), `hits` (`[path, line, block id]` per result, in rank order; P2), `recall: true` for a recall search (P2) |
| `read` | P1 | Read | `tier` |
| `append` | P1 | Bullet added | `hash` (new), `line`, `text` (the bullet as written, without its block ID), `block` (its block ID; P2), `review` |
| `supersede` | P1 | Bullet superseded | `hash` (new), `line`, `match`, `text` (what is true now), `review` |
| `refused` | P1 | Write refused; Write blocked (`cause: lease`) | `op`, `reason`, `cause` (`check` for a refused write, `lease` when someone else's lease or an earlier waiter blocked it; `check` also covers a note that changed since the caller read it (`--if-match`) or that an outside editor changed while a multi-note write was planned or written: the `reason` says which, and for these, reading again and retrying is the fix); `rewritten` when a `create` or `draft` with `--shared-name` stopped partway: the notes whose links it had already qualified |
| `neighbors`, `backlinks` | P2 | Neighbors listed; Backlinks listed | `hops`, `results` |
| `lease` | P2 | Edit lock acquired; Edit lock renewed | `lease` (a digest of the token, never the token), `scope` (e.g. `Knowledge/SQLite.md#Gotchas`), `expires`; `renewed: true` on a renewal, and `limit: true` when the 30-minute hold limit capped it |
| `wait` | P2 | Wait: Read queued or Edit queued; Still waiting to read or edit; Read granted or Edit granted; … wait timed out; … wait abandoned | `scope`, and `queue_position` (1 = next) for a writer, or `read: true` for `read --wait`. Logged when the wait starts, every 10 s while it lasts (with `waited`, in seconds; the first event may carry `waited` under a second, and the log still calls it queued), and when it ends, with `outcome`: `in`, `timeout` or `left` (interrupted) |
| `release` | P2 | Edit lock released | `lease`, `scope` |
| `expire` | P2 | Edit lock expired; Edit lock hit its limit | `lease`, `scope`, and `limit: true` if the 30-minute hold limit ended it; recorded under the holder's agent and session, by whichever process noticed |
| `set-props` | P2 | Properties set | `hash`, `line`, `props` (what was set; `null` removed a key), `review` |
| `create`, `draft` | P2 | Note created; Draft created | `hash`, `id`, `type`, `review`; with `--shared-name`, when other notes have the name: `shared_name: true`, `rewritten` (other notes whose links were qualified with their full path), `links` (how many), and `own_links` when links in the new note's own text were qualified |
| `write` | P2 | Revision saved | `hash`, `line` (first line of the new text), `review` |
| `rename` | P2 | Note renamed; Rename stopped partway | `hash`, `renamed_from`, `rewritten` (other notes whose links changed), `links` (how many it planned to change), `review`; `shared_name: true` when other notes have the new name (`--shared-name`); `stopped_partway: true` when a rewrite failed after the move: `rewritten` then lists only the notes written before it, and a `refused` event follows |
| `migration` | P2 | Note migrated | `hash` (new), `migration` (`note-ids` or `block-ids`), `plan` (the approved dry run's hash), `changes` (how many in this note), `review` (`false`). One per note changed, by `prae migrate --apply` ([CLI](cli.md#migrations)) |
| `external_change` | P2 | Changed outside; Changed by git; Deleted outside | `hash` (new; `null` with `deleted: true` when the file is gone), `source` (`watcher`; `write` when a write through Praetorium found the edit first, under the vault lock, and records it just before its own version; `git` from slice 2e). Recorded under agent `external`, role `watcher`, by the engine's file watcher or by that write, when a note's file doesn't hold what Praetorium last knew of it (its last stored version, its last `external_change`, or its move away by a rename, whichever is newest): an edit in Obsidian, a new note, a deleted or renamed one, a git pull, or one made while the engine was down (reported at start, once, for notes the history knows). Each change is reported once; going back to an earlier text is a change too. One exception: a note Praetorium has no record of at all, edited outside and then written through Praetorium before the watcher looks (about a second), keeps the outside text as that write's `baseline` version, with no event. Writes through Praetorium never produce one |
| `conflict` | P2 | Sync conflict | `source: git`, `files` (the conflicting paths), `local` and `remote` (the two commits, 12 characters), `aborted` (whether the vault was left with no merge in progress; it always should be: the conflict is usually
found before merging). A pull's merge conflicted and git sync halted until it is merged by hand ([git sync](sync.md)). Recorded under the reserved agent `praetorium`, role `sync`. (A write refused because the note changed since it was read is a `refused` event, not a conflict) |
| `sync` | P2 | Git sync: Changes committed, pushed or pulled; Sync resumed; Push rejected; Git … failed | `action` (`commit`, `push`, `pull` or `resume`), `outcome` (`ok`, `rejected` for a push the remote refused, or `error`), and `commit` (12 characters), `files` and `events` (the range it covers) for a commit, `remote` and `branch` for a push, `commit`, `remote` and `notes` (how many it changed) for a pull, `how` (`merged` or `forced`) and `remote` for a resume, `error` (credentials masked) for a failure. Recorded under the reserved agent `praetorium`, role `sync` ([git sync](sync.md)) |

Writes carry their text, and searches their query and results, so one session's events replay what an agent
looked for and what it decided. The Logs screen shows them, and the retrieval eval and any future curator model
(see `docs/research/scale-and-small-models.md`) are built from them.

## Streaming
`GET /events` with `Accept: text/event-stream` is a server-sent event stream (`src/praetorium/server.py`,
`src/praetorium/stream.py`). It takes the listing's `agent`, `note` and `kind` filters (`kind` comma-separated, as
in the listing; Task 3g), applied to what it replays and to what it sends live. `until` and `before` belong to the
listing alone: a stream given either answers `400 usage`.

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

`GET /agents` applies this rule (`src/praetorium/api.py`, `presence`). Reads made through a browser sign-in aren't
logged at all ([HTTP API](http-api.md), "Signing in from a browser"), so the hub's own reads never count.

## The live graph (UI rules)
The hub's live graph (`ui/src/graph/`) reads the stream with these rules:
- **Rings:** each note an agent is on, by the presence rule above, gets one ring in the strongest state of the agents
  on it (`editing` over `waiting` over `reading`) and a count when there are several. The ring fades over a second
  once the last of them goes idle (`presence.ts`). Each state differs by more than its color: reading is one solid
  ring, editing a double one, waiting a dashed one with an hourglass. Praetorium's own names (`external`,
  `praetorium`, `hub`) aren't agents at work: an outside edit, a git sync or the hub watching rings no note, walks no
  link and isn't listed in the side panel.
- **Walks:** an agent that reads or writes one note and then, within 20 seconds and in the same session, a note it
  links to or that links to it (a `read`, a write or a `rename`; not a `lease`), has walked that link: it pulses
  once, in the agent's color (`presence.ts`).
- **Refresh:** a write (`append`, `supersede`, `set-props`, `create`, `draft`, `write`, `migration`), a `rename` or
  an `external_change` asks for `GET /graph` again once the stream has been quiet for a second, and at most five
  seconds after the first such event, so a burst of writes is one request. Never while a layout is running or
  another request is out: the request waits for it. The answer is merged into the graph on screen; notes keep their
  places (`refresh.ts`), and only notes and links that changed are written. A note's place is kept by its id, so a
  rename keeps it (a note without an id is followed through the `rename` event's `renamed_from`), and so does the
  reader's pick. A change counts as fetched only once its answer comes: a request that fails is tried again, after
  the event stream's own waits (1, 2, 5, 10, then every 30 seconds), and so is a first load that fails. When the
  stream comes back after a drop, the graph is asked for once more, since what changed meanwhile may have no event.
- **Layout:** the first layout places every note when most have no place yet; the frame (graph units to screen)
  follows the notes only while it runs. After that the frame is held, and new notes, however many, settle in a short
  layout in which every other note is held still (`layout.ts`): a note added, moved or removed at the edge doesn't
  rescale the rest of the picture. A new note with no placed neighbour starts on a ring just inside the placed notes'
  extent.

Presence (rings, counts, pulses and the labels of notes agents are on) is drawn over the graph, never into it, so
agents at work cost the same however large the vault is.

The side panel lists the agents at work by the same presence rule. Picking a note focuses the panel on it instead:
the agents on it now (each with its state and the time of its latest event), its lease and queue and its summary
(asked again whenever an event touches the note), and its links each way, each of which picks the note at its other
end. The back button, Escape in the panel, or a click on the graph's background clears the pick. When the pick is
made or cleared from the panel, focus moves with it: to the picked note's heading, and back to the agent that picked
it. Open note (or a double click on the note) opens it in the Notes screen's reading view (Task 3e).

The reader's display settings change what the graph shows, never what the stream says (`view.ts`). They are kept in
the browser, per engine:
- **Filters:** type, status, folder (and the folders below it), tag (and its child tags), links to notes not written
  yet, and notes with no links. A hidden note's links are hidden with it, and so are its rings and pulses. The
  agents list still names it. The picked note always shows.
- **Color groups:** ordered queries; the first that matches colors a note. A query is space-separated terms, all of
  which must match: `type:`, `status:`, `folder:`, `tag:` or `path:` followed by a value, or a bare word looked for in
  the title and path. A leading `-` negates a term, and quotes keep spaces in a value.
- **Local graph:** only the picked note and the notes within 1 to 3 links of it, following links out, links in, or
  both (at least one: neither is taken as both). Links between its neighbours can be left out.
- **Freshness:** a note whose `updated` date is more than 180 days old is tinted. A note with no date isn't judged,
  nor is one whose date is in any shape but `YYYY-MM-DD` (alone, or followed by `T` or a space and a time), so every
  browser tints the same notes.
