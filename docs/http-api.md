# HTTP API

The engine `praetoriumd` serves JSON over HTTP on localhost and the tailnet address. The CLI, the MCP server and
the UI all use this API. Implemented in slice 2d (`src/praetorium/server.py`); what is not built yet is marked
below. Every response body is the same payload the CLI prints with `--json` for the matching command.

## Running it
```
praetoriumd token new --label "legion hub"     # prints a token once; store it as the clients' PRAETORIUM_TOKEN
praetoriumd token list                         # id, created, label (never the token)
praetoriumd token revoke <id-or-label>         # refused at once, no restart
praetoriumd serve --vault PATH [--listen HOST[:PORT]]... [--port 7341] [--quiet] [--log-file PATH]
                  [--git-sync [--pull-every 60] [--commit-every 300]] [--link NAME=TEMPLATE]...
praetoriumd stop --vault PATH [--wait 90]     # stop the engine serving PATH cleanly, and wait for it
praetoriumd autostart install|remove|status [--name Praetorium] [--user ACCOUNT] [--logon password|interactive]
                  [--watchdog 5] [--no-start] [serve's options]   # Windows: start the engine at boot
praetoriumd sync status --vault PATH          # git sync: the repository, a halt, the last commit and push
praetoriumd sync resume --vault PATH          # lift a halt after a conflict (see git sync)
```
- **Stopping:** Ctrl+C, Ctrl+Break (Windows), SIGTERM (a service manager's stop) or `praetoriumd stop` stops the
  engine cleanly: it stops accepting, answers every waiting request `503 cancelled`, ends event streams, finishes the
  requests already taken (and closes kept-alive connections waiting for their next one, so an open hub page doesn't
  hold it up), makes git sync's last commit and push (with `--git-sync`; the push gets 20 s, and the
  engine waits up to 60 s for both), closes its databases and exits 0.
  - `praetoriumd stop` writes a stop request in the vault's `.praetorium/` folder. The engine looks for it every
    0.5 s, and `stop` waits (`--wait`, default 90 s) until the engine has let the vault go. It then prints the
    engine's process id and addresses, and with git sync its last commit and push; exit 0. No engine running: it
    says so, exit 0. Still running after the wait: exit 1 (the engine carries on stopping by itself). `--wait 0`
    only asks: it says the request is made and exits 0.
  - Who may stop an engine is whoever may write its vault's `.praetorium/` folder; `stop` refuses with a message
    when the account can't, at whichever step its access fails. A request left over from before is removed when an
    engine starts, so it never stops the next one.
  - When the engine creates `.praetorium/`, it is owner-only, as the token folder below: whoever writes it can stop
    the engine and read its history. One that exists already is left as it is, and `serve` warns at start when
    accounts other than yours (and SYSTEM and Administrators) may write it.
  - This is the clean stop for an engine run by Windows Task Scheduler: the task's own End (`Stop-ScheduledTask`,
    `schtasks /End`) kills the process without a signal. Nothing written is lost then (the files are on disk, and
    git sync's first commit after the next start takes them), but until then they aren't pushed. A Windows
    shutdown or reboot does the same.
- **Autostart (Windows):** `autostart install` checks its options as `serve` would, then registers a Task Scheduler
  task that runs `python -m praetorium.server … serve …` with this Python and absolute paths, and starts it (unless
  `--no-start`):
  - at boot, signed in or not, as your account with your Windows password, which `schtasks` asks for and Task
    Scheduler stores (`--logon password`, the default); or, with `--logon interactive`, at your sign-in and only
    while you are signed in, with no password;
  - and every `--watchdog` minutes (1 to 60, default 5), which starts the engine only if it isn't running. Task
    Scheduler's "restart on failure" doesn't restart a program that exits with an error, so the watchdog is what
    brings back an engine that stopped or crashed;
  - with no time limit, on battery too, at normal priority, logging to `--log-file` (default
    `%LOCALAPPDATA%\praetorium\engine.log`).

  It warns when this Python is in uv's cache (a `uvx` run), which `uv cache clean` deletes. With
  `--logon interactive` the engine runs in a console window on your desktop, and closing that window kills it
  outright, as the task's End does.

  `autostart status` shows the registered task (account, triggers, command) and whether an engine serves its vault;
  `autostart remove` deletes the task, leaving a running engine to `praetoriumd stop`. While the task is enabled,
  the watchdog restarts a stopped engine: to keep it stopped, `schtasks /Change /TN Praetorium /DISABLE` first (from
  an elevated prompt, if the task was registered from one: an ordinary prompt is refused). On
  macOS and Linux `autostart` refuses; run `serve` under launchd or systemd. The hub's whole setup is in
  [the hub on Windows](windows-hub.md).
- **One engine per vault:** the engine holds an OS lock on `.praetorium/engine.lock` while it serves, and a second
  engine on the same vault is refused, naming the first (from `.praetorium/engine.json`: process id, start time,
  addresses). The lock dies with the process, so an engine that crashed never blocks the next. `stop` and
  `autostart status` test the lock by taking it for a moment, so a starting engine retries it for 1 s before it
  refuses. `engine.json` is only for messages: a write of it that fails is logged and the engine carries on.
- **Git sync** (`--git-sync`, off by default): the engine commits, pushes and pulls the vault's git repository on
  timers, pulling every `--pull-every` seconds (default 60) and committing every `--commit-every` (default 300;
  both 5 to 86400). It checks the repository first and refuses to start if it isn't fit for sync, saying why.
  See [git sync](sync.md).
- **Link-outs** (`--link NAME=TEMPLATE`, repeatable; Task 3g, `src/praetorium/linkouts.py`): URL templates the hub's
  activity log links each event out to, such as legion's run record for its session or a Grafana dashboard around
  its time: `--link run=https://hub:8080/runs/{session} --link "grafana=http://127.0.0.1:3000/d/legion?from={from}&to={to}"`.
  `GET /health` serves them as `links`, in the order given; `autostart install` passes them on.
  - **Placeholders**, filled in by the hub for each event, every value URL-encoded: `{agent}`, `{role}`,
    `{session}`, `{note}` (the vault path, empty for a vault-wide event), `{seq}`, `{ts}` (its ISO time), and `{from}`
    and `{to}`, Unix milliseconds five minutes before and after it. `{{` and `}}` are literal braces. A value of `.`
    or `..` that would stand alone as a path segment leaves that link out for the event: the browser would resolve
    it to another path on the host, and no encoding stops that.
  - **Checked at start**, else the engine refuses to start (exit 1) saying why: a name is lower-case letters, digits
    and hyphens, starting with a letter, at most 32, given once; a template is an `http://` or `https://` URL with a
    host, at most 2000 characters, without spaces or control characters; only the placeholders above, bare (no
    format or conversion), and never in the scheme or host, so an event's fields can't change which site a link
    goes to. At most 8 links.
- **Listening:** loopback (`127.0.0.1`, `::1`, `localhost`) and the address ranges Tailscale uses
  (`100.64.0.0/10`, `fd7a:115c:a1e0::/48`; this machine's are in `tailscale ip`) only. Anything else, wildcards
  included, is refused at start. `--listen` repeats; the default is `127.0.0.1:7341`. The check is by range only:
  `100.64.0.0/10` is also the carrier-grade NAT range, so an address in it on another interface (some ISPs and
  mobile hotspots hand them out) passes too. Listen only on the address `tailscale ip` prints.
  - **An address that comes up late:** one this machine doesn't have yet (the tailnet's, when the engine starts at
    boot before Tailscale is up) doesn't stop the engine. It serves its other addresses at once, says which it is
    waiting for, and tries each again every 2 s until it binds, then logs `now listening on …`. Any other bind
    error (the port taken, say) fails at start; one that turns up while retrying is logged once and tried again.
    These lines go to standard error even with `--quiet`. `GET /health` lists the addresses `listening` and
    `waiting`.
- **Tokens:** a file outside the vault, one line per token holding its SHA-256, creation time and label; the token
  itself is never stored. Location: `--token-file`, else `$PRAETORIUM_TOKEN_FILE`, else `%APPDATA%\praetorium\tokens`
  (Windows) or `$XDG_CONFIG_HOME/praetorium/tokens` (`~/.config/praetorium/tokens`). The file is owner-only on
  POSIX, and so is its folder when `praetoriumd` creates it, on Windows too: an ACL with inheritance removed that
  grants this account and SYSTEM only, so the token file made inside inherits it. The folder is made under a
  temporary name and renamed into place once restricted, so a restriction that fails leaves no folder behind.
  An existing folder is never changed, but `token new` and `serve` warn when accounts other than yours (and SYSTEM
  and Administrators) may write it, and print the command that restricts it: whoever can write the file can add a
  token of their own. The engine re-reads the file when it changes. To rotate:
  `token new`, move the clients over, `token revoke` the old one. `revoke` takes a token's id (8 characters, or more
  of its digest) or its label, and refuses one that names several tokens.
- **Limits** (in code):
  - 64 connections served at once, `503 busy` beyond that (sent at once; the engine then reads out the request for
    up to 2 s before closing, so the client always receives the answer);
  - up to 128 connections per listen address wait to be accepted while the engine is busy accepting others, so a
    burst (many agents' hooks firing at once) waits briefly rather than being refused. Beyond that the operating
    system turns new connections away (Windows refuses them; Linux drops them, so the client retries) (#51);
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
  - `--log-file PATH` sends everything `serve` says (start lines, the request log, git sync, an error at start, a
    traceback) to that file instead, for an engine nobody watches (a scheduled task). Past 10 MB it becomes
    `PATH.1`, replacing the previous one, so the log holds about 20 MB at most. A folder it creates is owner-only,
    like the token folder. A write that fails is dropped and a rotation Windows refuses (a viewer holding the file)
    is tried again 1 MB later: the log never stops the engine. If the file can't be opened at all, `serve` says so
    on the console and exits 1. A log file inside the vault is refused (`serve` and `autostart install`), except
    under `.praetorium/`, since git sync would commit and push it with every batch.

## Conventions
- **Auth:** `Authorization: Bearer <PRAETORIUM_TOKEN>` on every request but the UI's files and `/session`
  (below), or `401 unauthorized`. The token is checked before the body is read: without one, a body up to 64 KB
  is read and discarded and a larger one closes the connection unread. A browser signs in once instead and gets a
  cookie that opens reads and the event stream only (below). When an `Authorization` header is sent, it alone
  decides: a wrong token isn't rescued by a cookie.
- **The hub UI** (Task 3a): the engine serves the built UI at `/app/`, from `src/praetorium/ui_dist/` in the
  installed package (built from `ui/` and committed, so an install needs no Node). The API keeps its paths.
  - `GET /` and `GET /app` redirect (`302`) to `/app/`.
  - `GET /app/<path>` is the file at that path, else the page (`index.html`), whose router shows the screen the path
    names (`/app/notes/Knowledge/SQLite.md`). A missing file under `/app/assets/` is `404`, never the page.
  - No credential is needed: the files hold no vault data, and the page signs in before it reads anything.
  - GET, and HEAD (the same answer without its body); `405` otherwise. A segment that is `.` or `..`, starts with `.`, or holds `/`, `\`, `:` or NUL
    (encoded or not) is `404`, and so is anything that resolves outside the folder (a link or junction).
  - `Content-Type` comes from a fixed table by extension (the Windows registry can map `.js` wrongly); unknown
    types are `application/octet-stream`. Every file has `X-Content-Type-Options: nosniff` and
    `Referrer-Policy: no-referrer`.
  - **Caching:** files under `/app/assets/` (named by their content hash) are
    `Cache-Control: public, max-age=31536000, immutable`; everything else, the page included, is `no-cache`.
  - **The page** carries `X-Frame-Options: DENY` and a `Content-Security-Policy` that lets it load only what the
    engine serves: `default-src 'self'`, scripts from the engine only, inline styles allowed, images from the
    engine, `data:` and `blob:`, workers from the engine and `blob:`, no framing, no plugins. So the reading view
    (Task 3e) shows a note's image on the web (`![alt](https://…)`) as a link to it, `Image: alt ↗`, opened in a
    new tab: loading it would tell the image's host who reads the note, and when.
  - Without a build (no `index.html`), `/app/` is `404` saying so.
  - **`?theme=<id>`** on a page address (Task 3d) shows that color preset for the visit: `synapse` (the default),
    `grey-matter` or `brainbow`, any letter case; anything else is the default. The page reads it; the engine
    ignores it, and nothing is saved (Settings › Appearance, Task 3l, will save a choice).
  - **Notes** (Task 3e): `/app/notes/<path>` opens a note in the reading view, each path segment percent-encoded
    (`/app/notes/Knowledge/SQLite%20engine.md`). The hash names a place in it, percent-encoded as a whole: a heading
    (`#Gotchas`), a heading path through its sections as in a wikilink (`Git#Gotchas`, written `#Git%23Gotchas`), or a
    block (`#%5Eblock-id`, or `#^block-id` as typed). The note's file name is shown as its title; a first `#` heading
    that only repeats it (named exactly the same) is hidden, and a jump to it goes to the title (owner decision
    2026-12-13). A ```` ```mermaid ```` block is drawn as a diagram, its code kept for Copy and shown with a line
    saying why when it can't be drawn (owner decision 2026-12-13). It is loaded only when a note on screen has a
    diagram. Mermaid runs in its strict mode (no scripts, links that run code or click handlers), and more is shut
    than that, so this holds without the policy above too: labels are text (no HTML, no form, no image), nothing in
    a diagram names a file outside it, its only links are to the web (opened in a new tab without a referrer; any
    other link is its text), and a diagram's own settings (front matter, `%%{init}%%`) can't change any of it, nor
    the theme, its CSS or fonts. So diagrams draw in the hub's colours. They are laid out by dagre: the ELK layout
    (`layout: elk`) isn't included, for its licence.
    `/app/notes` alone shows the note opened last in this browser
    (local storage, `praetorium.note.v1`). **Ctrl+O** (⌘O on a Mac), or the top bar's button, opens the quick switcher. It
    finds a note by title, alias or path; with nothing typed, it lists the notes opened lately (the last 100, kept
    in this browser's local storage under `praetorium.recent.v1`, never sent to the engine), then the rest, last
    updated first.
  - **Search** (Task 3f): `/app/search?q=<query>` opens the search screen on that query, with `unit=section` or
    `unit=note`, `budget=<tokens>` and `all=1` as `GET /search` takes them (defaults left out:
    `/app/search?q=wal&unit=section&budget=500&all=1`). `/app/search?recall=1&q=<message>` opens the recall
    inspector on a message. The address follows the screen as you type (replacing it, not adding a step to
    history), so a reload or a shared link shows the same search. `/app/search` alone, or the rail, shows the search
    made last in this tab. The screen always asks `GET /search` with `why=1&printed=1`; the hub's own searches are
    never logged.
  - **Activity log** (Task 3g): `/app/activity?agent=<name>&note=<path>&kind=<kinds>&range=<range>` opens the log
    with those filters (each left out when it is the default: all agents, all notes, all kinds, today). `kind` is
    comma-separated, as `GET /events` takes it; `range` is `15m`, `1h`, `today` (since local midnight), `7d` or
    `30d`. The screen asks `GET /events` with the filters and `since` worked out when they are set, 200 events at a
    time (`before` for older ones), and adds events from the stream that pass the same filters at the top. It keeps
    those rows itself, up to 500 (then the oldest go, for "Load older" to bring back), and if the stream brought
    more than the hub's feed kept between two looks, it asks `GET /events` again rather than leave a hole. The
    address follows the filters (replacing it), and the rail goes back to the log as it was left in this tab. The
    detail panel links out through the engine's `--link` templates (see "Link-outs").
  - **Agent pages** (Task 3g): `/app/agents/<name>` (the name percent-encoded as one segment; a name of only `.` or `..`, which the
    browser would resolve as a path, is `/app/agents?name=..` instead) shows an agent's page:
    its profile when it has one of its own (found by name, any letter case), what it is doing now and the edit locks
    it holds or waits for (`GET /leases` without a note), and its latest 10 sessions and 20 edits of the last 30 days (one
    `GET /events?agent=<name>&since=…&limit=1000`, then the stream, kept as the log keeps its rows). When all 1,000
    come back, or new events push the oldest out, the page says its counts start at the oldest event it has, since
    older ones of the 30 days are left out. An agent without a profile
    gets a page too, and one whose profile was found by its role is shown so. `/app/agents` is the list; the rail goes back to the page
    left open in this tab.
  - **A note to pick in the graph** (Task 3g): `/app/graph?note=<path>` opens the live graph with that note picked
    (and centred once the graph view shows); the graph then takes `note` out of the address. A path the graph
    doesn't have is ignored.
  - **Loading:** the live graph, the screen the hub opens on, comes with the page; the other screens are fetched the
    first time they open (owner decision 2026-12-14). A screen that can't be fetched (the engine updated under an open
    tab, or the connection dropped) says so in its place with **Reload**, and the rest of the hub stays.
  - **Command palette** (Task 3g): **Ctrl+P** (⌘P on a Mac; the browser's "print" is taken over), or the top bar's
    button, lists the commands that apply now: going to another screen, things to do with what is open (show the
    open note in the graph, its activity; an agent's activity; clear the log's filters), **Show edit locks** (a dialog
    of every lock held and every wait, from `GET /leases` without a note, asked again whenever a lock changes and when
    the soonest one runs out, each with its time left on the engine's clock), and
    one command per note in the vault (`GET /graph`, asked for each time it opens) and per agent known. Typing finds
    them by name, fuzzily (a note by its aliases and path too). The last 100 used are listed first, and win a close
    match (local storage, `praetorium.commands.v1`). One box at a time: the quick switcher, the palette and the
    edit-locks dialog each close the one open, and keep Tab inside themselves; the focus goes back where it was before
    the first of them opened once the last one closes.
- **Signing in from a browser** (Task 3a; `src/praetorium/sessions.py`):

  | Method and path | Body | Returns |
  |---|---|---|
  | `POST /session` | `{token}` (at most 4 KB, else `413`; without a `Content-Length`, `400 usage`) | `201 {signed_in: true, expires}` and the cookie; `401` for a token that isn't valid |
  | `GET /session` | | `{signed_in, expires}` for the request's cookie (`expires` is `null` when not signed in) |
  | `DELETE /session` | | `{signed_in: false, expires: null}`; ends the cookie's session, if any, and clears the cookie |

  - These three need no credential: they are how a browser gets one.
  - **The cookie:** `praetorium_session_<port>`, named for the port the engine listens on: browsers keep cookies by
    host, not port, so engines on one host (the hub's and a test engine, say) each keep their own sign-in. It has
    `Path=/`, `HttpOnly`, `SameSite=Strict`, and `Max-Age` 30 days from sign-in (not renewed by use). It holds a
    random session secret, never the token. Moving the engine to another port signs browsers out.
  - **No `Secure` flag:** the engine serves plain HTTP on loopback and the tailnet, whose WireGuard tunnel encrypts
    it. Over plain HTTP the browser also sends the cookie to **every other web service on the hub's host name**, on
    any port: don't run services you don't trust on that name, since whoever reads their requests could replay the
    secret. HTTPS (`Secure`, the `__Host-` prefix) is the real fix, and is in the Backlog.
  - **What it opens:** `GET` requests (reads, `GET /events` and its stream, `/health`, `/sync`) without an
    `Authorization` header. Writes (`/ops/*`), leases (`POST /leases`, renew, release) and `/mcp` answer `401` to
    it: they need the bearer token. Requests it opens run as the reserved agent `hub` (no role or session),
    whatever identity headers they carry: since its reads aren't logged, it mustn't let a token holder read as an
    agent unseen.
  - **Not logged:** what it reads leaves no event (`read`, `search`, `neighbors`, `backlinks`, and the `wait` of a
    read that waits), so whoever watches from the hub never shows up as an agent reading (Task 3c). Changes are
    logged as ever, an outside edit found meanwhile included; the sign-in can't make any itself
    (`identity.observed`).
  - **Origin:** a request the cookie opens, and `POST`/`DELETE /session`, are refused `403 forbidden` when they
    carry an `Origin` that isn't the request's own `Host` (scheme aside), so pages that send an `Origin` can use or
    change the sign-in only if the engine served them. Browsers send no `Origin` on a plain `GET` from an `<img>` or
    `<script>`; when they send `Sec-Fetch-Site` (to HTTPS and loopback origins), a request the cookie opens is
    refused `403 forbidden` unless it says `same-origin` or `none`. A host name is fine, the hub's tailnet name included: a page on another name that
    resolves to the engine (DNS rebinding) gets no cookie from the browser, and signing in needs the token.
  - **Sessions are stored** next to the token file, in a file named after it with `.sessions` added (`tokens.sessions`
    by default; owner-only like it): one line per session with
    the SHA-256 of its secret, the digest of the token it was signed in with, and its creation and expiry times.
    An engine restart keeps browsers signed in. At most 64 sessions are kept; a new sign-in drops expired and
    revoked ones first, then the oldest. Engines that share a token file share the sessions file. If a file at that
    path isn't a sessions file, the engine leaves it alone, and a sign-in answers `500 internal` saying so.
  - **Ending a session:** signing out ends it at once; so does revoking the token it was signed in with
    (`praetoriumd token revoke`), with no restart. An event stream ends within about a second of its credential
    going (a revoked token, or an ended or expired session), whether it was opened with the cookie or the token.
- **Identity:**
  - `X-Praetorium-Agent`, `X-Praetorium-Role` and `X-Praetorium-Session` headers;
  - the CLI fills them from the environment;
  - requests without an agent are recorded as `guest`. Events, versions, leases and queue tickets carry the
    request's identity;
  - values are UTF-8 (the CLI sends them so). A value that isn't valid UTF-8 is taken as Latin-1;
  - the agents `external`, `praetorium` and `hub` (any letter case) are refused with `400`: outside changes and the
    engine's git sync are recorded under the first two, and the browser sign-in's requests run as `hub`.
- **Trust:** the bearer token is the trust boundary. Identity headers are self-asserted: any token holder can name
  any agent and session, and so act as that agent, see its lease tokens and renew or release its leases. Leases,
  the holder checks and attribution guard against mistakes between cooperating agents, not against a token holder
  who lies. Give tokens only to software you trust as much as the vault's owner. (Binding a token to the agents it
  may act as is on the Backlog.)
- **Errors:** body `{"error": "<code>", "message": "<how to fix it>", …}`.

  | Status | `error` | When |
  |---|---|---|
  | 400 | `usage` | a bad parameter, body or query (including JSON nested too deep to parse); a missing section or block. A search query's bad syntax also gives `position` (1-based, as the message counts) and `length`: the characters to underline |
  | 400 | `ambiguous` | the note reference matches several notes (`candidates` lists them) |
  | 401 | `unauthorized` | no token, or one not in the token file; the sign-in cookie on a write, a lease or `/mcp`; a sign-in with a token that isn't valid |
  | 403 | `forbidden` | `/mcp`: an `Origin` header naming a page that isn't on this machine or the tailnet ([MCP](mcp.md)); a request the sign-in cookie opens, or `POST`/`DELETE /session`, with an `Origin` that isn't the request's `Host` |
  | 404 | `not_found` | no such note, stored version, endpoint or UI file (see the hub UI); a vault file `/files` doesn't serve, whatever the reason (see "Vault files") |
  | 405 | `method_not_allowed` | the path exists for another method, or no path takes the method (`PUT`, `OPTIONS`, …; `HEAD` with the bearer token outside the UI's paths and `/files`: with the sign-in cookie it is `401`, as the cookie opens only reads) |
  | 408 | `request_timeout` | the body didn't arrive in time (see Limits); the connection is closed |
  | 409 | `refused` | a write refused by the schema, a hash that doesn't match (`if_match`), a lease request refused (bad TTL, over the cap, not the holder, lapsed), a name another note has (P2: `path`, `shared_with`, `links`: [{`note`, `line`, `target`, `dest`, `change`}], where `note` is the note the link is written in and `dest` the note it reaches now; `moved_from` when the note being moved already has the name; see [CLI](cli.md#shared-names)) |
  | 411 | `length_required` | a chunked body |
  | 413 | `too_large` | a body over 1 MB; a vault file over 25 MB (`/files`) |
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
| `GET /search` | `q`, `unit` (`bullet`, `section`, `note`), `limit` (1–200, default 8; with `recall`, the vault's), `budget`, `all`, `recall` (P2: `q` is a message; the bullets to attach, or none, as `prae search --recall`), `why` and `printed` (the hub's search screen and recall inspector, Task 3f) | `{results: [{unit, note, section, line, block, score, tokens, text}], tokens}`; with `recall`, each result also has `strength`. With `why`, each also has `match`, why it matched: the fields it matched in, strongest first, each with what matched there, `[{field, words}]`. `field` is `exact_alias` (an alias equal to one of the query's words or phrases, or to all its plain words together, stop words aside as the query drops them; its `words` are the aliases as written), `alias` (query words found in the aliases; when one alias is exact, those it doesn't hold found in the others), `title`, `heading` (the section a bullet or section is in), `summary` (a note's, at `unit=note`), `code` (a word found only in fenced or inline code), `body`, `regex` (`/…/`) and `scope` (`line:`, `block:`, `section:`), each named only for the results it holds for (one side of an `OR` may not), or `filter` (a note listed by its filters alone; `words` are the filters, written plainly: the key lower-case, quotes dropped, as `type:pattern` or `[status:active]`). Other words are the query's own, those not under a `-`, matched by the index's rules (stemming included); with `recall`, the message's search words. With `recall` and `why`, each result also has `words` (the message's words its own text holds) and `checks` (each check of the rule as recall decided it, unrounded: `{words, strength, score}`, each `true`, `false` or `null` when not weighed, as for a paragraph, or `score` before anything was attached), and the answer has `words` (the message's search words, chat words dropped), `rule` (the vault's `[recall]` table: `limit`, `min_words`, `min_strength`, `relative`, `skip_types`) and `near_misses`: the first 8 candidates recall looked at and didn't attach, in BM25 order, each a result with `strength`, `words` and `checks` (`strength` absent and `words` `null` for a paragraph) and a `verdict`: `paragraph` (only list items count), `few_words` (fewer than `min_words`), `weak` (under `min_strength`), `below_best` (under `relative` of the best one's score) `over_limit` (enough were attached) or `over_budget` (the rule attached it, but `budget` cut it from the answer). A paragraph is always `paragraph`; otherwise the verdict is the first reason recall had, in the order it checks: `over_limit`, `below_best`, `few_words`, `weak`. So `checks` may show an `over_limit` or `below_best` candidate failing a later check too. Recall reads on past where it stops to find them; what it attaches is the same. `printed` adds `printed`, the answer as `prae search` prints it (what an agent reading the text gets). Agents' answers (the CLI, MCP) never carry `match`, the recall explanation or `printed` |
| `GET /notes/{note}` | `tier` (`summary`, `section`, `full`), `section`, `block`, `wait` (seconds), `render` | the note slice as `prae read --json` gives it: `tier` (which read it was), `hash` (and `section_hash` for a section) and `lease`, someone else's lease on what was read, else `null`. With `render` (the hub's reading view, Task 3e; any tier), also `properties` (the frontmatter, in file order: strings and string lists, as written), `outline` (as the summary tier gives it, with the same token costs) and `resolved`: each distinct target written anywhere in the note (`[[target#heading\|alias]]`'s `target`; a markdown link's path, URL-decoded; `""` for a link to the note itself) mapped to the vault path it resolves to (a note or an attachment), else `null`. A target resolves the same way wherever it is written in one note, so the map resolves every link in the text, frontmatter included |
| `GET /notes/{note}/neighbors` | `hops` (1–5), `in`, `out`, `limit` | `{note, neighbors: [...]}` |
| `GET /notes/{note}/backlinks` | `unlinked` | `{note, linked: [...], unlinked: [...]}` |
| `GET /graph` | `local` (a note), `hops` | `{nodes: [{path, id, title, type, status, active, tokens, updated, tags, aliases}], edges: [{src, dest, target, links}]}`; `active` is false when the note's status isn't one of the schema's `active_statuses` (a superseded or archived note, which the graph draws dimmer, Task 3h), true otherwise; a note with no status (missing, blank or not text) counts as status `active`, by the rule search uses; `updated` is the note's `updated` property (`null` if it has none), `tags` its tags without `#` (frontmatter first, then inline) and `aliases` its `aliases` property as a list (empty without one; the quick switcher's, Task 3e); unresolved targets are nodes with `path: null` and `target`, and their edges have `dest: null`; `links` counts the links one edge stands for. The answer carries an `ETag` (a hash of its body); a request whose `If-None-Match` names it gets `304` with no body. It stays `Cache-Control: no-store`, so the browser keeps nothing on disk: the hub keeps its last answer in memory and revalidates it itself |
| `GET /agents` | | `{agents: [{agent, role, session, state, kind, note, section, ts, profile, profile_by}], profiles: [{name, path, role, title, summary, status, active, color, avatar, avatar_version, reports_to}]}`: `agents` are the agents seen in the last hour, newest first, and `state` follows the presence rule in [events](events.md); `profiles` are every agent profile in the vault, seen lately or not (see "Agent profiles") |
| `GET /versions/{note}` | `limit` | `{note, versions: [{seq, ts, op, hash, parent, agent, role, session, review, path, revision}]}`: newest first; `role` is the writer's, so the hub finds its profile as `/agents` does (Task 3e); `revision` is the version's place in the note's whole history, 1 for the first one stored, counted over every version (outside edits and versions from before a rename included), not just the page returned (Task 3g) |
| `GET /versions/{note}/{hash}` | | `{note, hash, text}`: the note's text at that version |
| `GET /leases` | `note` (optional: without it, every note) | `{leases: [...], waiting: [...]}`; a lease's `token` appears only for its holder |
| `GET /health` | | `{version, vault, pid, started, listening, waiting, git_sync, links}`: the engine itself; `vault` is the vault folder's name (the UI's breadcrumb starts with it). `listening` and `waiting` are URLs; `waiting` holds the listen addresses this machine doesn't have yet (see "Listening"). `links` is `[{name, template}]`, the link-out templates given with `--link`, in order (see "Link-outs"; empty without them) |
| `GET /sync` | | `{enabled: false}` without `--git-sync`; else `{enabled: true, branch, remote, upstream, pull_every, commit_every, halted, last_commit, last_push, last}`: `halted` is `null` or the conflict sync is halted on (`files`, `remote`, `local`, `since`), and `last` holds the latest `outcome` and `ts` of each of `pull`, `commit` and `push` ([git sync](sync.md)) |
| `GET /events` | `agent`, `note`, `kind`, `since`, `until`, `before`, `limit` | `{events: [...]}`, newest first, each with its `seq`. `agent` matches in any letter case (folded as Python's `lower()`, so `łukasz` finds `Łukasz`); `kind` is one kind or several, comma-separated (`append,supersede`); `since` (included) and `until` (not included) are ISO times, a time with an offset converted to UTC, one without taken as UTC and a date alone its midnight, anything else `400 usage`; `before` is a `seq` (from 1): only older events, the next page back after the oldest one shown (Task 3g). With `Accept: text/event-stream`, a live stream instead, filtered by `agent`, `note` and `kind` (`until` and `before` are `400 usage` there), resumable with `Last-Event-ID` (or `last_id=<seq>` in the query, for clients that can't set headers) or `since` (see [events](events.md), "Streaming") |

### Agent profiles
A profile is a note with `type: agent`, in any folder (usually `Agents/`; properties in
[schema](schema.md#agent-profiles)).
`GET /agents` gives each one checked, never as written:
- `name` is the note's file name, and `path` its vault path;
- `role`, `title`, `summary` and `status` are the text properties, or `null`;
- `active` is `false` when the profile's status isn't one of the schema's `active_statuses` (a retired profile kept
  in an archive): it is still found by its name, but doesn't count for a role. A profile with no status counts as
  status `active`, as search does (so it is active unless the schema leaves `active` out);
- `color` is `#rgb` or `#rrggbb`, else `null`;
- `avatar` is the vault path of the image the `avatar` property points at (a path or a `[[wikilink]]`, resolved as
  Obsidian resolves links), and only one the engine serves (see "Vault files"); else `null`, and the UI shows an
  initials badge;
- `avatar_version` is that file's version tag (the `ETag` `/files` sends, unquoted), else `null`. The UI adds it to
  the image's URL (`/files/<path>?v=<tag>`; `/files` ignores the query), so a picture replaced on disk is fetched
  again. No event reports an image, so an open page asks `/agents` again once a minute;
- `reports_to` is the name of the profile its link reaches, else `null`.

A seen agent's `profile` names its profile, or is `null`, and `profile_by` says how it was found (`"name"`,
`"role"` or `null`): the profile whose name is the agent's (any letter case, folded as JavaScript's `toLowerCase()`
folds it, so `STRASSE` doesn't find `Straße`), else the one active profile whose `role` is the agent's role. When
several active profiles share that role (two testers, say), a role alone can't tell which agent it is, and `profile`
is `null`. A role match lends the profile to an agent of another name; the UI shows it with the profile's color and
the agent's own initials, marked "matched by role". Two profiles with one name both appear, and an agent's name
finds the one in the type's folder (`Agents/`), then the first by path.

Each call reads the index and resolves every profile's links: cheap at a few dozen profiles, and the UI asks only
after a change (debounced) and once a minute. Don't poll it in a tight loop.

### Vault files
`GET /files/<path>` (Task 3b) serves an image from the vault, for avatars and for images in notes. `<path>` is the
vault path, each segment URL-encoded (`/files/Agents/avatars/finch.png`). The rules are in
`src/praetorium/files.py`:
- **Access:** the same as a read: the bearer token, or the sign-in cookie on a GET or HEAD from the engine's own
  pages.
- **Types:** png, jpg and jpeg, gif, webp, avif and svg, by extension, each with a fixed `Content-Type`.
- **Paths:** every segment must be a plain name: not `.` or `..`, not hidden (starting with `.`, so never
  `.praetorium/`, `.git/` or `.obsidian/`), and without `/`, `\`, `:` or NUL, encoded or not. No folder may be one of
  the schema's `skip_dirs` (`Templates/`), in any letter case. The path must name a file inside the vault as it
  resolves on disk, and the resolved path must pass the same rules, so a link, a junction or a Windows short name
  can't lead out of the vault or into a hidden or skipped folder. Windows drops a trailing dot or space from a
  name and answers to 8.3 short names (`TEMPLA~1`); both resolve to the real name, which is checked. A hard link is
  the same file under a second name, so it is served under the name it has in the vault; making one needs write
  access to the vault's disk, which already reads every file.
- Anything else is `404`, whatever the reason; a file over 25 MB is `413`; methods other than GET and HEAD are `405`.
- **Headers:** `ETag` (from the file's modification time and size; `If-None-Match` gets `304`),
  `Cache-Control: private, no-cache`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`,
  `Cross-Origin-Resource-Policy: same-origin`, and `Content-Security-Policy: default-src 'none'; style-src
  'unsafe-inline'; sandbox` on every file, so an SVG opened on its own can't run its scripts in the hub's origin.

## Writing
Writes that take `if_match` refuse with `409` when the note's hash differs, and every write returns the new `hash`.

| Method and path | Body | Notes |
|---|---|---|
| `POST /ops/append` | `note`, `section`, `text`, `if_match`, `wait` | takes and drops its own lease; the response's `block` is the new bullet's block ID (P2) |
| `POST /ops/supersede` | `note`, `match`, `text`, `if_match`, `wait` | same; `block` instead of `match` is not supported yet (`400`) |
| `POST /ops/set-props` | `note`, `props` (`{key: string, [strings] or null}`), `if_match`, `wait` | edits only the changed frontmatter lines; `null` removes a key |
| `POST /ops/replace-section` | `note`, `section`, `body`, `lease`, `if_match` | needs a lease covering the section and `if_match`: the `section_hash` (or the note's hash); flagged for review |
| `POST /ops/create` | `type`, `title`, `props`, `body`, `folder`, `shared_name` | `201`; schema-checked, property rules included; adds an `id`. A type whose body is fixed (`source`) needs `body` (`409` otherwise), and later `append`, `supersede`, `replace-section` and a `set-props` outside its `editable_props` are refused with `409` ([schema](schema.md#fixed-bodies)). A name another note has is refused (`409`) unless `shared_name` is `true`; then the response adds `shared_with`, `rewritten` and `links`, and `own_links` when links in the new note's own text were qualified ([shared names](cli.md#shared-names)) |
| `POST /ops/rename` | `note`, `path`, `wait`, `shared_name` | rewrites every link; leases all affected notes; returns `{old, new, hash, rewritten, links}`, plus `shared_with` when `shared_name` let it take a name other notes have |
| `POST /ops/draft` | `type`, `title`, `props`, `body`, `shared_name` | `201`; written under `Inbox/drafts/`; a shared name as for `create` |
| `POST /leases` | `note`, `section` or `block`, `ttl`, `wait` (seconds) | `201` `{token, lease, scope, expires, …}`; `423` if held (its body names the holders, never their tokens), `504` if `wait` ran out |
| `POST /leases/{token}/renew` | `ttl` | only the lease's holder (same agent and session), else `409`; never past 30 minutes after the lease was taken (`limit: true` when that capped it) |
| `DELETE /leases/{token}` | | only the lease's holder, else `409` |
