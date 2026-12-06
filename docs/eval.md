# Retrieval eval

`prae eval <cases.toml>` runs a set of messages through `search` and measures what comes back. It answers one
question: given a message, does search return the bullet that should come first, and nothing when nothing fits?
The per-message recall hook attaches what search returns, so the eval measures what search hands the hook, before
the hook's own limits (its cap on a message's length, and dropping bullets already attached in the session).

Two case sets exist:
- `eval/recall.toml` over the made-up vault in `eval/vault`, kept in this repository, with `recall = true`. CI runs
  it (`tests/test_eval.py`); its gate is the current result, so a change that makes recall worse fails CI.
- A private set over a real vault, kept in that vault's own repository (for example `eval/recall.toml` at the vault
  root, which Obsidian and the index ignore since it isn't markdown). Real messages and bullets never go in this
  repository.

## Case file
```toml
[search]            # passed to every search; optional
recall = true       # search as the recall hook does (`search --recall`): what it would attach, or nothing
unit = "bullet"     # bullet (default), section or note; not with recall
limit = 2           # at most this many results
budget = 600        # optional token budget
all = false         # include non-active notes and superseded bullets

[gate]              # optional; exit 5 when any is missed
hits = 18           # at least this many cases whose expected bullet comes first
found = 18          # at least this many whose expected bullet is returned at all (first or late)
false_attaches = 0  # at most this many `nothing` cases that returned anything
median_tokens = 200 # the median answer must be under this many tokens

[[case]]
q = "the message, as someone would type it"
note = "SQLite"     # the note, by path or title, as `read` takes it
match = "busy_timeout = 5000"   # text only one bullet of that note contains (case-insensitive)

[[case]]
q = "a message about the same note"
note = "Knowledge/SQLite.md"
block = "b-bm25"    # or the bullet's block ID, instead of `match`

[[case]]
q = "a message nothing in the vault answers"
nothing = true
```
Unknown tables and keys are usage errors (exit 1), so a misspelt gate can't pass silently.

Before any case runs, every label is checked against the vault: its note must exist, and its `match` must appear in
exactly one bullet of that note (or its `block` must exist). All bad labels are reported together, with exit 1.
Labels use text rather than line numbers, so they survive edits elsewhere in the note.

## Verdicts and metrics
| Verdict | Meaning |
|---|---|
| `hit` | the expected bullet is the first result |
| `late` | it was returned, but not first |
| `miss` | it wasn't returned |
| `empty` | a `nothing` case returned nothing (correct) |
| `false attach` | a `nothing` case returned something |

The summary reports `hits` (of `should_hit`), `found` (hits plus late), `late`, `misses`, `false_attaches` (of `should_be_empty`), the
`median_tokens` of the answers that returned something (an answer is all of a case's results, as `search`'s
`tokens` counts them), and the `p50_ms` and `p95_ms` time per search. The text report shows, for every case that
isn't a hit or correctly empty, what came first instead.

`--json` prints `{summary, gate: {checked, failed}, cases: [{case, q, expected, verdict, rank, tokens, ms,
results}]}`.

## Running it
- Direct mode: `prae eval eval/recall.toml --vault eval/vault`.
- Client mode (`PRAETORIUM_URL` set): the same cases go through the engine's `/search`, so the run includes HTTP.
- Each search is logged as a `search` event, like any other, under the caller's identity. Run it on a copy of a
  real vault when those events shouldn't join the real log.
