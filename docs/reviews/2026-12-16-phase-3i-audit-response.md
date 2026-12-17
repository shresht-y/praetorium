# Response to the Task 3i audit

This answers `2026-12-16-phase-3i-audit.md`, finding by finding. On 2026-12-17 the owner approved two fix increments
(issue #30) and decided M3: options 1 and 3. Each increment is reported on the issue:
- **Fix increment 1, the engine:** M1, M2, M3, L1, L2, and L4's spec lines and message.
- **Fix increment 2, the UI:** L3, and L4's CSS comment.

All seven findings are fixed, and none is disputed. Fix increment 2 also fixed a Task 3g test that failed in the
first hour after midnight (see the end).

**How the fixes were checked:**
- **Each fix has a regression test named after its finding** (`test_m2_…`, `test_l1_…`, in `tests/test_sources.py`).
- **Each fix was also checked the other way:** with it undone, its tests fail. The undos, one at a time:
  - **M1:** none needed: the old test fails from 2026-12-17 on, as the audit's run showed.
  - **M2:** the rules checked where they were before (no early check, nothing in `scopes`, the guard after
    `admit`): 6 tests fail.
  - **M3, promotion:** `rename` judging the move without `drafts_ok`: 1 fails.
  - **M3, fixed-body drafts:** drafts let off as before: 1 fails.
  - **L1:** `type` allowed among the props: 1 fails.
  - **L2:** the keys coerced as before: 6 fail.
  - **L4:** the old "only its none" message: 1 fails.
  - **L3:** `realDay` without its round-trip check: the 5 impossible-date cases fail.
- **The full Python gate after fix increment 1, on 2026-12-17:**
  - ruff, the format check and mypy are clean;
  - pytest: 1165 passed, 9 skipped, coverage 95.97%.
  - The one line in `checks.py` the run doesn't reach (123, the word limit on a bullet already over it) predates
    Task 3i.
- **The last full checks, on 2026-12-17, after fix increment 2:**
  - the Python gate: 1165 passed, 9 skipped, coverage 95.98%;
  - `npm run check` in `ui/`: Vitest 657 tests in 41 files, licences allowed, every page 1483.4 KB of 1536 KB,
    Playwright 53 passed. The rebuilt `ui_dist` is in the tree.

---

## M1. A test depended on the date. Fixed (increment 1)
- **The fix:** `_check_cited` takes the date the supersede was written with. The HTTP and MCP test passes
  `date.today()`, since the engine stamps its own date there. The store tests still pass their fixed `today`.
- **Other tier tests:** none of them asserts a date the engine stamps.

## M2. Under `--wait`, a write a source's rules refuse waited out another agent's lease first. Fixed (increment 1)
- **The fix:** each write that a type's rules can refuse builds a guard: `_body_guard(op)` for `append`,
  `supersede` and `write`, and `_props_guard(changes)` for `set-props`. The guard runs at three points:
  - **first in the operation** (`_guard_now`, on the indexed note), so it answers before the write's other checks:
    `--if-match`, a missing `--if-match` on `write`, and the bullet's or now-true text's shape;
  - **in the write's `scopes`**, so `_queue` never queues a refused write: it treats a `WriteRefused` from `scopes` as
    "don't queue", as it already did;
  - **first in `_locked_note`**, on the note as it is on disk, before the `if_match` comparison and before
    `leases.admit`.
- **Tests:**
  - `test_m2_a_write_a_sources_rules_refuse_never_waits_for_a_lease`: `append` and `supersede` with `wait=2`, and
    `set-props url` with and without it, while another agent holds the whole note. Each is refused in under 1 s with
    the source's message, logged with `cause: check`, not `lease`.
  - `test_m2_the_sources_rules_answer_before_the_writes_other_checks`: no or a stale `--if-match`, a bullet or text
    over two lines.
  - `test_m2_the_cli_says_exit_2_under_another_agents_lease`.
- **Spec:** `schema.md` "Fixed bodies" says the refusals come first, before any wait (exit 2, `409`).

## M3. A draft source was a dead end. Fixed (increment 1), as the owner decided: options 1 and 3
- **Option 1, a promotion is checked:** `rename` now judges the note before and after the move with `drafts_ok`.
  Since a draft is let off only while it is in the drafts folder, a note leaving that folder must have every
  required property. The move is refused, code 2, naming the missing one. A move within the drafts folder is still a
  draft's. This holds for every type, so Task 3k's types get it too.
- **Option 3, no gaps where they can't be filled:** a draft of a type whose body is fixed (`source`) needs its required
  properties, as it already needs its body (`checks._props`). `editable_props` gets no exception.
- **Tests:**
  - `test_m3_a_draft_source_needs_its_required_properties_and_its_body_is_fixed`;
  - `test_m3_a_draft_leaves_the_drafts_folder_only_with_its_required_properties`;
  - `test_m3_a_note_outside_the_drafts_folder_keeps_its_old_gaps`: a note that already lacked one may still move.
- **Spec:** a new section in `schema.md`, "Drafts and required properties", and `cli.md` `draft` say the rule.

## L1. `create --prop type=…` overrode `--type`. Fixed (increment 1)
- **The fix:** `create` and `draft` refuse `type` among the props (code 2: "Give the note's type with --type, not as
  a property.").
- **Test:** `test_l1_a_type_given_as_a_property_is_refused`, for `create` and `draft`. No file is written.
- **Spec:** `cli.md` `create`.

## L2. The new per-type keys weren't type-checked. Fixed (increment 1)
- **The fix:** `Schema._flag` and `Schema._names` check the type of each key:
  - `fixed_body` and `dated_bullets` must be `true` or `false`;
  - `required` and `editable_props` must be lists of text.

  Anything else raises a `ValueError` naming `[types.<type>] <key>`: a usage error, exit 1 from the CLI and
  `400 usage` over HTTP, as a bad rule in `[types.*.props]` already was. These keys are read only on write paths
  (`checks.py` and `store.py`), so a broken schema can't stop a read.
- **Tests:**
  - `test_l2_a_type_key_of_the_wrong_kind_is_a_schema_error`, for the cases the audit probed, plus a list of numbers
    and a quoted `dated_bullets`;
  - `test_l2_a_schema_error_in_a_type_is_a_usage_error_on_a_write`: exit 1 from the CLI.
- **Spec:** `schema.md`, under the tables.

## L3. The card showed an impossible date as a different real one. Fixed (increment 2)
- **The fix:** `SourceCard.tsx` `realDay` builds the date from its parts and keeps it only if the year, month and day
  come back unchanged, so 2026-02-30 is no longer shown as March 2. A real day is shown in the reader's style in a
  `<time dateTime>`. Anything else (an impossible day, or text such as "last week") is shown as written in a plain
  `.source-date-text` span, with no `dateTime`.
- **Tests (`SourceCard.test.tsx`):**
  - "audit 3i L3: … a day that doesn't exist, is shown as written": 2026-02-30, 2026-04-31, 2026-02-29, 2026-13-01
    and 2026-00-10;
  - "audit 3i L3: a real day, a leap day included": 2028-02-29;
  - the "written by hand" case now expects no `<time>` for "last week".

## L4. Loose spec lines and a misplaced comment. Fixed (increment 1), apart from the CSS comment (increment 2)
- **A vault with its own `[types]` loses `source`:** "Sources" in `schema.md` now says to copy `[types.source]` and
  `[types.source.props]` from the default schema.
- **The example read as the defaults:** the `[types.knowledge]` example keeps only real defaults. The optional keys
  are shown on a made-up `[types.example]`, marked "not a default".
- **"Drafts are exempt" was too broad:** the `missing-prop` row now points at "Drafts and required properties",
  which says what a draft is let off and when.
- **"Only its none":** with `editable_props = []` the refusal says "set-props can't change any of its properties".
  Test: `test_l4_a_type_with_nothing_editable_says_so`.
- **The CSS comment:** the source card's rules now come before the note properties' comment, which sits over its
  own block again (increment 2).

---

## Found while fixing: a Task 3g test that failed after midnight. Fixed (increment 2)
- **The bug:** `AgentPage.test.tsx` "its recent sessions…" stripped each edit's time with a pattern for a bare clock
  time. One edit is 4,000 s old, so from 00:00 to about 01:07 it falls on the previous day and shows its date
  ("Dec 16 23:55:55"). The pattern kept that text, and the test failed. `npm run check` hit it at 01:02.
- **The fix:** the test drops the text of the item's `<time>` element, whatever its format. The page was right; only
  the test changed.
- **Check:** it failed three runs in a row at 01:0x before the fix. With the fix it passes under UTC, Asia/Tokyo,
  America/Los_Angeles and Pacific/Kiritimati, so at four different local times.
