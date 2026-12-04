---
type: knowledge
status: active
summary: Git lessons: line endings, merges, large files, rebases and recovering lost work.
aliases: [version control, git history]
tags: [knowledge, git]
created: 2026-10-01
updated: 2026-11-18
---
# Git

## Gotchas
- 2026-10-02: every line shows as changed after cloning on Windows: `core.autocrlf` turned LF into CRLF. Add a `.gitattributes` with `* text=auto eol=lf` and renormalize once with `git add --renormalize .`.
- 2026-10-06: a rebase that hits the same conflict at every commit: turn on `rerere` (`git config rerere.enabled true`) so Git replays your resolution.
- 2026-10-11: pushing a file over 100 MB is rejected by GitHub even after deleting it in a later commit, because it is still in history. Remove it with `git filter-repo --path big.bin --invert-paths`.
- 2026-10-19: `git stash` does not save untracked files unless you pass `-u`; new files are left behind when switching branches.
- 2026-11-18: a detached HEAD after checking out a tag: commits made there are lost on the next checkout unless you create a branch with `git switch -c`.

## How-to
- 2026-10-25: find lost commits after a bad reset: `git reflog` lists where HEAD has been; `git reset --hard HEAD@{2}` goes back.
- 2026-10-28: see which commit introduced a bug with `git bisect start`, `git bisect bad`, `git bisect good <tag>`, then test each step.
