# HTTP API

The engine `praetoriumd` serves JSON over HTTP on localhost and the tailnet address. The CLI, the MCP server and
the UI all use this API. Implemented in slice 2d (`src/praetorium/server.py`); what is not built yet is marked
below. Every response body is the same payload the CLI prints with `--json` for the matching command.

## Running it
```
praetoriumd token new --label "legion hub"     # prints a token once; store it as the clients' PRAETORIUM_TOKEN
praetoriumd token list                         # id, created, label (never the token)
praetoriumd token revoke <id-or-label>         # refused at once, no restart
praetoriumd serve --vault PATH [--listen HOST[:PORT]]... [--port 7341] [--quiet]
                  [--git-sync [--pull-every 60] [--commit-every 300]]
praetoriumd sync status --vault PATH          # git sync: the repository, a halt, the last commit and push
praetoriumd sync resume --vault PATH          # lift a halt after a conflict (see git sync)
```
- **Stopping:** Ctrl+C, Ctrl+Break (Windows) or SIGTERM (a service manager's stop) stops the engine cleanly: it stops
  accepting, answers every waiting request `503 cancelled`, ends event streams, finishes the requests already taken,
  makes git sync's last commit and push (with `--git-sync`; the push gets 20 s, and the engine waits up to 60 s for
  both), closes its databases and exits 0.
- **Git sync** (`--git-sync`, off by default): the engine commits, pushes and pulls the vault's git repository on
  timers, pulling every `--pull-every` seconds (default 60) and committing every `--commit-every` (default 300;
  both 5 to 86400). It checks the repository first and refuses to start if it isn't fit for sync, saying why.
  See [git sync](sync.md).
- **Listening:** loopback (`127.0.0.1`, `::1`, `localhost`) and the address ranges Tailscale uses
  (`100.64.0.0/10`, `fd7a:115c:a1e0::/48`; this machine's are in `tailscale ip`) only. Anything else, wildcards
  included, is refused at start. `--listen` repeats; the default is `127.0.0.1:7341`. The check is by range only:
  `100.64.0.0/10` is also the carrier-grade NAT range, so an address in it on another interface (some ISPs and
  mobile hotspots hand them out) passes too. Listen only on the address `tailscale ip` prints.
- **Tokens:** a file outside the vault, one line per token holding its SHA-256, creation time and label; the token
  itself is never stored. Location: `--token-file`, else `$PRAETORIUM_TOKEN_FILE`, else `%APPDATA%\praetorium\tokens`
  (Windows) or `$XDG_CONFIG_HOME/praetorium/tokens` (`~/.config/praetorium/tokens`), owner-only on POSIX, as is
  its folder when `praetoriumd` creates it (an existing folder keeps its mode). The engine re-reads it when it
  changes. To rotate: `token new`, move the clients over, `token revoke` the old one. `revoke` takes a token's id
  (8 characters, or more of its digest) or its label, and refuses one that names several tokens.
- **Limits** (in code):
  - 64 connections served at once, `503 busy` beyond that (sent at once; the engine then reads out the request for
    up to 2 s before closing, so the client always receives the answer);
  - at most 16 of them from one tailnet address (`503 busy` beyond). Loopback isn't capped this way: a local fleet
    shares one address, and a local process could stop the engine anyway;
  - a request's line and headers must arrive within 15 s of the engine starting to wait for them (idle keep-alive
    time included), however slowly they trickle in, or the connection is closed. A body must arrive within 10 s, or
    1 s per 16 KB if longer, or the answer is `408`;
  - request bodies up to 1 MB (`413`); identity headers up to 128 printable characters; `wait` up to 600 s.
- **File watcher:** about once a second the engine refreshes its index from the files, so readers see edits
  made outside it (Obsidian, a git pull), and records `external_change` for them (see [events](events.md)). A
  write whose `if_match` predates such an edit is refused with `409`.
- **Threads:** a shared pool of worker threads; each keeps its own index connection. Writes are serialized by the
  vault's OS write lock, as between processes. An event stream or a long `wait` holds one worker for as long
  as it lasts. A waiting request whose client disconnects stops within a poll (0.1 s): it leaves the writers'
  queue and logs its `wait` with `outcome: left`, so it never holds a place nobody will use.
- **Schema:** the engine re-reads `.praetorium/schema.toml` when it changes, as a direct-mode command does, so
  both enforce the same rules without a restart.
- **Log:** one line per request on stderr (`--quiet` turns it off): time, method, path without its query string,
  status and agent. A lease token in a path is shown as its 12-character `lease` digest; bearer tokens and headers
  are never logged.

## Conventions
- **Auth:** `Authorization: Bearer <PRAETORIUM_TOKEN>` on every request, or `401 unauthorized`. The token is
  checked before the body is read: without one, a body up to 64 KB is read and discarded and a larger one closes
  the connection unread. The UI's cookie exchange comes in Phase 3.
- **Identity:**
  - `X-Praetorium-Agent`, `X-Praetorium-Role` and `X-Praetorium-Session` headers;
  - the CLI fills them from the environment;
  - requests without an agent are recorded as `guest`. Events, versions, leases and queue tickets carry the
    request's identity;
  - values are UTF-8 (the CLI sends them so). A value that isn't valid UTF-8 is taken as Latin-1;
  - the agents `external` and `praetorium` (any letter case) are refused with `400`: outside changes and the
    engine's git sync are recorded under them.
- **Trust:** the bearer token is the trust boundary. Identity headers are self-asserted: any token holder can name
  any agent and session, and so act as that agent, see its lease tokens and renew or release its leases. Leases,
  the holder checks and attribution guard against mistakes between cooperating agents, not against a token holder
  who lies. Give tokens only to software you trust as much as the vault's owner. (Binding a token to the agents it
  may act as is on the Backlog.)
- **Errors:** body `{"error": "<code>", "message": "<how to fix it>", …}`.

  | Status | `error` | When |
  |---|---|---|
  | 400 | `usage` | a bad parameter, body or query (including JSON nested too deep to parse); a missing section or block |
  | 400 | `ambiguous` | the note reference matches several notes (`candidates` lists them) |
  | 401 | `unauthorized` | no token, or one not in the token file |
  | 403 | `forbidden` | `/mcp` only: an `Origin` header naming a page that isn't on this machine or the tailnet ([MCP](mcp.md)) |
  | 404 | `not_found` | no such note, stored version or endpoint |
  | 405 | `method_not_allowed` | the path exists for another method |
  | 408 | `request_timeout` | the body didn't arrive in time (see Limits); the connection is closed |
  | 409 | `refused` | a write refused by the schema, a hash that doesn't match (`if_match`), a lease request refused (bad TTL, over the cap, not the holder, lapsed), a name another note has (P2: `path`, `shared_with`, `links`: [{`note`, `line`, `target`, `dest`, `change`}], where `note` is the note the link is written in and `dest` the note it reaches now; `moved_from` when the note being moved already has the name; see [CLI](cli.md#shared-names)) |
  | 411 | `length_required` | a chunked body |
  | 413 | `too_large` | a body over 1 MB |
  | 423 | `lease_held` | someone else holds a lease on the target, or queued first (`holders`, never their tokens; `queued`) |
  | 503 | `busy` | the engine is at its connection or stream limit, or the vault's write lock or database stayed busy; retry (`Retry-After`) |
  | 503 | `cancelled` | a wait was abandoned because the engine is stopping |
  | 504 | `timeout` | a `wait` ran out while the lease was still held (`holders`, `queued`, `waited`) |
  | 500 | `internal` | a bug; the engine's log has the traceback |
- **Notes are addressed** by anything the CLI accepts (`id`, vault path, title or alias), URL-encoded as one path
  segment (`/notes/Knowledge%2FSQLite.md`), or with `path=` (`/notes?path=Knowledge/SQLite.md`), which wins.
- **Flags** in query strings are `1` or `0` (a bare `?all` is `1`).
- **Remote MCP** (slice 2e): `POST /mcp` speaks MCP's streamable HTTP transport, with the same auth, identity
  headers and limits as the rest of the API (a tool's `limit`, `hops` and `budget` have the routes' bounds). Its tools mirror the CLI (`search`, `read`, `neighbors`, `backlinks`,
  `append`, `supersede`, …) and run the same operations. Agents on other machines connect with just this URL and a
  token. The tools, protocol versions and HTTP rules are in [MCP](mcp.md).

## Reading
| Method and path | Query | Returns |
|---|---|---|
| `GET /search` | `q`, `unit` (`bullet`, `section`, `note`), `limit` (1–200, default 8; with `recall`, the vault's), `budget`, `all`, `recall` (P2: `q` is a message; the bullets to attach, or none, as `prae search --recall`) | `{results: [{unit, note, section, line, block, score, tokens, text}], tokens}`; with `recall`, each result also has `strength` |
| `GET /notes/{note}` | `tier` (`summary`, `section`, `full`), `section`, `block`, `wait` (seconds) | the note slice as `prae read --json` gives it: `tier` (which read it was), `hash` (and `section_hash` for a section) and `lease`, someone else's lease on what was read, else `null` |
| `GET /notes/{note}/neighbors` | `hops` (1–5), `in`, `out`, `limit` | `{note, neighbors: [...]}` |
| `GET /notes/{note}/backlinks` | `unlinked` | `{note, linked: [...], unlinked: [...]}` |
| `GET /graph` | `local` (a note), `hops` | `{nodes: [{path, id, title, type, status, tokens}], edges: [{src, dest, target, links}]}`; unresolved targets are nodes with `path: null` and `target`, and their edges have `dest: null`; `links` counts the links one edge stands for |
| `GET /agents` | | `{agents: [{agent, role, session, state, kind, note, section, ts}]}`: agents seen in the last hour, newest first; `state` follows the presence rule in [events](events.md). Profiles (avatar, color, reports-to) come in Phase 4 |
| `GET /versions/{note}` | `limit` | `{note, versions: [{seq, ts, op, hash, parent, agent, session, review, path}]}` |
| `GET /versions/{note}/{hash}` | | `{note, hash, text}`: the note's text at that version |
| `GET /leases` | `note` | `{leases: [...], waiting: [...]}`; a lease's `token` appears only for its holder |
| `GET /sync` | | `{enabled: false}` without `--git-sync`; else `{enabled: true, branch, remote, upstream, pull_every, commit_every, halted, last_commit, last_push, last}`: `halted` is `null` or the conflict sync is halted on (`files`, `remote`, `local`, `since`), and `last` holds the latest `outcome` and `ts` of each of `pull`, `commit` and `push` ([git sync](sync.md)) |
| `GET /events` | `agent`, `note`, `kind`, `since` (ISO time), `limit` | `{events: [...]}`, newest first, each with its `seq`. With `Accept: text/event-stream`, a live stream instead, filtered by `agent` and `note`, resumable with `Last-Event-ID` (or `last_id=<seq>` in the query, for clients that can't set headers) or `since` (see [events](events.md), "Streaming") |

## Writing
Writes that take `if_match` refuse with `409` when the note's hash differs, and every write returns the new `hash`.

| Method and path | Body | Notes |
|---|---|---|
| `POST /ops/append` | `note`, `section`, `text`, `if_match`, `wait` | takes and drops its own lease; the response's `block` is the new bullet's block ID (P2) |
| `POST /ops/supersede` | `note`, `match`, `text`, `if_match`, `wait` | same; `block` instead of `match` is not supported yet (`400`) |
| `POST /ops/set-props` | `note`, `props` (`{key: string, [strings] or null}`), `if_match`, `wait` | edits only the changed frontmatter lines; `null` removes a key |
| `POST /ops/replace-section` | `note`, `section`, `body`, `lease`, `if_match` | needs a lease covering the section and `if_match`: the `section_hash` (or the note's hash); flagged for review |
| `POST /ops/create` | `type`, `title`, `props`, `body`, `folder`, `shared_name` | `201`; schema-checked; adds an `id`. A name another note has is refused (`409`) unless `shared_name` is `true`; then the response adds `shared_with`, `rewritten` and `links`, and `own_links` when links in the new note's own text were qualified ([shared names](cli.md#shared-names)) |
| `POST /ops/rename` | `note`, `path`, `wait`, `shared_name` | rewrites every link; leases all affected notes; returns `{old, new, hash, rewritten, links}`, plus `shared_with` when `shared_name` let it take a name other notes have |
| `POST /ops/draft` | `type`, `title`, `props`, `body`, `shared_name` | `201`; written under `Inbox/drafts/`; a shared name as for `create` |
| `POST /leases` | `note`, `section` or `block`, `ttl`, `wait` (seconds) | `201` `{token, lease, scope, expires, …}`; `423` if held (its body names the holders, never their tokens), `504` if `wait` ran out |
| `POST /leases/{token}/renew` | `ttl` | only the lease's holder (same agent and session), else `409`; never past 30 minutes after the lease was taken (`limit: true` when that capped it) |
| `DELETE /leases/{token}` | | only the lease's holder, else `409` |
