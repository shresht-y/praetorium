# Phase 2d audit: the engine, its HTTP API, event stream, client mode and file watcher

Date: 2026-12-01. Scope: slice 2d, uncommitted in the working tree of `phase-2-engine` on top of `ab38f99`: the new
`api.py`, `client.py`, `identity.py`, `server.py`, `stream.py`, `tokens.py` and `watcher.py`, the changes to
`cli.py`, `errors.py`, `history.py`, `leases.py` and `locks.py`, their tests (`tests/test_{api,client,e2e,server,
stream,watcher}.py`, `conftest.py`, `test_cli.py`), and the specs `docs/http-api.md`, `docs/events.md`,
`docs/cli.md`, README and the 2d slice of PLAN.md (tracked in issue #4, increments 1–9 and the live check). Every
`file:line` refers to that working tree. I copied it to a snapshot outside the repo at the start, and before writing
checked that `src/`, `tests/`, `docs/`, PLAN.md, README and `pyproject.toml` were still identical to the snapshot.

**Method.** Read every new and changed file, the specs and the issue, then formed my own view from the code before
comparing it with the author's increment reports. Ran the gate from the repo root: `ruff check`, `ruff format
--check`, `mypy`, and `pytest --cov -p no:cacheprovider --basetemp <outside>`. The result: **291 passed, 1 skipped,
93.53% coverage, ruff and mypy clean** (120.8 s).

Each CONFIRMED finding was reproduced by a script on a fresh copy of `tests/fixtures/vault` outside the repo, most of
them against a real `Daemon` on an ephemeral port. Mutations were made on the snapshot only, never in the repo, and
the affected test files run against it. The scripts (`p1_impersonate.py` … `p9_deep.py`, `mutate.sh`) are kept
outside the repo. Timings are from this Windows 11 machine, Python 3.13.

**Summary.** 16 findings: **1 high, 5 medium, 10 low**. 11 are CONFIRMED by a reproduction, a mutation or a
simulation. 4 are confirmed by reading the code: L6, L7 and L9, plus the doc mismatches in L10. 1 is SUSPECTED (L8).

What holds, checked rather than taken from the issue:
- **Path safety over HTTP.** `rename` to `../x`, an absolute path or `.praetorium/x`, `create`/`draft` titles or
  folders with `..`, and `GET /notes?path=../tokens` are all refused; nothing is written outside the vault.
- **Tokens.** The file holds SHA-256 digests only, compared in constant time; rotation and revocation take effect
  without a restart; the bearer token is never logged. Lease tokens stay out of `423` bodies, events and other
  agents' listings (as long as the caller's identity is honest: see M3).
- **Binding.** Wildcards, LAN and public addresses are refused at start; the default is `127.0.0.1:7341`.
- **The SSE resume path.** Replay up to `sub.start`, then live events after the client's cursor. The mutation that
  drops the live cursor check fails `test_a_fresh_stream_starts_at_connect_even_if_the_broadcaster_lags`. Dropping the
  `<= sub.start` bound in `_replay` survives, as it should: the cursor check makes that bound redundant, not wrong.
  `seq` can't be reused, since the newest event is never pruned.
- **Abandoned waits.** Making `_client_gone` always return False fails the abandoned-waiter test.
- **The vault lock across threads.** `flock` on POSIX and `msvcrt.locking` on Windows lock per open file, and
  `file_lock` opens a new descriptor each time, so engine threads exclude each other as processes do.
- **No personal paths, names or hosts** in the code, tests or docs of the change set.

The watcher is where 2d fails its spec:
- **The high.** H1: the watcher finds candidates by diffing its own `index.refresh()`, but the index database is
  shared. Any write anywhere in the vault, or any direct-mode CLI command, landing between an outside edit and the
  watcher's next poll refreshes the index first. The watcher then sees nothing, so the edit is never reported.
- **The rest of the watcher.** An outside edit followed by a write to the same note is folded into that write (M1).
  And the watcher thread dies for good on a vault-lock timeout (M2).

Fix first, in this order:
1. H1: give the watcher its own record of what it last saw, instead of relying on `refresh()`'s return.
2. M1: under the write lock, report an outside change before the write lands.
3. M2: keep the watcher alive through any exception.
4. M4 and L1: bound how long an unauthenticated connection can hold a worker, and authorize before reading the body.
5. M5: make `praetoriumd serve` stoppable (Ctrl+C on Windows, SIGTERM on POSIX).
6. M3: decide the trust model for identity headers, and document it at least.
7. L2: tests for the four limits nothing covers.

Severity: **High** = a documented guarantee fails under ordinary use; **Medium** = wrong behaviour in plausible
cases; **Low** = edge cases, gaps between docs and code, test gaps, small costs.

---

## High

### H1. Outside edits go unreported whenever another write or a direct-mode command refreshes the index first. CONFIRMED
`watcher.py:74-76` (`poll` takes its candidates from `self.index.refresh()`); `index.py:326-337` (`refresh` returns
only what *this* call applied after `_catch_up()` loads other connections' commits); the other refreshes of the same
`index.db`: `store.py:222` (every write's `_op`), `store.py:186` (`_finish`), `api.py:155` (`read --wait`),
`index.py:668` (`open_index`, so every direct-mode CLI command).

- **What goes wrong.** The index is one SQLite file shared by the watcher, the 64 workers' `Api`s and every
  direct-mode process.
  - When a worker or a CLI process refreshes first, it applies the outside edit to `index.db`. The watcher's next
    `refresh()` loads that commit through `_catch_up()`, finds files and index in agreement, and returns no path.
  - `_record` is never called for the note, and no `external_change` is written.
  - The trigger is any write to **any** note, not only the edited one. In a fleet that writes often, plus
    the owner's own direct-mode `prae` runs, a good share of outside edits will vanish from the event log, the
    stream and (later) the UI.
  - `docs/events.md:46` promises the opposite: "an edit in Obsidian … Each change is reported once".
- **Evidence** (`p6_steal.py`, `p6b_cli.py`; the watcher and a worker-style `Api` on one vault):

  ```
  outside edit, then an unrelated read            : poll -> ['Home.md']
  outside edit, then an append to Knowledge/SQLite: poll -> []
  outside edit, nothing in between (control)      : poll -> ['Home.md']
  outside edit, then `python -m praetorium search sqlite` (direct mode): poll -> []
  ```
  The file and the index both hold the edit, so readers see it; only its record is lost. The next write to that
  note stores the edited text as an unattributed `baseline` version, but the edit never gets an event.
- **Why the tests pass.** `test_writes_through_praetorium_are_not_external` and the e2e assertion "the running
  file watcher recorded no `external_change`" (`test_e2e.py:99`) check for false positives only. Because of this
  bug the watcher rarely even gets a candidate while writes run, so neither test exercises the lock re-check much.
  No test makes an outside edit while other writes happen.
- **Fix.**
  - Don't trust `refresh()`'s return value for attribution. The watcher keeps its own `seen: dict[path, hash]`,
    filled at `catch_up`. Each poll, after `refresh()` (or `sync()`), it compares `index.meta` (and the paths that
    disappeared) with `seen`, passes every path that differs to `_record`, then updates `seen`. `_record`'s
    under-lock check against `known_contents` stays as it is.
  - Comparing two dicts of a few thousand entries once a second is cheap.
  - Regression test: an outside edit to `Home.md`, then a write to `Knowledge/SQLite.md` through a second `Api`
    before `poll()`, then a direct-mode `prae search` before the next poll. Each edit gets exactly one
    `external_change`.

## Medium

### M1. An outside edit followed by a write to the same note is folded into that write, with no `external_change`. CONFIRMED
`store.py:146-152` (`_locked_note` re-reads the file under the lock and carries on); `history.py:196-203`
(`record_version` stores the unknown previous text as a `baseline` version with an empty agent).

- **What goes wrong.** Outside edit X, then an agent's append W to the same note before the watcher polls (≤ 1 s;
  an agent appending to a note the owner is editing).
  - W re-reads the file, which holds X, and writes X+W.
  - History stores X as an unattributed `baseline` and X+W as W's version.
  - The watcher then finds the file equal to the last stored version, so X is never reported.
  - This is a different path from H1: H1's fix alone doesn't catch it.
- **Evidence** (`p4_fold.py`): after the outside edit and Finch's append, `poll()` returns `[]`, there are no
  `external_change` events, and the owner's text is in the file.
- **Fix.**
  - Under the vault lock the write path already has the note's current hash. In `_locked_note` (or where
    `record_version` decides to store a baseline), compare it with `History.known_contents([path])`.
  - If the hash isn't known, record `external_change` as `external`/`watcher` (`source: "write"` or
    `"watcher"`), before the write's own version and event.
  - This also covers direct-mode writes while the engine is down.
  - Test: an outside edit then `Api.append` on the same note, with no poll between: one `external_change`, then the
    append.

### M2. The watcher thread dies for good on any exception other than `OSError`/`sqlite3.Error`, such as a vault-lock timeout. CONFIRMED
`watcher.py:62-71` (`_run` catches only `OSError` and `sqlite3.Error`, around `catch_up` and around `poll`);
`watcher.py:108` (`vault_lock(self.vault)` raises `LockTimeout`, which is neither); `errors.py:12`.

- **What goes wrong.** If the vault lock stays held past its 10 s timeout, `_record` raises `LockTimeout` and the
  thread exits. A rename that rewrites many files, a slow disk, or a direct-mode process stopped in a debugger or
  with Ctrl+Z while holding the lock can all do it. Any unexpected `ValueError` from parsing has the same effect.
  - Python prints "Exception in thread praetoriumd-watcher" to stderr. The engine keeps serving and never notices.
  - From then on no outside edit is recorded until a restart.
  - Readers stop seeing outside edits too, until some write happens to refresh the index.
- **Evidence** (`p3_watcher_dies.py`, with the watcher's lock wait shortened to 0.3 s and the lock held for 1 s):
  the traceback above, then `watcher thread alive after a lock timeout: False`, and a later outside edit is never
  recorded.
- **Fix.**
  - Catch `Exception` in both places in `_run`, log it with a short traceback through `self.log`, and keep going:
    the next poll retries.
  - Treat `LockTimeout` like a busy database, and leave the candidates for the next poll. With H1's `seen` map they
    aren't lost.
  - Test: make `vault_lock` raise once, and check that the next outside edit is still reported.

### M3. Identity is whatever the headers say: any token holder can act as any agent and session. CONFIRMED
`server.py:620-629` (`_identity` takes `X-Praetorium-Agent/Role/Session` as given); `server.py:644-645`;
`leases.py` (the holder check is agent and session); `docs/http-api.md:36-40` (describes the headers, not their
trust).

- **What goes wrong.** 2c's M1 fix ("tokens shown only to their holder; renew and release only by the holder")
  rests on the caller's identity. In direct mode that identity is the process environment. Over HTTP it is a header
  any token holder may set.
  - `GET /leases` shows every holder's `agent` and `session`.
  - So any agent can repeat them, read the other agent's lease token, then renew, release or write under that
    lease.
  - A "guest" can take leases by naming itself.
  - An agent can record its writes as `external`/`watcher`, the watcher's own identity, and pass them off as
    outside changes.
- **Evidence** (`p1_impersonate.py`, separate identities on one engine):

  ```
  Finch lease 201
  Wren sees: {'agent': 'Finch', 'session': 'task-7/1', 'token': None}
  Wren as Finch sees token: True
  Wren as Finch releases: 200
  ```
- **Fix.** This needs the owner's decision.
  - **Minimum, before commit:** say in `docs/http-api.md` ("Conventions") and PLAN.md that the bearer token is
    the trust boundary and identity headers are self-asserted. Leases and attribution guard against mistakes, not
    against a token holder who lies. Refuse the reserved agent `external` from clients.
  - **Stronger, a Backlog item:** bind tokens to identities. `praetoriumd token new --agent Finch` stores the agent
    with the digest, and the engine rejects a header that disagrees. A token marked `--any-agent` (legion's hub
    token, or a remote MCP bridge) may set any agent. Then the holder check means something remotely.

### M4. Unauthenticated connections can hold every worker indefinitely (slowloris), so legitimate clients get `503`. CONFIRMED
`server.py:551-556` (the slot is taken at accept, before anything is read); `server.py:577` (`timeout =
IDLE_TIMEOUT_S` is a per-`recv` socket timeout, not a deadline for the request); `server.py:48`
(`MAX_CONNECTIONS = 64`).

- **What goes wrong.** Anyone who can reach the port can take all 64 workers, no token needed: any device on the
  tailnet, or any local process. They open 64 connections and send one header byte every 14 s. Each `recv` returns
  before the 15 s timeout, so no connection is ever closed, and every other client gets `503 busy` for as long as
  the trickle lasts.
  - Keep-alive clients that sit idle hold workers too, but those are released after 15 s.
  - `docs/http-api.md:23` says "a kept-alive connection idle for 15 s is closed". A connection that is sending
    slowly is never closed.
- **Evidence** (`p2_slow.py`; the engine with `max_connections=4`, 4 tokenless sockets each sending one byte every
  10 s): a client with a valid token got `503` on all 10 tries over 40 s. The test suite uses the same effect on
  purpose: the `hog` socket in `test_connection_cap_answers_503`.
- **Fix.**
  - A deadline for the request line and headers: say 10 s in total. Override `handle_one_request`, or wrap
    `rfile` so that each `readline` gets the remaining time as its socket timeout. A body gets its own deadline,
    scaled to its size, with a floor.
  - Cap connections per peer address, e.g. 16. Tailnet peers have stable addresses.
  - Optionally, a smaller pool for requests not yet authenticated.
  - Test: trickling connections up to the per-peer cap, while a client with a token (from another address, or
    with the cap set to 1 in the test) still gets `200`. And a connection that trickles headers is closed by the
    deadline.

### M5. `praetoriumd serve` can't be stopped cleanly: Ctrl+C is ignored on Windows, and SIGTERM isn't handled. CONFIRMED (simulated)
`server.py:836-841` (`threading.Event().wait()` with no timeout, then `daemon.stop()` in `finally`).

- **What goes wrong.**
  - **Windows.** On Python 3.11–3.13, a wait on a lock with no timeout isn't interrupted by SIGINT, so Ctrl+C
    does nothing and the engine has to be killed. The project's floor is 3.11 and this machine runs 3.13.
  - **POSIX.** SIGTERM (a systemd `stop`) isn't handled, so the process dies at once.
  - **Either way, `Daemon.stop()` never runs:**
    - waits aren't answered `503 cancelled`;
    - streams aren't closed cleanly;
    - index connections aren't closed;
    - a write in flight can be cut off between its file write and its version. The next start then reports it as
      an outside change.
  - The graceful path that increments 3 and 7 built and tested in-process is unreachable in the real process. The
    e2e test stops the engine with `terminate()`, so it doesn't notice.
- **Evidence.** A `signal.raise_signal(SIGINT)` from another thread, as the console's Ctrl+C handler does, did not
  interrupt `threading.Event().wait()` within 20 s on 3.13.16 (killed by `timeout`). The same signal interrupted
  `while not e.wait(0.5): pass` after 1.0 s.
- **Fix.**
  - Wait in a timed loop: `while not stop.wait(0.5): pass`.
  - Install handlers for SIGTERM (and SIGBREAK on Windows) that set `stop`.
  - Test: start `praetoriumd serve` as a subprocess. Send SIGTERM on POSIX, or `CTRL_BREAK_EVENT` with
    `CREATE_NEW_PROCESS_GROUP` on Windows. Assert exit code 0, "stopping" in stderr, and a waiting client
    answered `503 cancelled`.

## Low

### L1. The body is read and parsed before the token is checked; a deeply nested body gives `500` and a traceback, unauthenticated. CONFIRMED
`server.py:643-644` (`_body()` before `_authorize()`); `server.py:613-615` (only `UnicodeDecodeError` and
`JSONDecodeError` are caught; `RecursionError` falls through to `500`).

- A client without a token makes the engine read up to 1 MB and parse it, or drain up to 8 MB. Errors such as
  `400`, `411` and `413` are answered before `401`.
- `[` × 200,000 with no token returns `500 internal` and writes an 18-line `RecursionError` traceback to the log.
  Repeating it floods the log (`p9_deep.py`).
- **Fix.** Authorize first. On `401`, read at most a small bounded amount of the body, or just close the
  connection. Catch `RecursionError` (and `ValueError`) as `400` "The body must be JSON". Test both.

### L2. Four limits are enforced in code but no test covers them. CONFIRMED (mutation)
Each mutation below left every test in `tests/test_server.py` and `tests/test_stream.py` passing:

| Limit | Mutation | Result |
|---|---|---|
| `IDLE_TIMEOUT_S` (`server.py:577`) | `timeout = None` | 45 passed |
| `HEARTBEAT_S` (`server.py:757-759`) | keep-alive comment never sent | 10 passed |
| `DRAIN_LIMIT` (`server.py:604`) | always drain | 35 passed |
| identity headers printable (`server.py:624`) | `isprintable()` check removed | 35 passed |

- `isprintable` is what keeps control characters (terminal escapes) out of the engine's log lines.
- **Fix.** One test each:
  - an idle connection is closed after the timeout (patch the class attribute down to 0.5 s);
  - a stream with a short heartbeat receives `: keep-alive`;
  - a body over `DRAIN_LIMIT` gets its connection closed without being read;
  - `X-Praetorium-Agent: a\x1bb` gets `400`.

### L3. `test_threads_reuse_their_api` passes without reuse. CONFIRMED (mutation)
`tests/test_server.py:298-301`.

- With `Engine.api()` changed so it never reuses (`api = None` in place of the `getattr`), the test still passes.
  Ten requests make ten `Api`s, and the assertion is `1 <= len(_apis) <= 10`.
- **Fix.** Run the engine with `max_connections=2` and assert `len(_apis) <= 2` after 10 requests. Or count `Api`
  constructions with a monkeypatch.

### L4. Agent names outside Latin-1 fail in client mode but work in direct mode. CONFIRMED
`client.py:64-71` (header values go out as Latin-1 through `http.client`); `server.py:620-629`.

- `PRAETORIUM_AGENT=Łukasz prae search wal`: direct mode exits 0. Client mode exits 1 with "'latin-1' codec can't
  encode character 'Ł'".
- A UTF-8 header from another client (`curl`) arrives decoded as Latin-1, so the name is garbled (mojibake).
- **Fix.** Pick one rule for both modes. Either percent-encode the values in the client and `unquote` them on the
  server, and document it, or refuse non-ASCII identities in both modes with a clear message. Test it.

### L5. Outside edits are reported again after the 30-day event prune. CONFIRMED
`history.py:130-173` (`known_contents` reads `external_change` and `rename` events); `events.py:20-21` and
`history.py:352-355` (events older than 30 days are deleted).

- `known_contents` relies on events, and events are pruned. Take an outside edit that is still the note's newest
  change more than 30 days later: at the next engine start it is reported again. This is increment 8's bug, delayed
  by 30 days.
- **Evidence** (`p8_prune.py`): `first start: ['Knowledge/SQLite.md']`, `restart: []`, then the event is aged and
  pruned, and `restart after the 30-day prune: ['Knowledge/SQLite.md']`.
- **Fix.** Either keep `external_change` and `rename` events out of the prune (they are few), or record what the
  watcher last knew in a small table of its own (`known(path, hash, ts)`) that is never pruned. Test with an aged
  event, as in the probe.

### L6. The engine writes lease tokens to its log. CONFIRMED (by reading)
`server.py:652` and `server.py:662` (`engine.log(f"{method} {url.path} …")`).

- `POST /leases/<token>/renew` and `DELETE /leases/<token>` log the raw lease token.
- Everywhere else, lease tokens appear only to their holder, and events carry a digest (`leases.py:26`,
  `lease_ref`).
- **Fix.** Log the route pattern (`/leases/*/renew`), or put `lease_ref(token)` in place of the segment.

### L7. The engine never reloads the vault's schema. CONFIRMED (by reading)
`api.py:97-100` (each worker's `Api` loads the schema once, with its index, and keeps it); `watcher.py:46-48`.

- In direct mode every command loaded `.praetorium/schema.toml` fresh. The engine keeps the schema it loaded first
  in each worker thread until it restarts.
- So after the owner edits the schema, engine writes and direct-mode writes enforce different rules.
- **Fix.** Reload when the file's mtime or size changes, as `TokenStore` does. Or document "restart the engine
  after changing the schema" in `docs/http-api.md`.

### L8. `select.select` limits the engine to file descriptors below 1024 on POSIX. SUSPECTED
`server.py:501` (`Refuser._run`) and `server.py:685-688` (`_client_gone`).

- On Linux, `select()` raises `ValueError` for any descriptor of 1024 or more. That would need a raised
  `ulimit -n`, many workers and lingering sockets.
  - `_client_gone` turns `ValueError` into True, so every wait would end at once as `left` / `503 cancelled`.
  - The refuser thread has no exception guard, so it would die. Every refused socket after that stays open until
    the `MAX_LINGERING` cap is reached.
- Not reproduced; Windows (`FD_SETSIZE` 512, above `MAX_LINGERING` 256) isn't affected.
- **Fix.** Use `selectors.DefaultSelector` in the refuser, and `select.poll` (or a zero-timeout
  `socket.recv(MSG_PEEK)` on a non-blocking duplicate) in `_client_gone`. Guard `Refuser._run` as in M2.

### L9. Token file management edges. CONFIRMED (by reading)
`tokens.py:97-98`; `tokens.py:117`.

- `_write` makes the parent directory of a user-chosen `--token-file` or `PRAETORIUM_TOKEN_FILE` mode 0700. With
  `PRAETORIUM_TOKEN_FILE=~/praetorium-tokens`, that is the user's home directory, or a shared `/etc/praetorium`.
  Create our own directory owner-only, but don't change one that already exists.
- `revoke` with a 4-character prefix revokes every token that starts with it, and does so silently apart from the
  printed list. Refuse a prefix that matches more than one token, or ask for at least the 8-character id.

### L10. Docs that disagree with the code
- `docs/events.md:46` says every outside change is reported once and that writes through Praetorium never hide one.
  H1 and M1 show otherwise. Correct it once those are fixed.
- `docs/http-api.md:23`: "a kept-alive connection idle for 15 s is closed". It is a per-read timeout, so a
  connection that trickles data is never closed (M4).
- `server.py:696` accepts a `last_id` query parameter as well as the `Last-Event-ID` header. Neither
  `docs/http-api.md` nor `docs/events.md` ("Streaming") mentions it. Document it or remove it.
- `docs/http-api.md:14-16` calls `100.64.0.0/10` "Tailscale addresses". The check is by address range only, and
  that range is also carrier-grade NAT. Binding to a CGNAT address on a non-Tailscale interface passes. Say so, or
  check that the address belongs to the `tailscale` interface (PHASE0-style, confirmed on a real host).
- `docs/http-api.md` has CRLF line endings in the working copy (git warns on `git diff`), unlike the other docs.

---

## Verdict

**Not ready to commit.** The HTTP surface, the token store, the client mode with its fallback rules, the SSE stream
and the lease and lock plumbing for threads are sound. The gate is green, and path traversal, binding and
lease-token exposure hold up when probed. But the watcher, the part the live check leaned on, misses outside edits
under ordinary fleet load. It can also stop for good without anyone noticing, and the engine can't be stopped
cleanly.

Must change first:
1. **H1**: track the watcher's own view of the files, with the regression test described above.
2. **M1**: report an unknown current text under the write lock before writing over it.
3. **M2**: keep the watcher (and the refuser) alive through any exception, with a test.
4. **M4 + L1**: a deadline for the request line and headers, a per-peer connection cap, and authorization before
   the body, with tests.
5. **M5**: an interruptible wait plus SIGTERM/SIGBREAK handling, with a subprocess test.
6. **M3**: at least document that identity headers are self-asserted and the token is the trust boundary, and
   refuse the reserved `external` agent from clients. Binding tokens to agents can go to the Backlog, by the
   owner's decision.
7. **L2**: tests for the four uncovered limits, as the project's rule requires.

L3–L10 can land with these fixes or go to the Backlog with the owner's agreement. Re-run the live-check step "owner
edits in Obsidian while agents append" after H1 and M1, with several agents writing to *other* notes at the same
time, which the earlier run didn't do.
