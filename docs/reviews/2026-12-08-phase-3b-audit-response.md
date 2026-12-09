# Response to the Task 3b audit

This answers `2026-12-08-phase-3b-audit.md`, finding by finding. Every finding is accepted, and none is disputed. Most
are fixed; the rest are documented or moved to another issue. The owner approved the plan as Increment 4 on
2026-12-08. For L5, the owner chose to mark role matches rather than only document them.

**How the fixes were checked:**
- Each fix has a regression test named after its finding. Python tests are called `test_<finding>_…`; Vitest and
  Playwright tests start with the finding's id ("L2: …").
- Some fixes were also checked the other way: with the fix undone, their tests fail.
  - **L4:** without the check on the resolved path in `_file`, 4 of the 8 new tests fail: `Templates.`,
    `Templates%20`, `Templates.%20.` and the short name. The other four are already refused by the check on the path
    as written.
  - **L2:** two undos.
    - Without the retry, "L2: a refresh that fails is tried once more…" fails.
    - With the old rule that refetches only for notes under `Agents/`, 7 tests fail: 6 trigger cases and "L2: a note
      outside Agents/ made a profile by set-props is picked up".
- The others weren't undone one by one. Their tests set up the audit's cases and assert the opposite of what it
  observed:
  - L1: the audit's `STRASSE` and ligature probes;
  - L3: a failed image, then a new version;
  - L5: an agent named after its role;
  - L6: a retired profile sharing a role.

## Low
| Finding | Status | What changed |
|---|---|---|
| L1 the engine and the UI fold letter case differently | Fixed | `profile_for` folds with `str.lower()`, which is JavaScript's `toLowerCase()`, and the profile list is sorted by the same folding. `cases.json` gains `Straße`/`STRAßE` (a match on both sides), `STRASSE` and the `ﬁ` ligature, which `casefold()` would match and neither side now does. Tests: `test_l1_letter_case_is_folded_as_javascript_folds_it`; Vitest "L1: letter case is folded as the engine folds it…"; and every case in `cases.json` on both sides. |
| L2 live refresh misses some changes to the profile list | Fixed | `touchesProfiles` asks for the profiles again after any `create`, `draft`, `set-props`, `write`, `rename`, `migration` or `external_change`, in any folder, debounced as before. A note can become a profile through its properties or its whole text, inside the engine or outside it, and a profile may live in any folder. `append` and `supersede` change only a note's body, so they count only for a known profile. The `Agents` constant is gone. A refetch that fails for any reason other than a `401` is tried once more after `RETRY_MS[0]`. When the stream reopens after a drop, the client asks for the profiles again. Tests (Vitest): "L2: a note outside Agents/ made a profile by set-props is picked up", "L2: a refresh that fails is tried once more, and the stream reopening asks again", and new trigger cases in "which events change the profiles". |
| L3 a replaced or newly added avatar image doesn't show until a reload | Fixed | Each profile now carries `avatar_version`: the file's version tag, the same one `/files` sends as its `ETag` (`files.version`, shared by both). The UI puts it in the image's URL (`/files/<path>?v=<tag>`; `/files` ignores the query), so a replaced image is a new URL. `Avatar` remembers a failed load by URL, so a new version is tried again. No event reports an image, so an open page also asks `/agents` once a minute (`PROFILES_EVERY_MS`); `docs/http-api.md` says so. Tests: `test_l3_a_replaced_avatar_gets_a_new_version`; Vitest "L3: the image's URL carries its version, and an image that failed is tried again under a new one", "L3: an open page asks for the profiles every minute…", and "L3: a version tag goes in the query…". The smoke test checks the versioned URL against the fake engine. |
| L4 the short-name and trailing-dot refusals have no test; a hard link is served | Fixed (tests); hard links documented | Two new tests. `test_l4_trailing_dots_and_spaces_dont_reach_a_skipped_folder_or_another_type` covers `Templates.`, `Templates%20`, `Templates.%20.`, `.praetorium.`, `finch.png.`, `finch.png%20` and `notes.pdf.`, and runs everywhere. `test_l4_a_short_name_doesnt_reach_a_hidden_or_skipped_folder` takes the 8.3 names of `.praetorium` and `Templates` from `GetShortPathNameW`; it runs on Windows and skips on a volume that makes no short names. `docs/http-api.md` explains that trailing dots, trailing spaces and short names resolve to the real name, which is checked. It also says a hard link is the same file under a second name and is served under the name it has in the vault, since making one needs write access to the vault's disk. Refusing `st_nlink > 1` wasn't done: it is hardening, not a fix, as the audit says. |
| L5 a role match shows another agent's profile, with nothing to say it's a guess | Fixed (the owner's choice: mark role matches) | `/agents` says how each match was made: `profile_by` is `"name"`, `"role"` or `null`. `profile_for` and `profileFor` return the profile and how it was found. In the hub, a role match keeps the profile's color but shows the agent's own initials, never the profile's image, in a dashed ring (`.avatar-by-role`). Its tooltip says "matched by role: Finch". The presence row's title column reads "dev · by role: Finch" instead of the profile's title. The spec says so. Tests: `test_l5_agents_says_how_each_profile_was_found`; Vitest "L5: a profile found by role lends its color, not its image or letters, and says so" and "L5: an agent whose profile was found by its role is marked…" (App); the smoke test checks keeper, which has Warden's role. |
| L6 smaller points | Fixed or documented, point by point | **File headers:** `server.FILE_HEADERS` holds the fixed headers of a vault file, and `_file` sends them in a loop. The fake engine reads the same dict from `ui/e2e/fixtures/csp.json`, and `test_l6_the_fake_engine_sends_the_engines_file_headers` keeps the two equal. **Wording:** the Agents screen, its empty state, `docs/http-api.md`, `docs/schema.md` and the `AgentProfile` comment say "notes with `type: agent`, usually in `Agents/`". **Retired profiles:** each profile has `active` (false when `status` is set and isn't one of the schema's `active_statuses`). A retired profile is still found by its name but doesn't count for a role, on both sides. Tests: `cases.json` (Forge and a retired Rook share `build`), `test_l6_a_retired_profile_doesnt_count_for_a_role`, and Vitest "L6: a retired profile…". `docs/schema.md` lists `status`. **Screen readers:** wherever the name is written beside the avatar (every row today), the avatar is `aria-hidden` and keeps its tooltip (`decorative`). Tests: Vitest "L6: beside a written name the avatar is hidden from screen readers…"; the agents-screen App test asserts no `img` role is left. **Light theme:** noted on #32, the light theme's issue, since there is no light theme to fix yet. **`HEAD` with the cookie:** documented. The `405` row now says it applies with the bearer token, and that with the cookie the answer is `401`, as the cookie opens only reads. **`/agents` cost:** documented in "Agent profiles". Each call reads the index and resolves every profile's links; the UI asks only after a change (debounced) and once a minute; don't poll it in a tight loop. |

## Outside these changes
- **#39** (a writer let in from the queue shows `reading`): already a Backlog issue, from the live check.
- **`dated_bullets` on the `agent` type** (the live check's open question): the owner chose to turn it off. A
  profile's bullets are standing duties, not dated lessons. `append` now respects the type's setting too: before,
  it always asked for a date. Test: `test_a_profile_takes_plain_bullets_and_knowledge_still_needs_dated_ones`; with
  the schema line removed, it fails.
- **Property rules for `type: agent`** (checking values such as `color` and `avatar` when an agent writes them):
  not built in 3b. They would be a new schema feature for every type. The owner had it filed as an issue to build
  before the end of Phase 3: #40, Task 3i.
- **MCP tools and CLI listing agents:** neither lists agents, so there was nothing to update, as the audit says.
