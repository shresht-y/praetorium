# Task 3i audit: sources (fixed bodies, property rules, the source card)

Date: 2026-12-17. Scope: issue #30's changes on `phase-3-hub-ui`, uncommitted on top of `c2e3bf0`, increments 1–3
and the live check:
- the engine: `src/praetorium/schema.py` (`PropRule`, `fixed_body`, `editable_props`, `required_props`,
  `prop_rules`), `checks.py` (`_props`, the codes `missing-prop` and `prop-value`), `store.py`
  (`_locked_note(body_op=…)`, the `_finish` backstop, `set_props`, `create`) and `default_schema.toml`
  (`[types.source]`);
- the tests: `tests/test_sources.py`;
- the UI: `ui/src/components/SourceCard.tsx` and its test, `NoteBody.tsx`, `NotesScreen.test.tsx`,
  `ui/src/styles/markdown.css`, and the rebuilt `src/praetorium/ui_dist/`;
- the specs: `docs/schema.md`, `docs/cli.md`, `docs/http-api.md`, `docs/mcp.md`.

Every `file:line` refers to the working tree as reviewed.

**Method.**
- I read `CLAUDE.md`, `docs/engineering/workflow.md` (section 3), and issue #30 with every comment: the approved
  plan, the reports for increments 1–3, the live check, and the owner's note filing F1 as #58. I used the 3h audit
  for the format.
- I read the diffs of the changed files, the new files in full, and the code they rely on:
  - every write path in `store.py`: `append`, `supersede`, `set_props`, `create`, `_qualify_links`,
    `write_section`, `migrate`, `rename`, `_op` and `_queue`;
  - `leases.py` (`reserve`, `admit`), `migrate.py` (`KINDS`), and the error mapping in `cli.py` (`failure`) and
    `server.py`;
  - `api.py`: every write the CLI, HTTP and MCP make goes through `Store`, so they share the rules.
- **Gates:**
  - `ruff check`: clean. `ruff format --check`: 154 files formatted. `mypy`: no issues in 38 files.
  - `pytest tests/test_sources.py -p no:cacheprovider --basetemp <scratch folder>`: **38 passed, 1 failed**
    (M1).
  - I didn't run the full `pytest --cov` or `npm run check`.
- **Probes.** Scripts in a scratch folder outside the repo, each on a fresh copy of `tests/fixtures/vault`, calling
  `Store` directly:
  - body and property writes to a source while another agent holds a lease, with and without `wait` (M2);
  - a draft source without `url`, then `set-props` and a promotion by `rename` (M3);
  - `create` with `--prop type=…` (L1);
  - schema overrides with `required`, `editable_props` or `fixed_body` of the wrong TOML type (L2);
  - `set-props status` with a value that holds a newline and `---` (refused: "must be one line");
  - `new Date()` on the impossible dates the card might be given (L3).
- I changed nothing in the repository but this file.

**Summary.** 7 findings: **0 high, 3 medium, 4 low**.
- **The fixed body holds** on every tier for the writes an agent asks for. The `_finish` backstop catches anything
  that slips past. Rename, link rewrites and both migrations still reach a source, as the owner decided.
- **But the order of checks is wrong under `--wait`.** A refused body write, or a `set-props` of a fixed property,
  first waits out another agent's lease, then fails as a lease timeout (exit 3, HTTP 504) instead of the fix-it
  message (M2).
- **A draft source is a dead end.** It may leave required properties out, but `editable_props` then stops anyone
  adding them, and a promotion by `rename` isn't re-checked. The result is an active source with no `url` that
  Praetorium can't fix (M3).
- **One test depends on the date.** It passed on 2026-12-16 and fails from 2026-12-17 on, so the gate is red now
  (M1).
- **Smaller gaps:**
  - `create --prop type=source` makes a source with no body (L1);
  - the new schema keys aren't type-checked (L2);
  - the card shows an impossible date as a different real one (L3);
  - a few spec lines and a CSS comment are loose (L4).

**Verdict: ready once M1–M3 are fixed or answered.** M1 and M2 are local fixes. M3 needs an owner decision (options
below). Each fix should get a regression test named after it. The Lows can be fixed or go to the Backlog.

Severity, as in the earlier audits:
- **High:** a documented guarantee fails under ordinary use.
- **Medium:** wrong behaviour in plausible cases.
- **Low:** edge cases, gaps between docs and code, test gaps.

## What holds
Checked rather than taken from the reports:

- **Every tier shares the rules.** The CLI in both modes, `POST /ops/*` and MCP all call `Store`
  (`api.py:488-530`), and no other module writes a note (`atomic_write` is called only in `store.py`). So the store
  tests cover them, and the tier tests show the right exit code or status.
- **The body rule.**
  - `append`, `supersede` and `write` pass `body_op` to `_locked_note`, which refuses before `leases.admit` when
    `wait` is 0 (`store.py:180`).
  - The backstop in `_finish` (`store.py:261`) compares the text after the frontmatter, before and after, for any
    operation. So `set-props` can't change the body either.
  - A value holding a newline is refused by `frontmatter.edit` before it gets there (probe).
  - `set-props` can't change `type` on a source, so a source can't be turned into a type whose body is free.
- **The engine's own rewrites.** `rename`, `_qualify_links` (`create --shared-name`) and `migrate` write without
  `_finish`, so they reach a source's body, as the owner decided. Both migration kinds (`note-ids`, `block-ids`,
  `migrate.py:26`) keep the meaning. `rename` refuses a move out of `Sources/`, drafts included: that is a new
  `folder` violation.
- **Property rules.**
  - A missing property and a bad value are refused on `create` and on `set-props`.
  - A note that already breaks a rule can still be written.
  - Swapping one bad value for another is refused, since the value is part of the violation's key (`checks.py:84`).
  - Drafts skip `required` but not the value rules.
  - A bad rule in `[types.*.props]` is a `ValueError`: exit 1 from the CLI, `400 usage` over HTTP, as
    `schema.md` says.
- **URL safety in the card.**
  - `webAddress` parses with `new URL` and links only `http:` and `https:`, with `target="_blank"` and
    `rel="noopener noreferrer"`.
  - Everything else is text in `<code>`: a repo path, `javascript:`, `data:`, `file:`, or a scheme with tabs in it,
    which the URL parser removes before the protocol check.
  - The card's link has no `data-note`, so `clicks.ts` leaves it to the browser.
- **Rules from `CLAUDE.md`.**
  - The engine adds only `datetime` (standard library). The card's icons come from `lucide-react`, already a
    dependency.
  - No personal paths or names: I grepped the diff for the machine's, vault's and owner's names and found none.
    The agents in the tests (`Scout`, `Iris`, `Finch`) are invented, and the URLs are `example.com`.
  - The limits (fixed body, `editable_props`, required properties, value rules) are enforced in `Store` and
    tested, apart from the gaps below.
- **Specs.** `schema.md` ("Property rules", "Fixed bodies", "Sources"), `cli.md`, `http-api.md` and `mcp.md` match
  the code for the ordinary paths. The gaps are in M2, M3 and L4.

---

## Findings

### M1. `test_citations_over_http_and_mcp` depends on the date: it fails from 2026-12-17 on, so the gate is red. CONFIRMED (run)
`tests/test_sources.py:337` (`_check_cited`), called from `:362`.

`_check_cited` expects the superseded bullet to read `**Superseded 2026-12-16:**`, the test's fixed `TODAY`. The
store tests pass `today=TODAY`. The HTTP test supersedes through `POST /ops/supersede`, which takes no `today` and
stamps the engine's own date. It passed while the increments were built on 2026-12-16. Run on 2026-12-17:

```
AssertionError: assert '**Superseded 2026-12-16:** the wiki pattern replaces it. Source: [[2026-12-16 LLM Wiki]]'
in '- 2026-10-01: SQLite vacuum trick for busy timeout problems. **Superseded 2026-12-17:** the wiki pattern …'
1 failed, 38 passed
```

`pytest --cov` fails with it, on CI and locally, every day from now on, so the task can't pass the gate at commit.

**Fix:** in `_check_cited`, take the date the write used: pass it in (`date.today().isoformat()` for the HTTP
test), or match `**Superseded \d{4}-\d{2}-\d{2}:**`. Also check the other tier tests for the same coupling: none
failed today, but `test_mcp`'s `set-props` would also stamp the real date if it ever asserted it.

### M2. Under `--wait`, a write the source's rules refuse first waits out another agent's lease, then fails as a lease timeout, not with the fix-it message. CONFIRMED (probe)
`store.py:322` (`_op` queues before the lock), `:336-341` (`_queue`), `:180` (the body check, after the queue),
`:484-491` (`set_props`: `editable_props` checked after `admit`); `tests/test_sources.py:132`.

`test_the_body_rule_is_checked_before_another_agents_lease` says the agent "is told the real reason, not to wait for
a lease it could never use". That holds only with `wait=0`:
- with `wait > 0`, `_op` calls `_queue` before taking the lock, and `leases.reserve` waits for the lease;
- `_locked_note`'s body check runs only after the wait.

`set-props` of a fixed property is worse: its `editable_props` check comes after `_locked_note`'s `admit`, so it
loses to a lease even with `wait=0`.

**Probe.** A source, with a whole-note lease held by another agent:

| Call | Result |
|---|---|
| `append`, `wait=0` | `WriteRefused` at once: "its body is fixed once created…" ✓ |
| `append`, `wait=2` | `LeaseHeld` after 2.0 s: "Waited 2 s for Sources/Src.md#Src, and it is still busy…" |
| `supersede`, `wait=2` | `LeaseHeld` after 2.0 s |
| `set-props url`, `wait=0` | `LeaseHeld` at once: "…Retry with --wait SECONDS…" |
| `set-props url`, `wait=2` | `LeaseHeld` after 2.0 s |

So under a lease:
- the CLI exits **3**, not the **2** that `cli.md` and `schema.md` give;
- HTTP answers **504 timeout** (or **423**), not **409**;
- the message tells the agent to wait longer.

An agent that follows the hint waits for the lease, and is refused anyway once it ends. Leases on a source are
plausible: a person reading or fixing it by hand, or a rename of a note it links to. `--wait` is how agents write
under contention.

A smaller case of the same ordering: `write` without `--if-match` (`store.py:702`), a stale `if_match`, and
`append`'s bullet check (`:363`) all answer before the body rule. The agent fixes those first, only to be refused
for the body.

**Fix:** refuse before anything queues.
- `_queue` already treats a `WriteRefused` from `scopes(note)` as "don't queue" (`:340`). Each body write's
  `scopes` could raise the fixed-body refusal for a fixed-body type, so it never waits, and `_locked_note` then
  refuses under the lock with the right message.
- In `set_props`, check `editable_props` on the index's note before `_op` queues, and again under the lock before
  `admit`. Or pass `scopes=None` to `_locked_note` and call `admit` after the check.
- Move the `body_op` check ahead of the `if_match` comparison, and `write`'s `if_match` check after it.
- Tests: `test_m2_…` with a held lease and `wait=2` for `append`, `supersede` and `set-props url`. Each must be
  refused at once (well under the wait) with the fixed-body or `editable_props` message, exit 2 / `409`.

### M3. A draft source that leaves out a required property can never get it through Praetorium, and promoting it by `rename` leaves an active source without it. CONFIRMED (probe)
`checks.py:70` (drafts skip `required`), `store.py:484-491` (`editable_props` applies to drafts too), `:821`
(`rename` checks `before` and `after` with the same `drafts_ok=False`); `default_schema.toml`
(`editable_props = ["status"]`).

The plan lets drafts leave required properties out, and `cli.md` (`draft`) says so. But a source's
`editable_props` is `["status"]` whatever its folder or status, so nothing can fill the gap later. `rename` checks
the note before and after the move with drafts not exempt: a property missing in `Inbox/drafts/` is "already
broken", so the same gap in `Sources/` isn't new. The increment 1 report names this as a limitation ("promotion is a
person's review"), but the person can't fix it in Praetorium either. `docs/schema.md` doesn't say any of it.

**Probe:**

```
OK    draft source w/o url                 Inbox/drafts/D.md
FAIL  set-props url on the draft        -> set-props may change only its status, not url.
FAIL  set-props retrieved on the draft  -> set-props may change only its status, not retrieved.
OK    rename draft into Sources            Sources/D.md      (no url, retrieved or summary)
OK    set-props status=active              Sources/D.md
FAIL  set-props url after promotion     -> set-props may change only its status, not url.
```

The result is an active source in `Sources/` with no `url`, `retrieved` or `summary`. The card shows only "Gist".
Only a hand edit in Obsidian can fix it. The same applies to every future type that sets both `required` and
`editable_props` (Task 3k).

**Fix**, an owner decision. Any of:
1. **Promotion is checked:** `rename` out of `drafts_folder` checks `before` with `drafts_ok=True`, so a required
   property still missing is new in the target folder, and the move is refused with the fix-it message. A promoted
   note then always has them. This is wanted for 3k's types too.
2. **A draft can be completed:** `editable_props` doesn't bind a note in `drafts_folder`, or `set-props` may always
   add a required property that has no value yet (fill a gap, never change a value).
3. **A fixed-body type takes no gaps:** `draft` of a `fixed_body` type needs its required properties too, as it
   already needs its body. Simplest for sources, but it leaves 3k's case open.

Option 1 with option 2 or 3 closes it. Tests: `test_m3_…` for whichever is chosen. Say the rule in
`schema.md` "Fixed bodies" and in `cli.md` `draft`.

### L1. `create --prop type=…` overrides `--type`, so a source can be created with no body (and a note's type isn't the one checked). CONFIRMED (probe)
`store.py:570` (the body check uses `note_type`), `:589-591` (`"type": note_type, …, **props`: a `type` in props
wins).

`type` isn't in `PROTECTED_PROPS`, and `create` spreads `props` after `"type": note_type`. Probe:
`create("knowledge", "Fake", props={…url, kind, retrieved, summary…, "type": "source"}, folder="Sources")` with no
body succeeds. It writes `Sources/Fake.md` with `type: source` and the knowledge template's `## Gotchas` as its
body, which is now fixed: append is refused. The `create` event says `type: knowledge`. So "`create` and `draft`
need the body" (`schema.md`) holds only when the type comes from `--type`, on every tier. It takes an odd call,
but it is a limit enforced in code with a way round it.

**Fix:** refuse `type` in `props` on `create` and `draft` (code 2: "give the type with --type"), or refuse it when
it differs from `note_type`. Test `test_l1_…`.

### L2. The new per-type keys aren't type-checked: a string `required` or `editable_props` becomes one property per letter, and `fixed_body = "false"` fixes the body. CONFIRMED (probe)
`schema.py:138-150`.

`PropRule.of` checks `[types.*.props]` carefully, but the three new keys beside it are read with `bool(...)` and
`[str(v) for v in ...]`. Probes with a vault override:
- `required = "url"` → `required_props` is `['u', 'r', 'l']`. A create is refused with "needs a 'u' property
  (--prop u=...)", and three more like it.
- `editable_props = "status"` → `['s', 't', 'a', 't', 'u', 's']`, so `set-props status` is refused.
- `fixed_body = "false"` → `True`: the type's bodies are fixed.

These are easy mistakes in hand-written TOML, and the messages don't point at the schema. `schema.md` says a bad
rule is a schema error (a usage error). These aren't.

**Fix:** validate them where `_prop_rules` validates the props: `required` and `editable_props` a list of text,
`fixed_body` (and `dated_bullets`) a boolean, raising `ValueError` with `[types.<type>] <key> must be …`. Add
them to `test_a_bad_rule_in_the_schema_says_what_is_wrong`.

### L3. The card shows an impossible `retrieved` date, written by hand, as a different real date. CONFIRMED (node)
`ui/src/components/SourceCard.tsx:42-48` (`shownDate`), `:68`.

`shownDate` checks the shape `YYYY-MM-DD`, then trusts `new Date()`, which rolls an impossible day over:

```
2026-02-30 → Mar 2, 2026     2026-04-31 → May 1, 2026     2026-13-01 → Invalid (shown as written)
```

The engine refuses `2026-02-30` (`_is_date`), but hand edits in Obsidian aren't blocked, and the card's own comment
says it shows "the text as written when it isn't one". A reader is shown a date the note doesn't hold. Also,
`<time dateTime>` is set to whatever was written ("yesterday"), which isn't a valid `datetime`.

**Fix:** after parsing, check that `getFullYear()`, `getMonth() + 1` and `getDate()` give back the written parts.
Otherwise show the text, and set `dateTime` only for a real date. Add a case to "a kind or date written by hand
outside the rules is shown as written".

### L4. Loose spec lines and a misplaced comment.
- **A vault with its own `[types]` loses `source`.** `load_schema` replaces whole top-level tables
  (`schema.md:4-5`, `schema.py:213`), so a vault whose `.praetorium/schema.toml` defines any `[types.*]` gets no
  `source` type (probe: only `knowledge` left). The live check passed on a copy of the real vault, but "Sources"
  should say that a vault with its own types table must copy `[types.source]` in.
- **The example reads as the default.** `schema.md:36-44`'s `[types.knowledge]` example now shows
  `editable_props = ["status"]` and a `level` rule. The lines above it give defaults (`dated_bullets = true  #
  default`), so these read as the knowledge type's defaults, and anyone copying the block blocks every
  `set-props` but `status`. Use a made-up type, or say "for example".
- **"Drafts are exempt" is wider than the code.**
  - `missing-prop`'s row says drafts are exempt (`schema.md:64`). But `set_props`, `append` and `supersede` call
    `_finish` without `drafts_ok`, so removing a required property from a draft is refused.
  - A promotion by `rename` isn't re-checked (M3).
  - The row should say "`create` and `draft` of a draft", or the code should pass `drafts_ok=True` for notes in the
    drafts folder.
- **The refusal message is clumsy for an empty list.** With `editable_props = []`, it says "set-props may change
  only its none" (`store.py:488`).
- **A comment now heads the wrong block.** In `markdown.css:508`, the comment "a note's properties (read-only), and
  who wrote it" now sits above the new `.source-card` block. `.note-properties` has lost its comment. Move the new
  block above that comment.
