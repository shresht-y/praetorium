# Response to the Phase 2c audit

Answers `2026-11-25-phase-2c-audit.md`, finding by finding. The fixes were built in five increments, each reported
on the task's issue. Each fix has a regression test named after its finding (`test_h1_…`, `test_m7_…` and so on)
unless the line says otherwise. Each was also checked the other way: the fix was removed, and its test then failed.

The owner decided three questions the audit left open:
- guests can't take leases;
- one lease is held for 30 minutes at most;
- the queue stays strictly first in, first out.

## Measured after the fixes
A live check on a copy of a real vault (about 200 KB), three runs, each on a new `.praetorium/`:
- **8 writers × 50 appends**, one process per append, all starting at once (PLAN's done-when): 400 of 400 landed
  in every run, each exactly once and in each writer's order, with 400 `append` events and one version per write.
  Wall time was 24–27 s. Latency was p50 0.34–0.40 s and p95 0.66–0.84 s, process start included. Before M4 was
  fixed, this setup failed 58 times in 80.
- **Contention on one note:** 4 lease holders made 20 leased section writes, while 2 agents appended 40 bullets
  to another section and 1 agent made 10 property changes. Every write landed, the 20 lease spans never
  overlapped, and nothing else in the note changed.
- **Edge cases:**
  - a guest is refused (exit 2);
  - a blocked append exits 3 and logs `refused` with `cause: lease`;
  - another agent can't release a lease with a copied token;
  - `--wait 3` gives up after 3.2 s;
  - a killed waiter doesn't hold up the next one (it got in 0.23–0.27 s after the release);
  - a rename waits for a lease on the note, and the holder's own lease follows the note it renames.

The gate after the fixes: 205 passed, 92.9% coverage, with ruff and mypy clean.

## High
| Finding | Status | What changed |
|---|---|---|
| H1 a waiter let in loses its turn at the lock | Fixed | A short write that waits keeps its queue ticket until its write lands (`Leases.reserve` and `leave`; `Store._op` yields the ticket), and the check inside the vault lock passes that ticket, so nobody queued later can slip in. The test runs Alpha's append and Echo's lease as separate processes, with the vault lock held across the release. |
| H2 a section lease doesn't protect its write | Fixed | `read 'Note#Heading' --json` gives `section_hash`, and `write --if-match` accepts it (or the note's hash), compared under the lock. Appends to other sections and property changes no longer make a leased write stale. The test goes through the CLI and replays the audit's case 3. |

## Medium
| Finding | Status | What changed |
|---|---|---|
| M1 public tokens, the token the only credential | Fixed | A lease belongs to its agent and session. `write --lease`, `renew` and `release` check that the caller is the holder. Only the holder ever sees the token: listings, events and the `LeaseHeld` details carry `lease`, a 12-character digest. |
| M2 a rename queues on its first note only | Fixed | A ticket covers every scope its operation needs (`waits` plus `wait_scopes`, history layout 3), so a rename queues on every note it rewrites. |
| M3 same-named headings check the wrong section | Fixed | Scopes are built from the `Section` itself (`scope_of`), never looked up again by name. Heading paths (`Note#Beta#Notes`) work in every command, as in Obsidian. |
| M4 a new `history.db` fails "database is locked" | Fixed | Setup and upgrades run under a file lock (`.praetorium/history.init.lock`). Each process re-reads `user_version` once it holds the lock, so only the first does the work. The test opens a new database from 8 processes at once, twice; the live check above did it with real appends. |
| M5 guests share one cap; session-only ownership | Fixed, as decided | A holder is the same agent *and* session. Legion gives every loop on an issue the same session, so session alone would have let them ignore each other. Guests can't take leases; their short writes still work and still respect everyone's leases. The cap is per agent and session. |
| M6 a lease can double up during a rename | Fixed | Granting a lease takes the vault write lock briefly, so a lease never appears partway through a write or a rename. A rename re-keys leases and waiters before the file moves, and puts them back if the move fails. A lease asked for on a path a rename has just left is refused. The test replays case 7 with threads trying to lease both paths mid-rename. Either mechanism alone closes the double lease, so that mutation removes both together. |
| M7 a stalled waiter loses its place | Fixed | A ticket on this machine is dropped only when its process has died (`locks.pid_alive`), or after the longest a wait can last. A live but stalled waiter keeps its place. A waiter purged anyway comes back under its old ticket number. Tickets from other machines go after 60 s without a poll. |

## Efficiency
| Finding | Status | What changed |
|---|---|---|
| E1 one more `history.db` open per write and read | **Deferred to 2d** | About 0.8 ms (4%) on an in-process append, and lost in process start-up for the CLI. The 2d engine is long-lived and will hold one connection, which removes the cost where it matters. |
| E2 waiters commit every poll | **Deferred to 2d** | The audit measured no impact with 8 waiters. If the queue grows under the engine, refresh `seen` once a second and check read-only before `BEGIN IMMEDIATE`. |

## Low
| Finding | Status | What changed |
|---|---|---|
| L1 the cap is checked only at your turn | Fixed | It is checked before queueing too, so a holder at the cap is refused at once. |
| L2 `--wait` isn't a hard bound | Fixed | Each poll's `busy_timeout` is the time left, at least 2 s, instead of 30 s. A short write passes what the queue left to the vault lock, at least 2 s, instead of 10 s. A command gives up within about 2 s of its `--wait`. |
| L3 gaps in the event log | Fixed | A write refused for someone else's lease logs `refused` with `cause: lease`. A waiter logs `wait` when it queues, every 10 s while it waits (with `waited`), and with `outcome` (`in`, `timeout` or `left`) when the wait ends, for writers and for `read --wait`. |
| L4 no bound on holding; one whole-note waiter blocks the note | Fixed, as decided | One lease is held for 30 minutes at most, renewals included. `renew` and `expire` say `limit: true` when the cap applies. Strict FIFO is kept on purpose, and `docs/cli.md` describes its cost. |
| L5 a note gaining an `id` orphans its leases | **Deferred to 2f** | Notes gain ids in the 2f migration. It will run with no live leases, or re-key them as a rename does. An `id` changed outside the engine (Obsidian, git) is handled in the same task. |
| L6 clean-up edge cases in `_turn` | Fixed | A ticket is forgotten only after its deletion commits, and the clean-up after an interruption is wrapped so it can't replace the original error. |
| L7 docs and code disagree | Fixed | PLAN.md: guests are `guest` and take no leases; each queue ticket covers everything its operation touches; the hold limit. `docs/cli.md`: the cap is checked before queueing, and section hashes for `write`. `docs/events.md`: the refusal cause and wait outcomes. `docs/http-api.md`: the `423` body names holders, never their tokens (2d must keep this). |

## Tests the audit asked for
All eight were added:
1. separate-process waiters, with the lock held across a release (`test_h1_…`), and a killed waiter leaving the queue (`test_m7_…`);
2. a section-lease write after an append to another section (`test_h2_…`);
3. `rename` with `wait`, with the rewritten notes busy (`test_m2_…`);
4. a duplicate-heading note (`test_m3_…`);
5. 8 processes on a new vault (`test_m4_…`);
6. guests, and two agents in one session (`test_m5_…`);
7. the `_clear` path with a lapsed lease (`test_a_lapsed_lease_is_cleared_by_the_next_short_write`), and an interrupted waiter (`test_l6_…`);
8. a copied token (`test_m1_…`).
