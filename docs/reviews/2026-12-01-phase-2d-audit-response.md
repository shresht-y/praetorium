# Response to the Phase 2d audit

Answers `2026-12-01-phase-2d-audit.md`, finding by finding. Every finding is accepted; none is disputed. Two are
fixed in part, as the owner decided: M3, and L10's Tailscale check. The fixes were built in increments 10–15, each
reported on the task's issue. Each fix has a regression test, named below. Each test was checked the other way: on
a copy of the tree outside the repo, with the fix removed, it fails.

**Increment 10 was built twice over by two sessions working at once.** The session that built 2d fixed H1, M1,
M2 and L5 and reported them on the issue as increment 10. This session then reviewed that code, added the rename
test for M1 and the refuser's guard (M2, L8), and reported both under its own numbers, 10 and 11. Increments 12–15
follow on from there. So on the issue, the first "Increment 10" report is the watcher fix, and the second "10" and
the "11" that follow are this review and its additions.

The owner approved the plan on 2026-12-01 and decided:
- **M3:** the bearer token is the trust boundary and identity headers are self-asserted. That is documented, and
  the reserved agent `external` is refused. Binding tokens to agents is on the Backlog (#7).
- **The lows:** every one lands in this task, except checking that a `100.64.0.0/10` address is on the Tailscale
  interface (Backlog, #8).

The audit's probes were re-run against the fixed tree:
- H1: `p6_steal` and `p6b_cli` report every outside edit (before: `[]` after an append elsewhere, and after a
  direct-mode search).
- M1: `p4_fold` reports one `external_change` and keeps the owner's text.
- M2: `p3_watcher_dies` leaves the thread alive and records the edit.
- L5: `p8_prune` ages only the outside-change event and leaves the version at today's time, so the event looks
  older than the version it followed, and the probe still reports it. Aging both in order, as real time does,
  prunes the old `append` event, keeps the outside change, and reports nothing.

The gate after the fixes: **314 passed, 1 skipped**, coverage 93.43%, with ruff and mypy clean (before: 291 passed,
93.53%).

## High
| Finding | Status | What changed |
|---|---|---|
| H1 outside edits lost when another refresh runs first | Fixed (inc. 10) | The watcher no longer trusts `refresh()`'s return value. It keeps `_seen` (path → hash, as it last saw the index), filled at start. Each poll compares the refreshed index with `_seen`, and `_seen` moves on only after the changes are recorded, so a failed poll is retried. The check under the lock is unchanged. `test_outside_edits_are_reported_even_when_another_reader_refreshed_the_index_first`: an append to another note through a second `Api`, then a direct-mode search, each between an outside edit and the poll. |

## Medium
| Finding | Status | What changed |
|---|---|---|
| M1 an outside edit folded into the next write to the same note | Fixed (inc. 10; rename test in 11) | Under the vault lock, after re-reading a note and before writing, `Store._report_outside` compares its text with `known_contents`. If Praetorium has a record of the note and the text isn't in it, it records `external_change` (`source: "write"`, agent `external`) before the write's version and event. A rename does this for the moved note and every note whose links it rewrites. Direct mode does the same, which covers writes while the engine is down. **Limit, documented in `docs/events.md`:** a note Praetorium has no record of, edited outside and written through Praetorium within the watcher's ~1 s, still gets a silent `baseline`. It can't be told apart from a note that predates the engine. Tests: `test_an_outside_edit_overwritten_by_a_write_before_the_watcher_looks_is_reported_first` and `test_a_rename_reports_outside_edits_to_the_notes_it_rewrites_first`. |
| M2 the watcher dies on any other exception | Fixed (inc. 10; the refuser in 10's follow-up) | `Watcher._run` catches any exception around the start-up check and each poll, logs it in one line with where it happened, and tries again next interval. The refuser does the same: on an error it closes what it held and carries on. Tests: `test_the_watcher_keeps_going_after_an_error` (`vault_lock` raises `LockTimeout` once) and `test_the_refuser_keeps_going_after_an_error`. |
| M3 identity headers are self-asserted | Fixed in part (inc. 14), as the owner decided | The trust model is written down in `docs/http-api.md` ("Conventions" → Trust), PLAN.md ("Identity, hosts and access") and `identity.py`. The agent `external` (any letter case) is refused: `400` from the engine, exit 1 from the CLI in either mode (`identity.checked`). Binding tokens to agents: #7. Tests: `test_m3_the_reserved_agent_is_refused` and `test_m3_the_reserved_agent_is_refused_in_both_modes`. |
| M4 slowloris holds every worker | Fixed (inc. 12) | Reads go through `_Deadline`, which gives each socket read only the time left until a deadline, so trickling doesn't restart the clock. The request line and headers get `IDLE_TIMEOUT_S` (15 s, idle keep-alive time included), then the connection is closed. A body gets 10 s, or 1 s per 16 KB if larger, then `408 request_timeout`. One tailnet address holds at most `MAX_PER_PEER` = 16 workers; loopback isn't capped this way, since a local fleet shares it. Tests: `test_m4_headers_trickled_in_are_cut_off_by_the_deadline`, `test_m4_a_body_trickled_in_gets_408`, `test_m4_one_tailnet_address_can_hold_only_its_share_of_workers`. |
| M5 `serve` can't be stopped cleanly | Fixed (inc. 13) | `_serve` waits in a timed loop and handles SIGINT, SIGTERM and SIGBREAK, so `Daemon.stop()` always runs. `test_m5_serve_stops_cleanly_on_its_stop_signal` runs a real `praetoriumd serve` and sends Ctrl+Break (Windows) or SIGTERM (POSIX); it exits 0 and a queued writer is answered `503 cancelled`. With the old untimed wait the process didn't stop within 15 s, which confirms the audit's Windows finding. |

## Low
| Finding | Status | What changed |
|---|---|---|
| L1 body read before the token is checked; deep JSON → 500 | Fixed (inc. 12) | The token is checked first. Without one, a body up to 64 KB is read and discarded (so the client sees the 401 rather than a reset), and a larger one closes the connection unread. `RecursionError` and any `ValueError` from parsing become `400` "The body must be JSON", and a body shorter than its `Content-Length` is `400`. `test_l1_without_a_token_the_body_is_neither_parsed_nor_read`. |
| L2 four limits without a test | Fixed (inc. 15) | One test each: `test_l2_an_idle_connection_is_closed_after_the_timeout`, `test_l2_a_quiet_stream_sends_keep_alive_comments`, `test_l2_a_body_over_the_drain_limit_is_not_read`, `test_l2_identity_headers_must_be_printable`. Each fails under the audit's mutation of its limit. |
| L3 `test_threads_reuse_their_api` passes without reuse | Fixed (inc. 15) | It counts `Api` constructions: with 2 workers, 10 requests make at most 2. |
| L4 non-Latin-1 agent names fail in client mode | Fixed (inc. 14) | The client sends identity headers as UTF-8 bytes. The engine decodes a header that is valid UTF-8 as such, else keeps it as Latin-1. Tests: `test_l4_names_outside_latin1_work_in_both_modes` and `test_l4_identity_headers_are_read_as_utf8`. |
| L5 outside edits reported again after the 30-day prune | Fixed (inc. 10) | `History.prune` keeps each note's newest `external_change` and the newest `rename` away from each path, which is what `known_contents` reads. `test_outside_changes_outlive_the_event_prune`. |
| L6 lease tokens in the log | Fixed (inc. 12) | The log shows a lease path as `/leases/<lease_ref>/…`. `test_l6_lease_tokens_stay_out_of_the_log`. |
| L7 the engine never reloads the schema | Fixed (inc. 15) | A worker reopens its `Api`, and the watcher its index, when `.praetorium/schema.toml` changes modification time or size. For that one poll the watcher judges only notes in both views, so a newly skipped folder isn't reported as deleted. Tests: `test_l7_the_engine_rereads_a_changed_schema` and `test_l7_the_watcher_rereads_a_changed_schema`. |
| L8 `select.select` and descriptors over 1024 | Fixed (10's follow-up, 15) | The refuser uses `selectors`, and `_client_gone` uses `select.poll` on POSIX; both survive errors. No new test: a descriptor past 1023 can't be made portably. Linux CI runs the `poll` path through the existing abandoned-wait and stream tests. |
| L9 token file edges | Fixed (inc. 15) | Only a folder `praetoriumd` creates is made owner-only. `revoke` needs an id of at least 8 characters or a label, and refuses a name that fits more than one token. `test_l9_revoke_names_one_token_and_existing_folders_keep_their_mode`. |
| L10 docs that disagree with the code | Fixed; the interface check to the Backlog (#8) | `docs/events.md`: the once-only rule with M1's limit, the prune exception, and `last_id`. `docs/http-api.md`: the deadlines and per-peer cap instead of "idle for 15 s"; `last_id`; the range-only listen check and the CGNAT overlap; the trust model; stopping; the schema reload; the log; the `408` row; LF line endings. |

## To the Backlog
- #7: bind tokens to the agents they may act as (M3, the stronger form).
- #8: check that a `100.64.0.0/10` listen address belongs to the Tailscale interface (L10).
- Not filed, still a candidate from the live check: coalesce a note's outside changes over a short window (Obsidian
  saves every ~2 s while typing).

## Live check after the fixes
On the same copy of a real vault as before, with all fixes in (run 5), and five agents appending through the
engine every ~2 s to five notes, one of them a note the owner was also editing:
- 78 outside edits (whole-file saves, as Obsidian makes them): **each recorded exactly once**. 75 came from the
  watcher; 3 from an agent's write that found the edit first (M1). None missing, none twice.
- 273 agent appends, none failed or lost, each once and in order.
- `external` refused (M3); `Łukasz` recorded as written (L4); lease tokens absent from the log (L6); Ctrl+Break stopped
  the engine with exit 0 in 0.47 s (M5); two restarts reported nothing.

Then the step the audit asked for, with the owner typing in the Obsidian app (run 6), while five agents appended to
five notes, two of which the owner was editing. A monitor hashed every note on disk every 0.2 s:
- Every text a note held was recorded: 562 states, none missed, none twice; 23 `external_change` events, 3 of them
  from an agent's append that found the owner's half-typed bullet first (M1).
- The owner's bullets and lines kept and searchable; a new note, its rename and its deletion all logged, the
  `deleted` events included.
- 509 agent appends, none failed or lost, each once and in order. Clean stop, exit 0; two restarts report nothing.
