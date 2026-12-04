# Vault schema

Praetorium checks every write against a machine-readable schema. The default ships in the package
(`src/praetorium/default_schema.toml`). A vault overrides it with `.praetorium/schema.toml`. Overriding is
all-or-nothing per top-level table: a vault that defines `[bullets]` replaces the whole default `[bullets]` table.

The schema describes rules a vault's human-readable guide (such as its `Schema.md`) already states, so agents
can't drift from them.

## Tables
```toml
[vault]
skip_dirs = ["Templates", ".obsidian", ".praetorium", ".git", ".trash"]  # never indexed
active_statuses = ["active"]          # searched by default; other statuses need status: or --all
drafts_folder = "Inbox/drafts"        # where `draft` writes; its notes skip the folder rule

[bullets]
start_pattern = '^(\d{4}-\d{2}-\d{2}|Task \d+):'   # every bullet must match
max_words = 60                        # superseded bullets may run longer
superseded_marker = "**Superseded"

[summary]
max_chars = 200

[recall]                              # what `search --recall` (the recall hook) attaches to a message, or nothing
limit = 2                             # bullets attached at most
min_words = 2                         # distinct message words the bullet's own text must contain
min_strength = 1.6                    # those words' IDF, summed, over ln(1 + bullets): about 1 per rare word
relative = 0.75                       # a runner-up must score at least this share of the best
skip_types = ["moc"]                  # note types never attached (catalogs repeat their notes' summaries)

[types.knowledge]
folders = ["Knowledge"]               # a folder, "" for the vault root, or "Parent/*" for one folder inside Parent
headings = ["Gotchas", "How-to", "Reference"]   # fixed headings, in order
dated_bullets = true                  # default; catalogs (moc) set false because their bullets are links
template = "Templates/Knowledge.md"   # optional; default Templates/<type>.md when it exists
```

`[recall]` is checked when a recall search runs: `limit` and `min_words` at least 1, `min_strength` at least 0,
`relative` from 0 to 1, `skip_types` type names; a bad value is a usage error (exit 1). Retune it from the
retrieval eval ([eval](eval.md)) rather than from one message: `min_words` and `min_strength` mean the same in a
vault of any size, so a vault rarely needs to change them.

`headings` is used three ways:
- `append` may create a missing section only if its heading is listed, and puts it in its listed position;
- `create` writes all of them when the type has no template;
- fixed headings that are present must keep their listed order.

## Checks
Every write checks the whole resulting note (`src/praetorium/checks.py`):

| Code | Rule |
|---|---|
| `unknown-type` | `type` is one of the schema's types |
| `folder` | the note's folder matches one of its type's `folders` (drafts in `drafts_folder` are exempt) |
| `summary-length` | `summary` is at most `max_chars` characters |
| `heading-order` | fixed headings that are present keep their order |
| `bullet-start` | each top-level bullet starts with `start_pattern` (unless the type sets `dated_bullets = false`) |
| `bullet-length` | each bullet has at most `max_words` words, unless superseded |

**Only new violations refuse a write.** The check runs on the note before and after the write, and the write is
refused only for violations that weren't there before (compared by rule and by what they concern, such as a bullet's
text). Notes written by hand before the engine existed may already break rules; agents can still add to them, but
can't add new breaks. New notes (`create`, `draft`) must pass every rule.

## Default types
| Type | Folders | Fixed headings |
|---|---|---|
| `moc` | vault root | none |
| `project` | `Projects` | Summary, Stack, Where things live, Decisions, Gotchas, Related |
| `digest` | `Projects/*` | none (named after the codebase's areas) |
| `knowledge` | `Knowledge` | Gotchas, How-to, Reference |
| `agent` | `Agents` | Summary, Responsibilities, Notes |
| `report` | `Inbox` | Report, Reply |
