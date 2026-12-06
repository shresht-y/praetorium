# Phase 2c audit: write leases and wait queues

Date: 2026-11-25. Scope: slice 2c, uncommitted in the working tree of `phase-2-engine` on top of `f1c6abd`:
`src/praetorium/leases.py` (new), and the changes to `history.py`, `store.py`, `cli.py` and `errors.py`, plus the
spec in PLAN.md ("Leases", slice 2c), `docs/cli.md` ("Writing", "Leases"), `docs/events.md` and
`docs/http-api.md`. Every `file:line` refers to that working tree. I copied it to a snapshot outside the repo at
the start, and before writing checked that every file under `src/`, `tests/` and `docs/`, plus PLAN.md, was still
byte-identical to the snapshot.

**Method.** Read every changed file, its tests and the spec. Ran the gate on the snapshot, outside the repo:
`ruff check`, `ruff format --check`, `mypy`, and `pytest --cov --basetemp <outside>`. The result: **188 passed,
92.93% coverage, ruff and mypy clean**. `leases.py` has 98% coverage.

Each CONFIRMED finding was reproduced by a script on a fresh copy of `tests/fixtures/vault` in a temp folder.
Where the finding is about processes, the waiters and writers ran as **separate `python -m praetorium`
processes**. The scripts (`repro2c.py`, `bench2c.py`, `busy2c.py`) are kept outside the repo. Timings are from
this Windows 11 machine.

**Summary.** 18 findings: **2 high, 7 medium, 2 efficiency (both low), 7 low**. 15 are CONFIRMED by a
reproduction or a measurement, and 3 are SUSPECTED. The core guarantee holds: a 6-process stress run (each
process took a lease, appended under it and released it, 4 rounds) produced **0 overlapping grants and 0 grants
out of queue order**.

The queue still fails at its edges:
- **The two highs.**
  - H1: a writer that waits its turn with `--wait` is let in before it takes the vault lock, then checked again
    without its place in the queue. A later waiter's lease can land in that gap, so the writer that was first in
    line exits 3.
  - H2: a section lease does not protect the write it exists for. `write --if-match` compares the whole note's
    hash, and appends to other sections are let through by design, so the leased write is refused.
- **Process-level.** The other 2 of the stress run's 24 lease calls failed with "database is locked" (M4).

Fix first, in this order:
1. H1: keep the waiter's row as a reservation until the in-lock check passes.
2. H2: check a leased write against the leased section's own text.
3. M1: stop handing out tokens, and check the holder on renew and release.
4. M2: queue a rename on every note it touches.
5. M4: initialise a new `history.db` safely under concurrency.

Severity: **High** = a documented guarantee fails under ordinary use; **Medium** = wrong behaviour in plausible
cases; **Low** = edge cases, gaps between docs and code, small costs.

---

## High

### H1. A writer the queue lets in is refused inside the vault lock, and loses to a writer behind it. CONFIRMED
`store.py:243-245` (`_op` queues before the lock); `store.py:177` (`_locked_note` checks again with `wait=0`);
`leases.py:269-271` (the waiter's row is deleted the moment it is let in); `leases.py:233-244` (`_clear` treats
every conflicting row as ahead, because `mine` is `None`).

- **What goes wrong.** With `--wait`, `append`, `supersede`, `set-props` and `rename` queue in
  `Leases.admit(..., wait)`. On their turn the queue deletes their row and holds nothing for them. They then wait
  for the vault lock, which any other writer in the vault may hold, re-read the note, and call `admit` again with
  no wait. In that gap the next waiter sees an empty queue and takes its lease. The writer that was first in line
  then fails with exit 3, "being edited by …", although its `--wait` had time left.
  - The same gap lets a newcomer with no `--wait` take a lease ahead of an admitted writer.
  - The gap is as wide as the vault-lock wait (up to `LOCK_TIMEOUT_S`, 10 s) plus `index.sync()`, so it grows
    with write load.
- **Evidence** (`repro2c.py` case 1, separate processes):
  1. Finch holds `SQLite#Gotchas`.
  2. Alpha runs `append … --wait 30` and queues.
  3. Echo runs `lease SQLite#Gotchas --wait 30` and queues behind it. The queue shows `['Alpha', 'Echo']`.
  4. A third writer holds the vault lock for 1 s while Finch releases.

  ```
  Alpha (first in line): exit 3 | busy: Knowledge/SQLite.md#Gotchas is being edited by Echo (e) …
  Echo (second):         exit 0 | Leased Knowledge/SQLite.md#Gotchas …
  ```
- **Fix.** Make admission a reservation:
  - `admit(..., wait)` returns its waiter `seq` and leaves the row in place, with `seen` refreshed.
  - `_locked_note` passes that `seq` as `mine` to the in-lock check, so its own row is not "ahead", while every
    later row stays behind it.
  - `_op` deletes the row in a `finally` after the write.
  - Equivalent: take the vault lock first, check with `mine`, and on a block release the vault lock and keep
    polling with the row still queued.

  Add a multi-process test that holds the vault lock across the release, as above.

### H2. A section lease doesn't protect the write it exists for: any write elsewhere in the note breaks `--if-match`. CONFIRMED
`store.py:172-175` (whole-note hash check); `store.py:503` and `508` (`write_section`); the scopes that are
let through: `store.py:274-276`, `336-338` and `381-382`.

- **What goes wrong.** The documented flow is to lease a section, read it, and write it with `--if-match` and
  `--lease`. `--if-match` is the hash of the **whole note**.
  - Leases are section-scoped, so others may append to other sections or `set-props` while you hold your lease
    (`test_short_writes_respect_other_holders` asserts exactly that).
  - Every such write changes the note's hash, and bumps `updated`.
  - The leased `write` is then refused with "changed since you read it". On a busy note, a lease holder's
    write can keep failing.

  PLAN.md promises that only the owner's override or an external edit breaks a holder's hash.
- **Evidence** (`repro2c.py` case 3): Finch leases `SQLite#Gotchas` and reads hash `25796979b975`. Wren appends
  to `## Reference`, which is allowed. Finch's write is refused: "Knowledge/SQLite.md changed since you read it
  (hash 561500149c91, you had 25796979b975)".
- **Fix.**
  - When a covering lease is presented, compare the hash of the leased **scope's** text instead of the note's.
  - `read 'Note#Heading' --json` should return a `section_hash`.
  - `write --if-match` should accept it, comparing it with the section's current text under the lock.
  - Keep the whole-note hash for writes made without a lease.
  - Test: lease a section, append to another, then write.

## Medium

### M1. Lease tokens are public, and the token is the only credential. CONFIRMED
- **Where tokens are printed:**
  - `cli.py:414` (`leases` prints every token);
  - `leases.py:139-151` (`to_json` includes it);
  - `leases.py:194-195` and `328`, `394`, `481` (every `lease`, `expire` and `release` event stores it);
  - `errors.py:26-29` (`LeaseHeld.holders` carries the full lease objects).
- **Where the token alone is enough:** `leases.py:442-486` (`check`, `renew` and `release` look at nothing
  else).
- **What goes wrong.** "A lease is yours when you present its token" (cli.md). Yet `prae leases`, `prae events`
  and the event stream hand every token to everyone, so any agent can write inside another agent's lease, renew
  it forever, or release it. A model agent that is told the note is being edited, and sees `token …` in
  `prae leases`, can plausibly do that.
  - In 2d the same objects go out over `GET /events`, and in a 423 body if it serialises `holders`.
- **Evidence** (case 4, separate processes):
  - Finch takes `SQLite#Gotchas`.
  - Wren finds the token in `leases --json` (and in `events --json`).
  - Wren's `write --lease <Finch's token>` exits 0, then Wren's `release <token>` exits 0.
- **Fix.**
  - Show tokens only to their holder: other holders' rows in `leases` get no token.
  - Log a token digest in events, e.g. `sha256(token)[:8]`.
  - Make `check`, `renew` and `release` also require the caller's session (or agent, without one) to match the
    lease's.
  - Put only `{scope, agent, session, expires}` in `LeaseHeld`.

### M2. A rename queues on its first note only, so writers on the other notes it rewrites jump ahead of it. CONFIRMED
`leases.py:277` (`_enqueue(h, scopes[0], …)`) and `leases.py:362-367` (`_rows` reads waiters by note key);
`store.py:534-536` (rename passes one scope per affected note).

- **What goes wrong.** `admit` with several scopes writes a waiter row for the first one only. Writers on the
  other notes never see the rename in their queue, so they are let in ahead of it, and on a busy vault the rename
  starves until its `--wait` runs out.
  - Its `queue_position` and `prae leases` show only the first note.
  - `store.py:535-536`, rename's pre-lock queue, is never run by the tests (coverage).
- **Evidence** (case 2):
  1. Renamer queues for `[demo-app, Home]`, blocked by leases on both. The waiter rows show only
     `('Renamer', 'Projects/demo-app.md')`.
  2. Xeno releases `Home`.
  3. Yara's `acquire(Home, wait=0)` succeeds ("Yara took Home.md although Renamer queued for it first").
  4. The rename then times out: "Home.md is being edited by Yara".
- **Fix.** One waiter row per scope, all sharing one ticket id, or a JSON list of scopes in one row with a
  note-key side table for `_rows`. `_ahead` compares a ticket against any of its scopes. Test it with
  `Store.rename(wait=…)`.

### M3. With repeated heading names, `supersede` checks the wrong section's lease, and writes inside another's lease. CONFIRMED
`store.py:336-338`: `scope_for(note, sec.heading)` looks the heading up again by name, and `Note.section`
(`parse.py:151-153`) returns the **first** section with that name. The same lookup appears at `store.py:274-276`
and `508`, and in `scope_for` at `leases.py:112-117`.

- **What goes wrong.** `supersede` finds the bullet's own section with `section_at`, then turns it back into a
  heading *name*. If an earlier section has the same name, which is common for `### Notes` under several `##`
  parents, the lease check runs against that earlier section. A lease on the bullet's real section (or its
  parent) doesn't block the write.
  - A related limit: `Note#Parent#Child` isn't parsed (`split_ref` splits on the first `#`), so the second of
    two same-named sections can't be leased or written at all.
- **Evidence** (case 6). A note has `## Alpha / ### Notes` and `## Beta / ### Notes`. Finch leases `Dup#Beta`,
  section path `('dup', 'beta')`. Wren's `supersede "beta note"` goes through ("superseded a bullet inside Finch's
  lease, line 15").
- **Fix.**
  - Build scopes from the `Section` object, e.g. `scope_of(note, sec)` using `section_path(note, sec)`. Never
    look a heading up again by name.
  - Accept `Note#A#B` heading paths in `split_ref` and `scope_for`, as Obsidian does.
  - Test with a duplicate-heading fixture.

### M4. Processes opening a new `history.db` at once fail with "database is locked". CONFIRMED
`history.py:89-92`: `PRAGMA journal_mode = WAL` runs when `user_version != LAYOUT`. On a new file, every process
sees 0. Changing the journal mode needs an exclusive lock, and contention returns `SQLITE_BUSY` at once rather
than waiting out `busy_timeout`.

- **What goes wrong.** The code predates 2c (it is in `f1c6abd`), but 2c makes it visible: events are written
  best-effort, while `lease`, `admit` (every write), `held` (every read) and the queue are not. So on a new vault,
  or a new `.praetorium/` folder, the first processes started together exit 3 "busy". That is exactly PLAN's
  done-when test: "8 processes making 50 appends each lose nothing".
- **Evidence:**
  - `busy2c.py`, 10 trials × 8 processes on a new folder: 58 of 80 failed at `history.py:90` with "database is
    locked".
  - The same test against an existing file, and against a layout 1 → 2 upgrade: no failures. So existing vaults
    upgrade safely.
  - In the 6-process stress run, 2 of 24 lease calls failed this way.
- **Fix.** Initialise under a cross-process lock, either `locks.file_lock(state / "history.init.lock")` or the
  vault lock. Re-read `user_version` once the lock is held, then set WAL and create the tables. Or retry
  `OperationalError` on the pragma until a deadline. Add a test that opens a new history from 8 processes.

### M5. The guest and session rules: every guest shares one lease cap, and ownership by session alone may let agents in one run ignore each other's leases. CONFIRMED / SUSPECTED
`history.py:54-59` (`identity()`: agent `guest`, session `""`); `leases.py:190-191` (`_holder`) and `370-372`
(`_own`). PLAN.md, "Identity", says that anything without an identity shows up as `guest:<session>`.

- **CONFIRMED (case 5).** Every process with no `PRAETORIUM_AGENT` and no `PRAETORIUM_SESSION` is the holder
  `guest`. Three guest leases anywhere in the vault make every other guest's `lease` exit 2: "guest already holds
  3 leases". The process refused holds nothing.
  - Also, `or "guest"` in `_holder` is unreachable, because `identity()` never returns an empty agent.
- **SUSPECTED.** `_own` treats any lease from the same `PRAETORIUM_SESSION` as yours, whatever the agent.
  PLAN.md defines the session as "the run, i.e. task and iteration". If legion runs more than one agent in a run
  with the same session, those agents bypass each other's leases (and the queue, through `_pending`), and share
  one cap of 3. I didn't check legion's launcher.
- **Fix.**
  - Give guests a per-process identity, e.g. `guest:<pid>-<random>`, as PLAN.md says.
  - Count "own" as the same session **and** the same agent.
  - Say in cli.md what a guest's cap is.

### M6. A rename re-keys leases after the move, so a lease taken in between doubles up on the note. CONFIRMED (forced interleaving)
`store.py:549-557`: the file is moved first, and `Leases.moved` runs after, outside any history transaction
(`leases.py:488-495`). `acquire` never takes the vault lock.

- **What goes wrong.** For a note without an `id`, leases are keyed by its path. Between `os.replace` and
  `moved()`, another process can lease the note at its new path: the key is new and nothing conflicts. `moved()`
  then re-keys the old lease to the same key, and two conflicting leases are live.
- **Evidence** (case 7, where `moved` is wrapped so that another process's `acquire` runs first). Finch holds
  `Knowledge/Old trick.md` and renames it; Wren leases `Knowledge/New trick.md` in the gap. Afterwards:
  `[('Finch', 'Knowledge/New trick.md'), ('Wren', 'Knowledge/New trick.md')]`.
- **Fix.** Re-key before the move, in one `BEGIN IMMEDIATE` together with a check that nothing holds the new
  key. Or let `_grant` take the vault lock briefly (a try-lock, never while waiting). The second option also
  closes the gap between an admitted short write's check and its file write.

### M7. A waiter that stalls for more than 5 s silently loses its place, and any history.db hold over 5 s scrambles the whole queue. CONFIRMED
`leases.py:44` (`WAITER_STALE_S = 5.0`), `279` (`UPDATE waits SET seen` ignores its row count), `395` (the
purge) and `385` (`_ahead` still filters by the purged `mine`).

- **What goes wrong.**
  - A waiter is dropped if it hasn't polled for 5 s. A GC pause, a suspended laptop or an antivirus scan can do
    that to a live process.
  - So can `BEGIN IMMEDIATE` itself, which waits up to 30 s (`busy_timeout`) when `history.db` is busy. In that
    case every waiter is late at once, and the first to get the lock purges all the others.
  - The dropped waiter never notices: its `UPDATE` changes 0 rows, it keeps polling, and later waiters go
    ahead of it.
- **Evidence** (case 8):
  1. Alpha queues first; Beta queues second.
  2. Alpha stalls 6 s, and the queue shows only `['Beta']` while Alpha is still waiting.
  3. On release, Beta gets the lease first.
- **Fix.**
  - Check the `UPDATE`'s row count. On 0, re-insert with the original `seq` (an explicit primary key) so the
    place is kept.
  - Judge staleness by PID liveness rather than time: record pid and host, and check `os.kill(pid, 0)` or
    `OpenProcess` on Windows. Or raise the window well above `busy_timeout`.

## Efficiency

### E1. One more `history.db` open per write and per read. Low. CONFIRMED (measured)
`leases.py:237-240` (`_clear`) and `397-403` (`held`); `cli.py:195`.

- **Measured** on a history of 50k events:
  - an open plus close costs **0.79 ms**;
  - the uncontended `admit` fast path costs **0.88 ms**;
  - `held` costs **0.86 ms**.
- **Opens per operation, counted:** an `append` now opens `history.db` **3 times** (lease check, version,
  event). A `read` opens it **twice**. Both were one fewer before 2c.
- **Impact.** Against an in-process `append` of 21.4 ms, the extra open is about 4%. A CLI read is dominated by
  process start-up.
- **Fix.** Open one `History` per command (or per `Store`) and pass it to `Leases`, `_version` and
  `events.record`.

### E2. Waiters commit on every poll, and `read --wait` reopens the database on every poll. Low. CONFIRMED (measured; no impact found)
`leases.py:258-280` (a `BEGIN IMMEDIATE` and an `UPDATE seen` every 0.1 s per waiter); `leases.py:411` (`held`
opens `History` on every poll).

- **Measured.** With 8 waiter processes polling, an `append` to another note took 21.45 ms, against 21.41 ms
  with none. The `admit` fast path took 0.65 ms. Nothing to fix at this scale.
- **If the queue grows,** refresh `seen` once a second, and do the read-only check before taking
  `BEGIN IMMEDIATE`.

## Low

### L1. The per-session cap is checked only once it is your turn. CONFIRMED
`leases.py:293-301`. A holder already at 3 leases that runs `lease --wait 30` waits until the target frees up,
and only then is refused (case 9: "refused after waiting 1.6 s"). cli.md says it is refused for a fourth lease.
Fix: check the cap before queueing, and again at the grant.

### L2. `--wait` and `MAX_WAIT_S` aren't hard bounds. SUSPECTED (code reading)
Each poll's `BEGIN IMMEDIATE` (`leases.py:258`) can block for the full 30 s `busy_timeout` past the deadline. A
writer that has been let in still waits up to 10 s more for the vault lock (`store.py:245`), and its own deadline
isn't passed on. Fix: give each poll a busy timeout of `min(remaining, …)` through a per-call
`PRAGMA busy_timeout`, and pass the remaining wait to `vault_lock`.

### L3. Lease refusals and waits leave gaps in the event log. CONFIRMED (code reading)
- `_op` logs a `refused` event only for `WriteRefused` and `LookupError` (`store.py:247`). `LeaseHeld` is a
  `LockTimeout`, so a write refused for a lease leaves no event.
- A waiter records one `wait` event when it queues. There is nothing when it is let in, gives up or is purged.
- PLAN's presence rule decides an agent's state from its latest event within about 20 s, so any wait longer
  than 20 s drops off the live view.

Fix: log `refused` (with `op` and `reason: lease`) for `LeaseHeld`; log a `wait` heartbeat every ~10 s; log an
outcome when the wait ends.

### L4. Nothing bounds how long a lease is held, and one whole-note waiter blocks the note for everyone. SUSPECTED (design)
- `renew` (`leases.py:456-472`) has no ceiling, so a holder that renews in a loop starves every waiter until
  their 600 s run out.
- Strict FIFO by conflict means one queued whole-note writer (a `rename`, or `lease Note --wait`) blocks
  appends to *every* section of the note, even sections no lease touches, for as long as it waits.

Both may be intended. If so, say it in cli.md. If not: cap the total hold time (for example 30 minutes) and log
`expire` when it is reached.

### L5. A note that gains or changes its `id` orphans its leases. CONFIRMED
`leases.py:105` and `122`. A lease is keyed by `note.id or note.path`. Case 11: Finch leases `Old trick.md` (no
`id`, so its key is the path), then the file gains `id: n-abc12345`. Wren is granted a second whole-note lease
under the new key, and Finch's own `write --lease` is refused ("covers Knowledge/Old trick.md, not …").

The 2f migration adds an `id` to every note that lacks one. Fix: run it with no live leases, or have it re-key
them, as `moved()` does. Also handle a changed `id` arriving in `refresh` (an edit in Obsidian or a git pull).

### L6. Clean-up edge cases in `_turn`. SUSPECTED (code reading)
- `leases.py:270-271` sets `mine = None` **before** `COMMIT`. If the commit fails, the rollback brings the row
  back with nobody to delete it, until it goes stale.
- If `BEGIN IMMEDIATE` (`leases.py:258`) raises "database is locked", the `finally` at `289-291` runs a `DELETE`
  in autocommit that will likely fail the same way, and it replaces the original error.

Fix: clear `mine` after `COMMIT`, and `suppress(sqlite3.Error)` around the clean-up `DELETE`.

### L7. Gaps between the docs and the code. CONFIRMED (code reading)
- PLAN.md, "Identity": guests are `guest:<session>`, but the code uses `guest` (M5).
- PLAN.md's queue is "first-in, first-out per target". In the code, a multi-note operation is first-in,
  first-out on its first note only (M2), and a writer let in pre-lock can lose its turn (H1).
- cli.md, `lease`: "2 for … a fourth lease in one session". True, but only after any `--wait` (L1).
- cli.md, `write`: says nothing about other sections' writes breaking `--if-match` under a section lease (H2).
- events.md lists no event for a lease refusal or for the end of a wait (L3).
- http-api.md, `POST /leases`: a `423` body must not carry other holders' tokens (M1). That is for 2d to honour.

## Tests worth adding
The PLAN asks for multi-process concurrency tests. Every lease test today uses threads in one process, or a
fake clock. Worth adding:
1. Separate-process waiters (`subprocess` with `python -m praetorium`): FIFO order, with the vault lock held
   across a release (H1), and a killed waiter leaving the queue after its timeout.
2. A section-lease holder whose `write` succeeds after another agent appends to a different section (H2).
3. `Store.rename(wait=…)` with the rewritten notes busy and a newcomer on one of them (M2).
   `store.py:535-536` is never run today.
4. A duplicate-heading note: `supersede` under the second `### Notes` while its parent is leased (M3).
5. Eight processes opening a new vault at once (M4).
6. Guests without identity variables, and two agents in one session (M5).
7. The `_clear` path with a lapsed lease present (`leases.py:242` is never run), and an interrupted waiter's
   clean-up (`leases.py:291` is never run).
8. A token taken from `leases --json` must not let another session write, renew or release (M1).

## Strengths worth keeping
- **Mutual exclusion holds across processes.** The 6-process stress run produced 0 overlapping grants and 0
  grants out of the order the writers queued in, and every append that got a lease landed (22 of 22). Every
  grant is decided inside one `BEGIN IMMEDIATE`, together with its `lease`, `wait` or `expire` event.
- **The connections are disciplined.** Every `SELECT` in `leases.py` reads all its rows with `.fetchall()`, every
  `History` is closed by a `with` block, and each state change commits or rolls back explicitly (including on
  `BaseException`).
- **The fast path is cheap.** The uncontended `admit` is one read-only open (about 0.9 ms) and opens no write
  transaction. Polling waiters measurably cost other writers nothing.
- **The scope model is small and clear.** `covers` and `conflicts` fit in ten lines. The frontmatter as its own
  scope is a good call: `set-props` and appends to other sections don't contend.
- **Writes stay safe even where the queue is unfair.** Short writes check again under the vault lock, and
  `write` keeps `--if-match`, so none of the findings above loses data. They cost retries and fairness, not
  content.
- **The upgrade is safe.** `LAYOUT 2` adds its tables in place. Eight processes upgrading a layout 1 history at
  once never failed in 10 trials.
- **Testability.** The injectable `Clock` makes expiry and timeouts deterministic. The error messages name the
  holder, the expiry and what to do next. The exit codes match cli.md.
