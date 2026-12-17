# Task 3e audit: Notes, the reading view and the quick switcher

Date: 2026-12-11. Scope: issue #27's changes on `phase-3-hub-ui`, uncommitted on top of `16451bd`:
- the engine: `src/praetorium/api.py` (the `render` read with `properties`, `outline` and `resolved`; `aliases` on
  `/graph` nodes; `role` on versions), `server.py` (`r_note`), `docs/http-api.md`, `docs/events.md`, and their tests
  (`tests/test_api.py`, `test_server.py`, `test_ui_fixtures.py`);
- the UI: `ui/src/notes/` (`markdown.ts`, `highlight.ts`, `anchor.ts`, `reader.ts`, `tree.ts`, `current.ts`,
  `recent.ts`, `fuzzy.ts`, `clicks.ts`, `settled.ts`), `components/` (`NotesScreen`, `NoteBody`, `NoteProperties`,
  `NoteSide`, `FolderTree`, `QuickSwitcher`, and the `Shell`, `TopBar`, `ScreenView`, `GraphScreen`/`GraphPanel`
  wiring; `NoteDialog` removed), `styles/markdown.css` and `shell.css`, `theme/readability.ts`, `answer.ts`,
  `api.ts`, `hooks.ts`;
- tests and fixtures: `tests/fixtures/render/`, `tools/record_events/record_graph.py`, `render.json`,
  `ui/e2e/fixtures/notes.json` and `backlinks.json`, the snapshots in `ui/src/notes/__snapshots__/render/`, the
  Vitest files, `ui/e2e/fake-engine.ts`, `smoke.spec.ts`;
- `ui/scripts/check-licences.ts` (the argparse exception), `ui/vite.config.ts` (Shiki's chunks), `package.json` and
  the lockfile, and the rebuilt `src/praetorium/ui_dist/`.

Every `file:line` refers to the working tree as reviewed.

**Method.**
- I read `CLAUDE.md`, `docs/engineering/workflow.md`, issue #27 (the approved plan, the owner's answers, the six
  increment reports and the live check comment), the live check report `local/task3e/report/report.md`, and every
  changed or new source file above, plus the engine code they rely on (`parse.py`'s link, heading and frontmatter
  parsing, `links.py`'s resolver, `index.py`'s `note`/`outlinks`, `store.py`'s rename, the observer rule in
  `identity.py`/`server.py`, `UI_CSP`).
- `npx vitest run` in `ui/`: **22 files, 340 tests passed**. pytest on the three changed test files
  (`-p no:cacheprovider`, `--basetemp` outside the repo): **105 passed**. I did not rerun `npm run check`, Playwright
  or the full Python gate; increment 6 and the live check report them green.
- `vite build` into a scratch folder: **byte-identical** to the `ui_dist` in the tree (`diff -r`), so the committed
  build is what this source makes. A second scratch build with a different vendor split measured L2.
- Probes, from a scratch folder outside the repo, importing this tree read-only (Vitest under jsdom with the repo's
  `src/test/setup.ts`, and Node 24 for the pure modules):
  - an XSS sweep of 32 hostile inputs through `renderNote` and `renderInline` (raw HTML, `javascript:`/`vbscript:`/
    `data:` links in every spelling markdown-it accepts, attribute breaking through wikilink targets, aliases, image
    sizes, callout types, fence info, tags, task marks, footnotes, comments, autolinks, reference links), each output
    parsed in a `<template>` and searched for script-like elements, `on*` attributes and script URLs;
  - renderer edge cases (prototype-named callouts, footnotes in properties and section embeds, headings the engine
    reads differently, comments across paragraphs, reference links, web images, task marks);
  - the live parts, against the test fake engine and event stream: a write to a note with an embed (M3), a rename
    that rewrites the open note's links and a note created for an unresolved link (M2), and, through `App`, a rename
    of the note open in Notes while another screen is shown (M1);
  - the switcher's ranking and marks (M4, L8).
- I changed nothing in the repository but this file.

**Summary.** 16 findings: **0 high, 4 medium, 12 low**.
- **Safety holds.** Every XSS probe came out inert: raw HTML is text, markdown-it refuses `javascript:`, `vbscript:`
  and non-image `data:` URLs before our rules see them, every value our rules interpolate is escaped (one isn't, but
  can't carry text: L5), and only targets the engine resolved get an `href` at all. Shiki writes `innerHTML` only from
  its own escaped tokens, through the JavaScript regex engine, so the CSP is unchanged.
- **Rendering matches the plan** on everything the fixtures pin. The gaps are at the edges: headings the engine and
  the renderer read differently (L6), reference links (L7), web images (L1), footnote ids (L3), and properties
  rendered as markdown (L4).
- **The live parts are where it falls short.** A note is read again only when an event names it, and when it is, the
  whole body is rebuilt:
  - a rename that rewrites its links, or a note created or deleted elsewhere, leaves its links and embeds stale (M2);
  - each re-read blanks and refetches every embed, folds callouts back and drops Wrap (M3);
  - a rename of the note open in Notes pulls the reader into Notes from whatever screen they're on, and overwrites
    that screen's history entry (M1).
- **The switcher's live-check fix holds only for one-word names:** an exact multi-word title or alias still ranks
  below longer titles holding it (M4).

**Verdict: not ready until M1–M4 are fixed or answered.** None is a safety problem. M1 and M3 are what someone
watching agents work would meet first; M2 and M4 are the same kind of gap as the live check's two fixes. Each fix is
small and local (suggested below) and wants a regression test named after it. The Lows can be fixed or go to the
Backlog. Still open from the increments, and not findings here: the owner's choice on the argparse exception, the
bundle size (see L2 for a correction to the numbers), whether to hide a first H1 that repeats the title, and the
owner's second look at `tests/fixtures/render/Blocks.md` in Obsidian.

Severity, as in the earlier audits: **High** = a documented guarantee fails under ordinary use; **Medium** = wrong
behaviour in plausible cases; **Low** = edge cases, gaps between docs and code, test gaps.

## What holds
Checked rather than taken from the reports:
- **No HTML from notes reaches the page.** `markdown.ts:41` sets `html: false`, so raw HTML and HTML blocks are text.
  `<!-- … -->` and `%%…%%` are hidden by our rules (`:319-359`) and nothing inside them is rendered; an unclosed
  comment is shown as text (probed). markdown-it's `validateLink` drops `javascript:`, `vbscript:`, `file:` and
  `data:` other than four image types before any token exists, in every case and entity spelling probed, and for
  reference definitions and `<…>` destinations too. `markdownLinks` (`:224-291`) then leaves a URL with a scheme as
  it is (a new tab, `noopener noreferrer`), and gives a vault target an `href` only when the engine resolved it, so
  `//host/x` or `../../etc` without a resolution gets no `href`.
- **Every interpolation is escaped** with markdown-it's `escapeHtml`: wikilink text and targets, aliases, image alt
  text, `data-*` values, tag names, task marks, fence languages, callout types and titles (the title is rendered by
  `md.renderInline`, so it is markdown without HTML). Sizes are `Number`s. Code is escaped before it is split into
  lines. The one unescaped value is a callout's kind, which comes from a fixed table (L5).
- **`innerHTML` is set in four places**, all from these renderers:
  - `NoteBody.tsx:98` and `NoteProperties.tsx:50`, `:56` (React's `dangerouslySetInnerHTML`, with `renderNote` and
    `renderInline` output);
  - `anchor.ts:53` (a `<template>`, so nothing in it loads or runs);
  - `highlight.ts:145` (Shiki's tokens, each escaped by `escapeHtml` at `:113`, `:126` and wrapped in a span whose class
    is a CSS-variable role matched by `[a-z-]+`).
- **Shiki under the CSP.** `createJavaScriptRegexEngine` compiles grammars to `RegExp` objects (no `eval`, no
  WebAssembly), and its core and grammars are `import()`ed chunks from `/app/assets/`, which `script-src 'self'`
  allows. The e2e test watches the console for CSP violations while Shiki colours a block (the live check saw none).
- **The render read.** `api.py:258-263` adds `properties`, `outline` and `resolved` only with `render`; agents'
  payloads are unchanged (tested). `resolved` maps each `outlinks` target to its `dest`; `links.py` resolves wikilinks
  and markdown links with the same function and the source note as the only context, so "one target, one
  destination per note" holds, including relative markdown links. The key the UI computes matches the engine's for
  wikilinks (`split_subpath` and `splitTarget` both split at the first `#` and trim) and for markdown links (markdown-
  it's percent-encoding, undone by `decodeURIComponent`, gives what `urllib.parse.unquote` gives, `<…>` and `%`
  included). The outline is `_outline`, shared with the summary tier, so the acceptance criterion's token costs are
  equal by construction, and the live check measured them equal on the five longest real notes.
- **The hub's reads stay unlogged.** The render read, `/versions` and `/backlinks` go through the same `observed`
  request rule as Task 3a's reads (`server.py:1027`, `identity.py:35`); the live check's event count is the evidence.
- **Embeds stop.** Depth is counted per nesting (`NoteBody.tsx:91`, `MAX_EMBED_DEPTH = 5`), and a note already on
  the chain (`:125`) is shown once with a notice, so neither a self-embed nor a cycle (A embeds B embeds A) recurses.
  Anchor search skips embedded notes' headings and blocks (`anchor.ts:9-12`).
- **The licence exception is narrow and checked.** `NOT_BUNDLED` applies to one path at one licence, and its marker
  survives minification: `ArgumentParser` occurs in two of argparse's string literals (error messages), not only in
  identifiers. The bundle doesn't contain it.
- **The build is current** (byte-identical, above), and the diff and new files hold no personal paths, names or vault
  content.

---

## Medium

### M1. An agent's rename of the note open in Notes pulls the reader into Notes from any other screen. CONFIRMED (probe)
`ui/src/components/NotesScreen.tsx:136-138`; `ui/src/notes/current.ts:79-89`; `ui/src/components/Shell.tsx:55-59`.

On the desktop, dockview keeps a screen's pane mounted while another is in front, so the Notes screen's `NoteReader`
keeps watching the event stream. When the note open there is renamed, it calls
`openNote(renamedTo, { replace: true })`, which:
- replaces the **current** history entry (whatever screen it is) with the note's new URL;
- dispatches `NAVIGATE_EVENT`, on which the shell makes the screen named by the URL active.

So someone watching the graph or the activity log while an agent renames that note is taken to Notes, mid-task,
and the entry for the screen they were on is gone from history.

Probe (`App`, desktop layout): open `Knowledge/SQLite.md` by URL, click Activity log in the rail (`/app/activity`),
then deliver a `rename` event to `Knowledge/SQLite engine.md`. Afterwards `location.pathname` is
`/app/notes/Knowledge/SQLite%20engine.md`, the breadcrumb reads `devVault › Notes › Knowledge › SQLite engine`, and
`history.length` is still 2: the Activity entry was overwritten. Renames are ordinary agent work (`prae rename`, the
MCP tool), and the note left open in Notes is often the one agents are working on.

**Fix.** Following a rename should change which note the Notes screen holds, not which screen is shown:
- add a `followRename(path)` to `current.ts` that sets the current note and remembers it;
- when the URL is a notes URL, it also `replaceState`s it, and dispatches no `NAVIGATE_EVENT` unless Notes is the
  screen in front.

Test: a Vitest test in `App.test.tsx` named after the finding (`M1: …`) that repeats the probe and expects
`/app/activity` and its breadcrumb to stay, and the Notes screen to show the new name when picked.

### M2. A note is read again only when an event names it, so renames, new notes and deletions elsewhere leave its links and embeds stale. CONFIRMED (probe)
`ui/src/notes/reader.ts:209-226`; `ui/src/components/NotesScreen.tsx:132-133`; `ui/src/components/NoteBody.tsx:127`;
`src/praetorium/store.py` (rename: one event, `detail.rewritten`).

`resolved` is computed when the note is read. Three ordinary changes alter where its links lead without any event
whose `note` is the open note:
- **A rename that rewrites its links.** The engine rewrites `[[Old]]` to `[[New]]` in every referrer and versions
  them, but records one event, for the renamed note, with the referrers in `detail.rewritten`. The open note isn't
  read again, so it still shows `[[Old]]` with `href=/app/notes/Old.md` (a click recovers only while the rename
  event is in memory, through `renamedTo`), its hover preview says the note "isn't in the vault any more", and an
  embed of `Old` keeps the text it had and never updates again (its `noteVersions` stops at the rename).
- **A note created for an unresolved link.** `[[Someday]]` and `![[Someday]]` stay "Not written yet" after an agent
  creates `Someday.md`.
- **A linked note deleted outside Praetorium.** Its links stay live and lead to the "isn't in the vault" page.

Probes (NotesScreen with the test engine and stream): after `rename Old.md → New.md` with
`rewritten: ["Host.md"]`, `Host.md` was read once in all (no re-read), and its link still had `href=/app/notes/Old.md`;
after `create Someday.md`, no re-read and both unresolved spans remained. Each lasts until the open note is next
written or the page reloads. The plan's increment 2 says the note "reads again when a write, rename or outside edit
touches the note"; the rewrite is such a touch, and the issue asks for links resolved as the engine resolves them.

**Fix.**
- In `noteVersions`, count a `rename` whose `detail.rewritten` holds the path as a change to it.
- For creations, renames and deletions of other notes, read the open note (and each embed) again when the event's
  note, its `renamed_from`, or its file name could be one of its targets: a `dest` in `resolved`, or the base name
  of a target that resolved to `null`. Simpler and still cheap: read it again after `useSettledChange` when a
  `create`, `rename` or deleting `external_change` arrived, as the backlinks already do.
- Tests for the three cases above.

### M3. Each re-read rebuilds the whole body: embeds blank and refetch, folded callouts close again, Wrap is lost. CONFIRMED (probe and reading)
`ui/src/components/NoteBody.tsx:85-107`.

`Markdown` renders its HTML into a `div` keyed by the HTML (`key={html}`), so any change to the text replaces the
`div` and everything in it, and the embeds are portals into slots of the old `div`. On a re-read after an agent's
write:
- **every embed is unmounted and mounted again.** React makes a new portal when its container changes, so
  `NoteEmbed`'s `useNoteAnswer` starts from `null`, the embed shows nothing, and the embedded note is fetched again
  even though it didn't change. Probe: a note with `![[Inner]]`, then a write event for the host; `Inner.md` was
  read twice, and a `MutationObserver` saw the page with **no** `.embed-content` at all between the two renders.
  With embeds above the reading position the text jumps by their height, which defeats the "a re-read doesn't jump
  the scroll" guarantee from increment 3;
- **every `<details>` callout returns to its written fold state** (a callout the reader opened closes), because the
  open state lives in the replaced DOM;
- **Wrap** (a class on the replaced code block) is lost, and code is shown uncoloured until Shiki colours it again.

The same happens inside each embed when its note changes. Agents append often, so in the hub's main use (watching
notes being written) this is constant churn.

**Fix.**
- Keep embeds across re-renders: key the portals by slot identity that survives (for example, keep a cache of
  `NoteEmbed` answers by `path#anchor` in the reader, or lift `useNoteAnswer` for embeds into a map that
  `NoteEmbed` reads, so a remount starts from the last answer instead of `null`).
- Carry the reader's state across: before replacing the `div`, record which callouts (by `data-line` or index) are
  open and which code blocks are wrapped, and reapply after; or render callouts' open state and Wrap from React state.
- Tests: an embed's text stays in the DOM across a host write and isn't fetched again; an opened callout and a
  wrapped block stay so.

### M4. The exact-match bonus never applies to a multi-word name, so the live check's ranking fix holds only for one-word titles and aliases. CONFIRMED (probe)
`ui/src/notes/fuzzy.ts:44`, `:82`.

The query's spaces are removed (`wanted`, `:44`), but the bonus compares the number of letters matched with the
length of the text **with** its spaces (`marks.length === lower.length`, `:82`). A text with a space can never be
matched "whole", so `EXACT` is never added to it, though the comment at `:31` says "case and spaces aside".

Probe (invented notes): with `Home` (alias `release notes`), `Alpha - Release notes` and `Beta - Release notes`,
typing `release notes` lists both titles first (45.70, 45.69) and Home's exact alias third (43.03); typed with
different case and doubled spaces, the same. With a one-word alias (`catalog`) the bonus works and the alias comes
first. The live check found this with a one-word alias; multi-word aliases are at least as common.

**Fix.** Decide "whole" on normalised text, not on positions: `normal(query) === normal(text)`, where `normal`
lower-cases and collapses (or removes) whitespace, then add `EXACT`. A test named after the finding with a
multi-word alias, and one with a multi-word title typed with other spacing.

---

## Low

### L1. Images on the web are emitted as `<img>`, which the engine's CSP refuses. CONFIRMED (probe and reading)
`ui/src/notes/markdown.ts:233-240`; `src/praetorium/server.py:131-135`.

`![cat](https://example.com/cat.png)` keeps its `src` (the scheme branch `continue`s before anything else), and
`UI_CSP` allows images only from `'self'`, `data:` and `blob:`. The reader sees a broken image and the console logs a
CSP violation, the kind the e2e test treats as a failure (the fixtures just have no web image). Obsidian shows these
images. Allowing them would let a note's author learn who reads it and when, so keeping the CSP is right; the page
should say what it does instead of failing.

**Fix.** For an image with a scheme other than `data:`, render a link (`Image: cat ↗`, new tab, `noopener
noreferrer`) instead of an `<img>`, and say so in the renderer's header and in `docs/http-api.md` next to the CSP. A
test, and a web image in the render fixtures.

### L2. Shiki's regex engine dependencies ride in the always-loaded vendor chunk. CONFIRMED (build and probe)
`ui/vite.config.ts:25`.

The vendor group excludes only `shiki/` and `@shikijs/`. Shiki's own dependencies (`oniguruma-parser`,
`oniguruma-to-es`, `regex`, `hast-util-to-html` and its helpers) match `node_modules` and land in `vendor`, which
every page loads: strings unique to `oniguruma-parser` ("Quantifier value unsupported in Oniguruma") are in
`vendor-CU6JUy-s.js` and in no Shiki chunk. A scratch build that also keeps those packages out of `vendor` makes it
**1197.9 KB instead of 1286.3 KB** (−88 KB loaded on every page), with Shiki's `core` chunk 32 KB larger.

Two related corrections for the owner's bundle-size decision:
- increment 4 said the vendor chunk "grew by about 88 KB (markdown-it and its plugins)"; against `16451bd` it grew
  by 194 KB (1092.0 → 1286.3 KB), about half of it this leak;
- the build now prints Vite's "chunks larger than 1200 kB" warning, which `chunkSizeWarningLimit: 1200` was set to
  keep quiet.

**Fix.** Make the vendor test exclude what only Shiki imports: a function test that excludes ids under Shiki's
dependency tree, or a second group `shiki-deps` loaded only by the lazy chunks. Rebuild, and recheck the size.

### L3. Footnote ids clash, and section embeds keep references to footnotes they don't show. CONFIRMED (probe)
`ui/src/notes/markdown.ts:57`, `:63`; `ui/src/components/NoteProperties.tsx:50`, `:56`; `ui/src/notes/anchor.ts:62-68`.

The per-note `docId` keeps an embed's footnotes apart from the host's, as intended. It doesn't cover:
- **a property with an inline footnote** (`summary: Text^[aside]`): `renderInline` renders a whole footnotes
  `<section>` inside the property's `<span>`, with ids `fn-<docId>-1` and `fnref-<docId>-1`, the same as the body's
  first footnote. Clicking either finds the first in the document;
- **the same note twice on one page** (two embeds of it, or an embed and a hover preview): identical ids;
- **a section or block embed**: `sectionOf` takes the heading's siblings up to the next heading, so footnote
  references come along but the footnote list at the end of the note doesn't. The references point at nothing, or
  at the same note's list elsewhere on the page.

**Fix.** Give each rendering its own `docId` (the note's plus a counter or the embed's chain), have
`renderInline` drop the footnote tail (or render properties without the footnote rule; see L4), and in
`sectionOf` append the footnotes referenced from the section.

### L4. Property values are rendered as full inline markdown; Obsidian shows text properties as written. CONFIRMED (probe)
`ui/src/components/NoteProperties.tsx:49-58`.

`renderInline` turns `2*3*4` into `2<em>3</em>4`, `==x==` into a highlight, `^[x]` into a footnote (L3), backticks
into code and `#word` into a tag. Obsidian's properties view shows a text value as typed, with only links (and
URLs) made live. Summaries and descriptions are where agents write free text with `*` and `_`.

**Fix.** Render property values with a small inline pass that recognises only wikilinks, markdown links and bare
URLs (the existing rules on a markdown-it instance with everything else disabled), escaping the rest. A test with
`2*3*4` and a link in one value.

### L5. Callout types named like `Object.prototype` members get a nonsense kind. CONFIRMED (probe)
`ui/src/notes/markdown.ts:480`, `:513`.

`CALLOUT_KINDS[type] ?? "note"` reads inherited properties: `> [!constructor]` gives
`data-callout-kind="function Object() { [native code] }"` and `> [!__proto__]` gives `"[object Object]"`, so the
callout gets no family style instead of the note style an unknown type should get. The kind is interpolated
without `esc()`; it can't carry author text, so this isn't exploitable, but it is the only unescaped value.

**Fix.** `Object.hasOwn(CALLOUT_KINDS, type) ? CALLOUT_KINDS[type] : "note"` (as `highlight.ts:79` already does),
and `esc(meta.kind)`.

### L6. The engine and the renderer read some headings differently. CONFIRMED (probe)
`src/praetorium/parse.py:20`, `:367-370`; `ui/src/notes/markdown.ts:391-401`.

- `## Foo ^bar`: the engine's heading (and the outline's entry) is `Foo ^bar`; the renderer strips the block ID and
  names the heading `Foo`. The outline entry's click and `[[Note#Foo ^bar]]` find nothing.
- A heading indented by one to three spaces, and a setext heading (`Title` over `===`), are headings to markdown-it
  but not to the engine: they're drawn as headings, but missing from the outline and its token costs, and a
  `[[Note#Title]]` link the engine reports as having no such section scrolls to it here.

**Fix.** Pick one reading per case and apply it on both sides (the engine is the reference for links and costs):
for example, the renderer keeps `^bar` in `data-heading` when the engine does, and renders indented and setext
headings as the engine sees them, or the engine learns them. A fixture line for each in `Blocks.md`.

### L7. Reference-style links to a note show as "Not written yet". CONFIRMED (probe)
`ui/src/notes/markdown.ts:266-271`; `src/praetorium/parse.py:28`.

`[the note][n]` with `[n]: Target.md` is a link to markdown-it, but the engine's `MDLINK` finds only inline links, so
`resolved` has no key for it and the renderer marks it unresolved, even though `Target.md` exists. (Obsidian's reading
view follows them.)

**Fix.** Either the engine indexes reference definitions as links (so backlinks see them too), or the renderer draws
an unresolved reference link as plain text rather than "Not written yet". A fixture line.

### L8. The switcher underlines the wrong letters when a title has a character outside the BMP before the match. CONFIRMED (probe)
`ui/src/notes/fuzzy.ts:261-296`; `ui/src/components/QuickSwitcher.tsx:28`.

`fuzzyMatch` records UTF-16 positions (`indexOf`, `charAt`), while `Marked` walks code points (`Array.from`).
Probe: `db` in `🗄️ Database` gives marks `[4, 8]`; `Marked` underlines the two `a`s, not `D` and `b`. Case mapping can
shift positions the same way (`İ` lower-cases to two units). Emoji in note titles are not rare.

**Fix.** Work in code points throughout (`Array.from(text)` and `Array.from(text.toLowerCase())`, comparing per
code point), or have `Marked` use UTF-16 indices. A test with an emoji title.

### L9. The jump to a heading happens before the embeds and images above it are filled. CONFIRMED (by reading)
`ui/src/components/NoteBody.tsx:41-63`.

`go(false)` scrolls to the anchor once the note's HTML is in place. Embeds are fetched afterwards and images load
lazily without a height unless one was written, so content above the target grows after the scroll and pushes the
target down, out of view on a note with embeds above it.

**Fix.** Scroll again (once) when the embeds above the target settle, for example from a `ResizeObserver` on the
body until the first user scroll, or set `scroll-margin` and re-`reveal` after embeds report loaded. A test with an
embed above the target heading.

### L10. Accessibility details. CONFIRMED (by reading)
- **The switcher loses its keyboard after a click inside it** (`QuickSwitcher.tsx:170`): a click on the dialog's
  padding, the status line or the help moves focus to `body`, and the keys are handled only on the input, so Escape
  and the arrows stop working until the input is clicked. Fix: `onMouseDown` on the dialog that prevents default
  outside the input (as the options do), or handle keys on the dialog.
- **The hover preview is `role="dialog"` that no keyboard can reach** (`NoteBody.tsx:287`): a screen reader may
  announce a dialog that appears on pointer rest and can't be entered. As pointer-only extra (the owner kept it off
  touch), it's better without a role, `aria-hidden` or as a non-modal popup without the dialog role.
- **"Copied" isn't announced** (`clicks.ts:21-27`): the button text changes, but nothing is a live region. Fix: a
  visually hidden `role="status"` in the toolbar.
- **Ctrl+O depends on `event.key`** (`QuickSwitcher.tsx:20-22`): on a non-Latin keyboard layout `key` is the local
  letter, so the browser's Open File dialog opens instead. Also accept `event.code === "KeyO"`.

### L11. Docs and dev setup lag the code. CONFIRMED (by reading)
- `ui/README.md:33-40` lists the fake engine's routes without `/versions`, `/notes/{note}/backlinks` and `/files`,
  which `e2e/fake-engine.ts:422`, `:443` and `:450` now serve (its own header lists them).
- `ui/vite.config.ts:32-35`: the dev proxy has no `/files`, so images in notes don't load under `npm run dev`.
- The reading view's user-facing interface lives only in code and the issue: the address
  `/app/notes/<path>#<heading path or ^block>` (the hash is the anchor, decoded), Ctrl/⌘+O, and the recent list
  (the last 100 notes opened, in this browser's storage). `docs/http-api.md`'s hub UI section, where `?theme=` went
  after the 3d audit, is the place for a short paragraph.

### L12. Small things and test gaps
- **A failed Shiki load is cached for the session** (`highlight.ts:86`, `:107`): a rejected `core()` or grammar
  promise stays in `highlighter`/`loading`, so after one network failure (or an engine upgrade that renames the
  hashed chunks under an open tab) code stays plain until a reload. Drop the cached promise on rejection.
- **The hover delay isn't tested** (`NotesScreen.test.tsx:396-438`): nothing checks that no preview opens before
  400 ms, or that a pointer passing over a link (out within 400 ms) opens none, so a change to either timing
  passes. Two assertions with fake timers would pin both.
- **No tests for M1–M4's cases** (each fix should add one, named after the finding).
- **The render fixture vault has no cross-note loop or depth chain** (`tests/fixtures/render/Embeds.md`): both are
  covered only in jsdom (`NotesScreen.test.tsx:238`), never in Chromium against the real engine's answers. A pair of
  notes embedding each other would put the cycle notice in the snapshots and the e2e test.
- **Noticed, related to the known frontmatter bug:** nothing more to add to the multi-line YAML finding the live check
  reported, beyond L4 (once values are read whole, properties will show them as markdown unless L4 is fixed).
