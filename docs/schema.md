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

[bullets]
start_pattern = '^(\d{4}-\d{2}-\d{2}|Task \d+):'   # every new bullet must match
max_words = 60
superseded_marker = "**Superseded"

[summary]
max_chars = 200                       # Phase 2: checked on create and set-props

[types.knowledge]
folders = ["Knowledge"]               # Phase 2: create/rename must keep the note in one of these
headings = ["Gotchas", "How-to", "Reference"]   # fixed headings, in order
```

`headings` serves two purposes in Phase 1:
- `append` may create a missing section only if its heading is listed there;
- the new section goes in its listed position.

## Default types
| Type | Folders | Fixed headings |
|---|---|---|
| `moc` | vault root | none |
| `project` | `Projects` | Summary, Stack, Where things live, Decisions, Gotchas, Related |
| `digest` | `Projects/*` | none (named after the codebase's areas) |
| `knowledge` | `Knowledge` | Gotchas, How-to, Reference |
| `agent` | `Agents` | Summary, Responsibilities, Notes |
| `report` | `Inbox` | Report, Reply |
