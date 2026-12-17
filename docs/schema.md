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
active_statuses = ["active"]          # searched by default; other statuses need status: or --all. A note with no
                                      # status (missing, blank or not text) counts as "active": the same rule for
                                      # search, the graph's `active` and a profile's (audit 3h L4)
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
required = []                         # default; properties its notes must have (see "Property rules")
fixed_body = false                    # default; true fixes the body once created (see "Fixed bodies")
                                      # editable_props: unset by default, so set-props may change any property

[types.example]                       # a made-up type showing the optional keys: not a default
folders = ["Examples"]
required = ["owner"]                  # a list of property names
editable_props = ["status"]           # a list: the only properties set-props may change
fixed_body = true                     # true or false, never in quotes

[types.example.props]                 # optional: rules for property values (see "Property rules")
level = { one_of = ["low", "high"] }
```

`required` and `editable_props` must be lists of property names, and `fixed_body` and `dated_bullets` must be
`true` or `false`. Anything else is a schema error (a usage error, exit 1) naming the type and the key, so a bare
`required = "url"` isn't read as one property per letter.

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
| `missing-prop` | each of the type's `required` properties has a value (see [Drafts](#drafts-and-required-properties)) |
| `prop-value` | each property with a rule in `[types.<type>.props]` has a value the rule accepts |
| `summary-length` | `summary` is at most `max_chars` characters |
| `heading-order` | fixed headings that are present keep their order |
| `bullet-start` | each top-level bullet starts with `start_pattern` (unless the type sets `dated_bullets = false`) |
| `bullet-length` | each bullet has at most `max_words` words, unless superseded |

**Only new violations refuse a write.** The check runs on the note before and after the write, and the write is
refused only for violations that weren't there before (compared by rule and by what they concern, such as a bullet's
text). Notes written by hand before the engine existed may already break rules; agents can still add to them, but
can't add new breaks. New notes (`create`, `draft`) must pass every rule. A `prop-value` break is told apart by its
property and value, so changing one bad value to another is a new break.

## Property rules
A type lists the properties its notes must have in `required`, and rules for their values in
`[types.<type>.props]`, one inline table per property (added in Task 3i for sources; Task 3k extends the vocabulary
for agent profiles):

| Rule | Accepts |
|---|---|
| `format = "text"` | one value, not a list |
| `format = "date"` | a date, `YYYY-MM-DD`, that exists |
| `one_of = ["a", "b"]` | one of the listed values |

A rule may combine `format` and `one_of`; every rule takes one value, not a list. A property with no value is left
to `required`. The refusal names the property and what it accepts: `Property 'kind' of a 'source' note must be one
of article, paper, gist, report, conversation, not 'blog'.` A rule the engine doesn't know, a `format` it doesn't
know or an empty `one_of` is a schema error, reported by the first write after the schema is loaded (a usage error,
exit 1), whatever the type of the note it writes.

## Fixed bodies
A type with `fixed_body = true` keeps the body its notes were created with (everything after the frontmatter):
- `create` and `draft` need the body (`--body` or `--stdin`), and a draft needs the type's required properties too,
  since neither can be filled in later;
- `append`, `supersede` and `write` are refused (code 2) with a message that says to cite the note from another
  note's bullet instead, or to create a new one; so is any other write that would change the body;
- `editable_props` limits what `set-props` may change (for a source, only `status`);
- these refusals come first: before the write's other checks (`--if-match`, the bullet's shape) and before any wait
  for another agent's lease, so `--wait` never waits for a write that can't happen (exit 2, HTTP `409`; audit 3i M2);
- `rename` still moves it, and the engine's own rewrites still reach its body, since they keep its meaning: links
  rewritten when a note it links to is renamed or a shared name is qualified, and block IDs added by
  `migrate block-ids` (owner decision 2026-12-16);
- edits made outside Praetorium (in Obsidian) aren't blocked; the watcher records them as outside changes.

## Drafts and required properties
- `draft` may leave a type's `required` properties out, unless the type fixes its body: then nothing could add them
  later, so a draft needs them as `create` does (owner decision 2026-12-17). Values given are checked either way.
- A note leaving the drafts folder (promoted by `rename`) must have them: the move is refused, code 2, while one is
  missing, and says which. A move within the drafts folder is still a draft's.
- A draft's other writes follow "only new violations": a property it never had may stay missing, but one it has
  can't be removed.

## Default types
| Type | Folders | Fixed headings | Dated bullets |
|---|---|---|---|
| `moc` | vault root | none | no: its bullets are links |
| `project` | `Projects` | Summary, Stack, Where things live, Decisions, Gotchas, Related | yes |
| `digest` | `Projects/*` | none (named after the codebase's areas) | yes |
| `knowledge` | `Knowledge` | Gotchas, How-to, Reference | yes |
| `agent` | `Agents` | Summary, Responsibilities, Notes | no: a profile lists standing duties |
| `report` | `Inbox` | Report, Reply | yes |
| `source` | `Sources` | none; the body is fixed once created | no: its bullets summarise the source |

## Sources
A source (Task 3i) is a note with `type: source` in `Sources/`, named `<date> <title>` by convention (the engine
doesn't add or check the date): a faithful summary of an outside source in the vault's own words, plus its link,
never the full text (owner decision 2026-11-30). For the fleet's own reports the link is the repo path or run record
that holds the report. Its body is fixed once created ([Fixed bodies](#fixed-bodies)); only `status` may change.
Bullets in other notes cite it with `Source: [[<date> <title>]]`, so its backlinks show what was learned from it.
Ingest uses the existing writes: `create` the source, then `append` or `supersede` the bullets that cite it.
A vault whose `.praetorium/schema.toml` has its own `[types.*]` tables replaces the default types, `source` included,
so it copies `[types.source]` (and its `[types.source.props]`) from `src/praetorium/default_schema.toml` to keep it.

| Property | Holds | Rule |
|---|---|---|
| `url` | the link: a URL, or a repo path or run record for a report | required, one value |
| `kind` | `article`, `paper`, `gist`, `report` or `conversation` | required, one of these |
| `retrieved` | when it was read | required, a date |
| `summary` | the usual `summary` | required |

```
prae create --type source --title "2026-12-16 LLM Wiki" --prop url=https://example.com/llm-wiki --prop kind=gist \
  --prop retrieved=2026-12-16 --prop "summary=An idea file for LLM-kept wikis." --stdin < summary.md
prae append "Knowledge/LLM wikis" --section Reference "2026-12-16: wikis die of upkeep. Source: [[2026-12-16 LLM Wiki]]"
```

## Agent profiles
An agent's profile is a note with `type: agent`, usually `Agents/<Name>.md`. Its name is the name the agent runs under
(`PRAETORIUM_AGENT`), so the hub can show who is acting. The body says what the agent does and links its loop
template. Its bullets needn't be dated (`dated_bullets = false`): Responsibilities are standing duties, not events;
date a bullet in Notes when it records a change ("2026-12-08: moved from `build` to `test`"). Profiles are read-only
in the hub until Phase 4. Properties, all optional:

| Property | Holds | Example |
|---|---|---|
| `role` | the legion role (loop) it runs; several agents may share one | `vault` |
| `title` | a human-readable title, shown instead of `role` | `Vault maintainer` |
| `reports_to` | a link to the profile of the agent it reports to | `"[[Iris]]"` |
| `color` | its identity color, `#rgb` or `#rrggbb` | `"#f5a623"` |
| `avatar` | an image in the vault: a path or a link (png, jpg, gif, webp, avif or svg) | `Agents/avatars/finch.png` |
| `summary` | what it does, in a sentence (the usual `summary`) | `Keeps engineering notes current.` |
| `status` | the usual `status`; a profile whose status isn't active (one of `active_statuses`) is retired: still found by its name, but not by its role | `retired` |

Writes don't check these values. `GET /agents` ([HTTP API](http-api.md#agent-profiles)) gives only checked ones:
a color that isn't hex, an avatar that isn't a servable image, or a `reports_to` that reaches no profile is left
out, and the hub shows an initials badge in a color derived from the name instead.
