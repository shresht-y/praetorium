# Concept art

Six screens that set the hub UI's layout (owner decision 2026-12-06, `PLAN.md` "Owner decisions"). The agents, notes
and repositories in them are made up.

**Layout only, not colors (owner decision 2026-12-09).** The images keep their original palette, near-black with a
purple accent, which read as Obsidian's. The UI uses the Synapse palette instead, with Grey Matter and Brainbow as
further presets (Task 3d; `ui/src/theme/presets.ts`). Take the arrangement of each screen from the art, and every
color, font and the mark from the built UI.

| Image | Screen | Built in |
|---|---|---|
| [live-graph.webp](live-graph.webp) | Live graph: presence rings by state (reading, editing, waiting), the agents panel, the selected note's lease and queue | Task 3c |
| [search.webp](search.webp) | Search: filter menus, why each result matched, a preview with Summary, Links and Full note tabs | Task 3f |
| [notes.webp](notes.webp) | Notes: folder tree, reading view, properties with the agents who wrote the note, "On this page" and backlinks | Task 3e |
| [agents.webp](agents.webp) | Agents: the list and a profile page | Tasks 3b and 3g (read-only); editing in Phase 4 |
| [activity-log.webp](activity-log.webp) | Activity log: events in words, filters, a detail panel | Task 3g |
| [manager-inbox.webp](manager-inbox.webp) | Manager inbox: reports, evidence, a proposed change as a diff | Phase 4 |

What they share, built in Task 3a: the left rail (graph, search, notes, agents, inbox, activity), a breadcrumb bar
that starts with the vault's name, a dark theme, and monospace for times, paths and roles.

The images are illustrative. Where they disagree with `PLAN.md`, the specs in `docs/` or a task's issue, the written
behaviour wins. Buttons that write (Edit, Change avatar, new note) are shown disabled until the phase that builds them.
