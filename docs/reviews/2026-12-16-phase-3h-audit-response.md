# Response to the Task 3h audit

This answers `2026-12-16-phase-3h-audit.md`, finding by finding. On 2026-12-16 the owner approved three fix
increments (issue #44), each reported there:
- **Increment 7, the regions:** M1, L3, and L6's hidden tab and unresolved-target doc.
- **Increment 8, drag and presence:** L2, L1, and L6's in-flight request and late avatar.
- **Increment 9, the engine and the tests:** L4 and L5.

All six findings are fixed. None is disputed. Two fixes go beyond the audit's suggestion:
- **M1:** measuring on screen showed the fallback placement, not the stale names, was the larger problem.
- **L1:** the suggested fix, keeping the backlog at its own time, still flashed a save made under 900 ms before the reload.

One L5 item turned out to be redundant code, and was removed rather than tested.

**How the fixes were checked:**
- **Each fix has a regression test named after its finding.**
  - Python tests start `test_l4_…`.
  - Vitest and Playwright tests start "audit <finding>: …".
  - L5's strengthened browser drag test keeps its name; the new assertions cite the audit.
- **Each fix was also checked the other way:** with it undone, its test fails. The undos, one at a time:
  - **M1:** `relabel` returning the old names; the text-first fallback; and each trigger in turn (zoom step, resize, pick).
  - **L1:** the backlog rule, both in the unit test and on a reload in the browser.
  - **L2:** the click slop set to 0.
  - **L3:** a dot's reach set to 0.
  - **L4:** the three old rules put back.
  - **L5:** the anchors left free; the inner cap removed; the late write's mark removed.
  - **L6:** the hidden-tab check removed; the `killed` check in `animate` removed.
- **The last full checks, on 2026-12-16, after increment 9:**
  - the Python gate (ruff, format, mypy, pytest): 1110 passed, 9 skipped, coverage 95.88%;
  - `npm run check` in `ui/`: Vitest 641 tests in 40 files, licences allowed, every page 1481.3 KB of 1536 KB, Playwright 53 passed. The rebuilt `ui_dist` is in the tree.
  - At 5,000 notes:
    - drag physics, 95th percentile 6.0 ms;
    - region builds, worst 7.1 ms;
    - name re-placing, worst 3.0 ms;
    - zoom restyles, under 10 ms.

---

## M1. Region names placed once, for the screen of the moment. Fixed (increment 7)
- **The fix:** `renderer.ts` now places the names again (`regions.ts` `relabel`, the tint kept, timed as `praetorium:region-labels`) when:
  - the zoom changes a step;
  - the pane is resized;
  - a note's `selected`, `hub`, `size` or `label` changes.

  This runs under the same 250 ms throttle as the regions. A pane with no size yet now assumes the usual scale.
- **What measuring on screen found:** the audit's probe counted grid cells, as the placement does. I checked text and dots in screen pixels instead, over 50 layouts each of several densities.
  - Names left in place after a 2× zoom out rarely touched a dot: 0 to 10 of 100.
  - After a 2× zoom in they never did, thanks to the margins.
  - Re-placed names did worse in crowded layouts (14 of 100 at 110 notes). When no spot was clear, the fallback took the box with the fewest taken cells anywhere in it, so text could land on a dot.
  - The fallback now minimises what lies under the text first, then the margin, then the distance to the region's middle. Re-placed names now do at least as well as names left in place (1 vs 2 of 100 at 110 notes).
- **Tests:**
  - `regions.test.ts` "audit: region names on screen › m1: zoomed out, the names are placed again…": in a crowded layout the names left in place touch notes, and the re-placed ones don't. It fails with `relabel` undone, and with the text-first fallback undone.
  - `smoke.spec.ts` "audit m1: the region names are placed again after a zoom out, and after a note is picked": a pick, a zoom out and a smaller window each place the names again. Each trigger was removed in turn, and the test failed each time.
  - `performance.spec.ts` budgets the re-placing at 5,000 notes (worst 3.0 ms).
- **Docs:** `events.md` (Regions) says when the names are placed again.

## L1. A reload within 5 s replayed the last flashes and hops. Fixed (increment 8)
- **The fix:**
  - The event client records the newest event the page started from (`backlog` in its snapshot).
  - `presence.ts` `arrived` times every item up to it at least `ARRIVAL_WINDOW_MS` before the page saw it, so it is drawn as already played.
  - Live events after the backlog still play from when they arrive.
- **Why not the audit's suggestion:** seeding `seen` with the backlog at its own time still let a save under 900 ms old at reload draw the end of its flash, and a hop still be on its way. The browser test caught this.
- **Cost:** trails and glows from the backlog fade at most 5 s early.
- **Tests:**
  - `presence.test.ts` "audit l1: the backlog the page started from is drawn as already played however recent, and what follows it plays";
  - `smoke.spec.ts` "audit l1: a page reloaded just after a save and a hop doesn't flash the note or replay the hop", which records every value the overlay takes from the reloaded page's first frame.
- **Docs:** `events.md` (Flash on save).

## L2. A click with any pointer movement started a drag. Fixed (increment 8)
- **The fix** (`renderer.ts`): a press becomes a drag only once the pointer has moved `CLICK_SLOP_PX` (4 px) from where sigma's drag began. Below that, letting go is a click:
  - the note is picked and put back where it was;
  - nothing is held, settled or saved, and refreshes aren't held.

  This follows the audit's second suggestion, deferring the drag, which also avoids loading d3-force for a click.
- **Test:** `smoke.spec.ts` "audit l2: a click that moves a pixel or two picks the note, and starts no drag".
- **Docs:** `events.md` (Drag).

## L3. A name's room ignored a note's dot size. Fixed (increment 7)
- **The fix:**
  - `RegionNote` gains `radiusPx`: the dot as drawn at this zoom, plus the halo for the picked note.
  - A note takes the cells its dot covers on every side.
  - With the M1 fallback, names touching a dot in crowded layouts with hubs at 5 px a cell went from 34 to 22 of 100, and from 15 to 7 of 100 in a tighter one. The rest are layouts with no clear spot at all.
- **Test:** `regions.test.ts` "audit: region names on screen › l3: a hub's dot, drawn wider than its cell, keeps a name off it in a small pane", over five layouts where the old room touched a hub. It fails with the reach undone.

## L4. `/graph` and search disagreed on a note with no status. Fixed (increment 9)
- **The fix:** one rule, `Schema.is_active(status)`, used by search's default filter, `/graph`'s `active` and `/agents`' profile `active`.
  - A note with no status, whether missing, blank or not text, counts as status `active`. This is search's rule, as proposed to the owner.
  - Under the default schema nothing changes, except that a blank `status`, which `/graph` already treated as none, is now found by search too.
  - Under a schema that leaves `active` out, a profile with no status is now retired. That matches search.
- **Tests:**
  - `test_api.py::test_l4_search_graph_and_agents_agree_on_a_note_with_no_status` (a schema of `["current"]`);
  - `test_api.py::test_l4_a_note_with_no_status_is_active_by_default` (a blank status, the default schema).

  Both fail with the old rules.
- **Docs:** `http-api.md` (`/graph`, `/agents`) and `schema.md` (`active_statuses`).

## L5. Test gaps. Fixed (increment 9)
- **The anchors:** `drag.test.ts` "audit l5: the held-still notes keep pulling…". While A is held 40 up, C rests about 16 from the still D; with D free in the simulation it drifts to about 31. It fails with the anchors left free.
- **The cap inside one ring:** `drag.test.ts` "audit l5: the cap holds inside one ring…". A hub with ten neighbours and a cap of 4 moves 4 notes and holds 7 still. It fails with the inner `break` removed.
- **The browser drag test:**
  - It now checks that the note that moved most is `Knowledge/Git.md`.
  - It checks that Git floated on past where the pointer let it go, in the pointer's direction, measured from the pointer (the overlay's points lag a frame).
  - **Corrected after CI, 2026-12-16:** this check first also tested the throw, with a 5 px threshold (about 8 px with the throw, 3 without, here). On a CI runner it glided 4.5 px with the throw. How much the throw adds in a browser turns on how the pointer's steps fall between frames. With the pointer's last steps now sent one a frame, Git floats about 11 px with the throw and 8 px without it, too close for a threshold. So the browser test checks the float (over 2 px), and the throw's size is left to `drag.test.ts` ("a note let go while moving keeps some of that motion…"), where the test drives the frames.
- **The afterglow:**
  - **The late write:** `presence.test.ts` "audit l5: a write that arrives after a newer read still marks the note written…". It fails with that branch removed.
  - **The clock ahead:** `glows`' `Math.min(touch.at, now)` was redundant, since `afterglowAlpha` already caps at 1. That is why removing it passed every test. I removed it. The existing test "…an engine clock ahead doesn't brighten a glow" fails if `afterglowAlpha`'s cap is removed.
- **The 5,000-note budget:**
  - The test is renamed "…a drag's physics and the regions, each step's main-thread work within budget".
  - `ui/README.md` says it times the physics and not sigma's redraw, and records the audit's GPU number by hand: 60 fps, a median frame of 16.7 ms, on an AMD RX 9070 XT.

## L6. Spec and small code gaps. Fixed (increments 7 and 8)
- **Hidden tab:** the regions are neither made nor placed while `document.hidden`. The work waits for `visibilitychange`.
  - Test: `smoke.spec.ts` "audit l6: in a hidden tab the regions wait, and are placed again when it shows". It fails with the check removed.
- **Unresolved targets:** `events.md` (Regions) says links to notes that don't exist yet count against every folder's tint. This is a doc fix.
- **A request already out when a drag starts:** `events.md` (Refresh) says a *new* request waits, and one already out is still merged, keeping placed notes' places. This is a doc fix, since the behaviour is harmless as the audit found.
- **An avatar loading after unmount:** `animate` returns once the renderer is killed.
  - Test: `smoke.spec.ts` "audit l6: an avatar that loads after the graph screen closed starts no drawing". It holds scribe's picture back with a route until the graph tab is closed, then counts frames. It fails without the fix (1 frame).
  - The test closes the tab, because dockview keeps a screen mounted behind another tab.

## Not covered, for the owner
The audit's list stands:
- touch;
- keyboard dragging;
- the feel of the tuning numbers.

L2's slop makes touch less likely to start a drag by accident, but touch wasn't tried.
