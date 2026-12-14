# Response to the Task 3f audit

This answers `2026-12-13-phase-3f-audit.md`, finding by finding. On 2026-12-13 the owner approved four fix
increments (issue #28), each reported there:
- **A, the explanation's fields:** M2, L2, L3, L6.
- **B, the recall explanation:** L1, L7, L12, and the first part of L8.
- **C, the screen:** M1, L4, L5, L9, L10, L11, and the rest of L8.
- **D:** this file and the checks below.

The owner decided three points:
- **L1:** the engine decides each check, and the inspector shows its decisions.
- **L7:** a real `over_budget` verdict, not a line in the docs.
- **L10:** an invalid budget means no budget.

**How the fixes were checked:**
- **Each fix has a regression test named after its finding.**
  - Python tests start `test_<finding>_…`.
  - Vitest tests start "audit 3f <finding>: …".
- **Each fix was also checked the other way:** with it undone, its test fails.
  - **The engine:** M2, L2, L3 and L6 with their old code put back; L7 with the `over_budget` line switched off.
    L1's engine tests fail without the fix because `checks` doesn't exist.
  - **The UI:** M1, L4, L5, L9, L10, and both L11 fixes to the search screen (the copy announcement and
    `aria-invalid`), each undone in turn.
  - **Not undone in turn:** the agents bar's spoken text (L11) and the inspector's checks (L1).
    - The bar's tests assert text the old code never produced ("sage, Editing SQLite").
    - The inspector's tests feed it checks that its old comparison of numbers would contradict.
- **The L12 tests cover behaviour that was already right,** so they pass on either version: near misses agree with
  the rule and come in BM25 order, and the `CANDIDATES` cap.
- **A live re-check passed on 2026-12-14** on a fresh copy of the real vault. It is reported on #28, with its evidence
  in the git-ignored `local/`.
  - **It reran the first live check's scripts:** parity holds on 54 of 54 engine comparisons, and on 27 of 27
    messages on the screen and in the inspector.
  - **It checked each finding on the real vault:**
    - every candidate's `checks` against its verdict, and its ticks on screen (219 candidates, 526 ticks);
    - the budget cut;
    - 53 aliases typed bare;
    - M2 on 10 notes;
    - regexes in an `OR`;
    - each screen fix, with agents working through `prae`.
  - **It found one more case of M2**, fixed (see M2).
  - **It led to one doc addition:** the verdict is the first reason recall had, in the order it checks, so `checks`
    may show an `over_limit` or `below_best` candidate failing a later check too.

## Medium
| Finding | Status | What changed |
|---|---|---|
| M1 coming back to Search by the rail drops the query from the URL | Fixed | The rail now treats Search as it treats Notes. `searchPath()` in `search/state.ts` gives the address of the search the screen last showed, and the shell pushes that address when Search is picked, not a bare `/app/search`. A reload or a copied link after Activity → Search shows the same search. Test: "audit 3f M1: back on Search by the rail, the URL names the search again, so a reload or a link shows it" (`App`, on the desktop; without the fix the URL is `/app/search`). |
| M2 an exact alias hides every other alias match | Fixed | `_why` in `search.py` always weighs the aliases. With an exact alias, `alias` lists the query words found in the *other* aliases, through the same `porter unicode61` tokenizer the index uses (`_found_in`). So a word the exact alias accounts for isn't listed twice, even by its stem, and a word only another alias holds is listed. The audit's probe now gives `exact_alias: [SQLite]`, then `alias: [engine]`. `http-api.md` now says that `exact_alias`'s words are the aliases as written. Tests: `test_m2_an_exact_alias_leaves_the_other_words_that_matched_aliases_listed` (the audit's probe), `test_m2_a_word_an_exact_alias_holds_isnt_listed_again_as_alias` and `test_m2_a_word_matching_the_exact_alias_only_by_its_stem_isnt_listed_again_as_alias`. **The live re-check found one more case:** a query word that was an exact alias and also a word of another alias (`atlas` beside `cloud atlas`) was listed twice. `alias` now leaves out every word the exact aliases hold, stems included, as the audit's fix asked. Test: `test_m2_a_word_the_exact_alias_holds_isnt_listed_as_alias_though_another_alias_has_it_too` (it fails without the fix). |

## Low
| Finding | Status | What changed |
|---|---|---|
| L1 the inspector's ticks compare rounded numbers | Fixed (the engine decides) | Recall records each candidate's three checks as it makes them, on unrounded numbers: `checks: {words, strength, score}`, each `true`, `false` or `null` when not weighed (a paragraph's words and strength, or the score before anything was attached). The API sends `checks` with the hub's attached results and near misses; agents never see them, since `printed` is unchanged. The inspector shows the engine's checks, and compares numbers itself only for an answer without `checks`. When a value failed its check but rounds up to the threshold, the inspector says so instead of showing the threshold beside a cross. The check reads "just under 1.60 (1.6 needed)". The verdict reads "Its words' strength is just under the 1.6 needed", and likewise for the score. `http-api.md` documents `checks` and, after the live re-check, the order verdicts come in. Tests: `test_l1_each_candidates_checks_are_the_rule_as_recall_compared_it_unrounded` (every eval message), `test_l1_the_api_carries_each_candidates_checks_and_agents_never_see_them`, "audit 3f L1: a value just under its threshold never reads as reaching it" (the audit's 1.596 against 1.6, and a score just under 75% of the best) and "audit 3f L1: the ticks are the engine's checks, not a comparison of rounded numbers". |
| L2 a regex or scope in one OR branch is given as the reason for every result | Fixed | Each `Regex` and `Scope` is tested against the hit's own unit with `query.holds`, the predicate `accepts` uses. A hit lists only those that hold for it. `http-api.md` says so. Tests: `test_l2_a_regex_on_one_side_of_an_or_is_named_only_for_the_hits_it_matched` (the audit's `compost OR /chocolate/`) and `test_l2_a_scope_is_named_only_for_the_hits_it_holds_for`. |
| L3 an unquoted query isn't an exact alias when the alias holds a stop word | Fixed | Both sides are compared without stop words: `_key` lower-cases the tokens and drops the parser's `STOPWORDS`, unless every token is a stop word. So `the lock manager` and `"the lock manager"` both find the exact alias `The Lock Manager`. `http-api.md` says "stop words aside, as the query drops them". Test: `test_l3_an_alias_holding_a_stop_word_is_exact_when_typed_without_quotes`. |
| L4 the underline is off by one per emoji | Fixed | `ErrorSpan` indexes the query by code points (`Array.from`), as the engine counts. Test: "audit 3f L4: the error underline counts characters as the engine does, so an emoji before the error is one" (the audit's probes). |
| L5 the filter menus misread a regex with a space | Fixed | `topLevelTokens` in `search/terms.ts` reads a regex as the engine's parser does. It starts at a `/` at the start of a token or after `(`, `-` or `:`, and runs to a `/` followed by a space, a parenthesis or the end, with `\` escaping the next character. So `/a repo:b/` is one token: a menu neither reads the `repo:b` inside it nor rewrites it. `/etc/hosts` is still a word. Test: "audit 3f L5: a regex with a space is one token, read as the engine reads it, and a menu never cuts it". |
| L6 `why` reads a second snapshot | Fixed | `Api.search` parses the query first, then runs the search (or recall) and `why` in one `with self.index.snapshot():`. One correction to the audit: `snapshot()` wasn't quite reentrant, since it called `sync()` before checking `in_transaction`. It now checks first, so an inner snapshot joins the outer one without syncing. Its docstring says so. Test: `test_l6_a_write_between_the_search_and_its_explanation_leaves_every_hit_its_reason`, where a second `Api` writes a matching bullet between the two. |
| L7 a bullet the budget cut is in neither list | Fixed (a verdict) | After `fit`, the bullets the rule attached but the budget cut join the near misses with the verdict `over_budget`. The list is re-sorted into BM25 order (`search.by_rank`) and still holds at most `NEAR_MISSES` (8). The inspector labels it "Over the budget" and explains it: "It passed every check, but the answer's token budget was already spent." `http-api.md` lists the verdict. Test: `test_l7_a_bullet_recall_attached_but_the_budget_cut_is_an_over_budget_near_miss`, plus an inspector test for the sentence. |
| L8 docs lag the code | Fixed | **`http-api.md`'s hub section:** now has a **Search** entry with the search screen's addresses. They are `/app/search?q=…&unit=section&budget=N&all=1` with defaults left out, and `/app/search?recall=1&q=<message>`. The entry also covers how the address follows the screen without adding history, what a bare `/app/search` or the rail shows, and that the screen asks with `why=1&printed=1`. **`ui/README.md`:** lists the fake engine's `/search` route and `e2e/fixtures/search.json`, among the recorded answers. **`http-api.md`'s near misses:** a paragraph's `words` is `null`, not absent. **`filter`'s words:** written plainly, the key lower-cased and quotes dropped, as `_filter_text` writes them. |
| L9 the Links tab lists attachments as notes | Fixed | The tab keeps only destinations that are notes (`.md`). Test: the preview test's note embeds `![[flow.png]]`, which resolves to `Attachments/flow.png`, and the tab lists only the two note links. |
| L10 the budget field keeps a budget it doesn't show | Fixed (no budget) | Text that isn't a budget means no budget, as an empty field does. Typing `x` after `120` searches without a budget and drops `budget=` from the URL. The field is still marked invalid. Test: added to "the unit, the budget and superseded text are the CLI's flags, kept in the URL". |
| L11 accessibility details | Fixed | **The agents bar:** its visually hidden text carries `activity(agent)` ("Warden, Editing Git"), and so does "+N more" for each agent behind it. **Copying the answer:** "What an agent would get" has a polite status region that says "Copied the answer." or, when the browser refuses, "Couldn't copy: the browser refused."; that failure was silent before. **`aria-invalid`:** set on the query box only when the engine refused the query (a 400), not for a network failure or a 500. Tests: the bar's spoken text in `ActiveAgents.test.tsx` and the e2e smoke test, the "Copied" test, "audit 3f L11: a copy the browser refuses is said, not silent" and "audit 3f L11: only a query the engine refused is marked invalid, not an engine that failed". |
| L12 test gaps | Fixed | **The rule's other verdicts:** `test_l12_below_best_and_over_limit_misses_agree_with_the_rule_and_come_in_bm25_order` runs over every eval message, at the vault's `limit` and at 1. It checks each `below_best` against `relative × best`, each `over_limit` against the limit reached, and the near misses' order. **The cap:** `test_l12_recall_examines_at_most_candidates_bullets` sets `CANDIDATES` to 3. **M1 and M2, L1 to L5:** each has its own test, above. |

## Not covered, for the owner
- **The recall hook's own text.** The owner decided (2026-12-13) to change nothing now. The inspector shows `prae
  search --recall`'s print, as its caption says. Showing the hook's own formatting stays a possible separate idea,
  outside this task.
