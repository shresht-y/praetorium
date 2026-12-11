# Engineering workflow

The loop for every task: understand the problem, plan it in increments, change one cohesive thing at a time,
verify it immediately, and close the task only after a live check and an independent review. Read this file at
the start of every coding session and after context loss. A request to go faster doesn't silently switch it off.

## The board
Work lives on GitHub: issues in this repository, on the GitHub project titled `Praetorium` (owned by the
repository's owner). `tools/board/board.py` wraps the moves; plain `gh issue …` does the rest.

```
python tools/board/board.py next                   # the next task
python tools/board/board.py list [<status>]        # the board
python tools/board/board.py move <issue> <status>  # set a column (Done also closes the issue)
```

- **Columns:**
  - Backlog: captured, not scheduled;
  - Ready: specified, starts in sequence;
  - In Progress;
  - Live check: built, and waiting for the run on a real vault;
  - In Review: the report and the independent review, with the owner;
  - Done: reviewed and committed.
- **Tasks** are the slices of a phase in `PLAN.md`, titled `Task <phase><slice>: <title>` (`Task 2c: …`). They
  run strictly in order: `board.py next` names the earliest open one, and later ones must not start early.
- **Bugs and ideas** carry no task number. They go in Backlog (label `bug` or `idea`, an `area:` label, and where
  they were found) and aren't approved scope until the owner schedules them.
- **Labels:**
  - kind: `task`, `bug`, `idea`, `chore`, `performance`;
  - `priority: high`;
  - `area: parse|index|search|store|leases|history|cli|server|mcp|sync|ui|docs`;
  - `phase: 2`… and `phase: later`.
- **Milestones:** one per phase (`Phase 2 — Engine`), holding its tasks and any bugs its gate needs fixed.
- **New issues** don't join the board by themselves: run `board.py move <n> Backlog` (or `Ready`) after
  `gh issue create`.

A task issue's body says:
- `Goal`;
- `Read first`;
- `Required work`;
- `Out of scope`;
- `Acceptance criteria`;
- `Validation`;
- `Questions to resolve at planning`.

It sets scope, not every detail; detailed design happens at plan time, against the current code.

## 0. Start or resume
- `start task 2d`: `board.py next` must name it. A mismatch is a sequencing blocker: report it, and never move or
  retitle issues to make it fit. Then `board.py move <n> "In Progress"`.
- Check `git status --short`, the branch and `git log --oneline -5`. When resuming, read the issue's comments
  (`gh issue view <n> --comments`) for the approved plan and the increments already reported. Never resume from
  memory alone.

## 1. Understand, then plan
1. Read the issue, every doc it links, and the current code it touches.
2. Work through its "Questions to resolve at planning" and any the code raises. Ask the owner every material one
   (scope, behaviour, data safety, limits, performance, dependencies, validation), and wait for the answers. If
   there are none, say "no blocking questions".
3. Present the plan:
   - the increments in order, each with how it will be verified;
   - assumptions;
   - what is deferred;
   - the live check planned for the gate.

   Wait for approval, then post the approved plan (with the answers) as a comment on the issue.

## 2. One increment at a time
- Before each increment, say in a sentence or two what changes and the simplest check that proves it works.
- Implement only that increment: one cohesive slice with a real verification boundary, no speculative features.
- Verify immediately. Run the smallest relevant test, then the quality gate (`CLAUDE.md`). If something fails,
  fix that before widening the change.
- **Checkpoint report:**
  - what now works;
  - where the change lives and why the design fits;
  - the exact commands and their results;
  - limitations and deferred work.

  Post a short version as an issue comment headed `Increment k: <name>`, then **stop for review**. "Continue"
  approves the next *planned* increment, not unplanned work.
- Keep the specs in `docs/` current in the same increment as the code (`CLAUDE.md`).

## 3. Task gate
1. **Everything green:**
   - every acceptance criterion is verified;
   - the full quality gate passes;
   - the specs in `docs/` match the code.
2. **Live check** (move the issue to **Live check**):
   - Run the slice against a copy of a real vault, never the original: the commands an agent would run, plus
     whatever the task's Validation section names.
   - Save a report in `local/task<id>/report/`. The `local/` folder is git-ignored, since a real vault holds
     private notes. The report has a readable page (`report.md` or `report.html`: what was checked, expected
     against seen for each step, timings, what went wrong and what was done about it) next to the raw evidence it
     cites.
   - The issue gets only a comment naming the folder and the outcome.
   - If no meaningful live check can run, say so and leave the task open.
3. **Independent review** (move to **In Review**):
   - A separate session audits the task's changes and writes `docs/reviews/<date>-phase-<id>-audit.md`.
   - Each finding gets an answer in `docs/reviews/<date>-phase-<id>-audit-response.md`: fixed, with a regression
     test named after it (`test_h1_…`), documented, or disputed with a reason.
   - Fixes are planned and built as increments, like any other work.
4. **The owner reviews** the report and the audit response. The task stays open until they have.
5. **Close:**
   - post a closing summary on the issue: what was built, key decisions, measured numbers, and what went to the
     Backlog (with links);
   - commit (below);
   - `board.py move <n> Done`;
   - mark the slice built in `PLAN.md`.

The next task starts in a new session unless the owner says otherwise.

## Commits and branches
- One focused commit per finished task, at the gate. Increments are review checkpoints, not commits; partial,
  failing or unreviewed work is never committed.
- Claude makes the commit, unless the owner says they will. Message: a summary line `Task <id>: <title>`, then a
  description (what was built, key decisions as bullets, anything deferred, `Refs #<issue>`). Nothing is pushed
  without the owner's go-ahead.
- Two long-lived branches (owner decision 2026-12-02):
  - `develop` is where new work lands first, to be tried out;
  - `main` is the release branch. It is the default branch, so it's what people clone. It only gets work that the
    owner has tested on `develop`.
- A phase is built on its own branch, started from `develop` (`phase-2-engine`). At the phase gate, once the
  phase's done-when checks in `PLAN.md` pass and the owner approves, it merges into `develop` through a pull
  request. Then tell the owner what is ready to try on `develop` and how to try it.
- Once that pull request is merged, archive the phase branch (owner decision 2026-12-06), with the owner's
  go-ahead:
  - check that nothing is lost: `git log origin/develop..origin/<branch>` prints nothing, and the local branch
    matches `origin/<branch>`;
  - tag its tip with an annotated tag, `archive/<branch>`, whose message names the phase and the pull request, and
    push the tag;
  - delete the branch locally and on GitHub. `git switch -c <branch> archive/<branch>` brings it back.
- A release is a pull request from `develop` into `main`, opened only once the owner says they have tested it and
  it works. Tag the merge (`v<major>.<minor>.<patch>`). The owner approves every release, and Claude never targets
  `main` otherwise.
- Both branches are protected: changes arrive only through pull requests, and nobody can force-push to them or
  delete them, admins included.

## Subagents and other sessions
The session that owns the task owns planning, review and the issue. Delegate a bounded piece only when the owner
asks: give it the exact scope, the files it owns, the acceptance criteria and the command to run, and inspect its
diff before accepting it. The independent review is always a separate session.
