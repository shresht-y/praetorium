---
type: reference
status: active
summary: What this fixture vault is for: the hub's reading view renders it as Obsidian does.
---
# Render fixtures

The hub's reading view (Task 3e) renders these notes, and the UI's tests pin what it renders
(`ui/src/notes/markdown.test.ts`). Open this folder as a vault in Obsidian to compare, note by note:

- [[Links]]: wikilinks, aliases, headings, blocks, markdown links, links to the web, links to nothing yet.
- [[Callouts]]: types, titles, folding, nesting.
- [[Blocks]]: block IDs, tags, highlights, comments, task lists, footnotes, tables and code.
- [[Embeds]]: notes, sections and blocks shown in place, a note embedding itself, two that embed each other
  ([[Ping]] and [[Pong]], in `Loop/`), and images (`Diagram.svg`).
