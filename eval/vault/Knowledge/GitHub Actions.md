---
type: knowledge
status: active
summary: GitHub Actions lessons: triggers, caching, test matrices, secrets and permissions.
aliases: [CI, workflows, actions]
tags: [knowledge, ci]
created: 2026-10-01
updated: 2026-11-22
---
# GitHub Actions

## Gotchas
- 2026-10-09: a workflow does not run on pull requests from forks with secrets: `pull_request` from a fork gets no secrets. `pull_request_target` does, but runs the base branch's workflow, so never check out and run the fork's code there.
- 2026-10-17: a job marked skipped counts as passing for required status checks, so a skipped required job lets a PR merge.
- 2026-10-26: the dependency cache never hits: its key includes a file that changes on every run. Key the cache on the lock file's hash only.
- 2026-11-22: tests pass on Linux and fail on Windows runners only because of line endings in fixture files; set `eol=lf` for fixtures in `.gitattributes`.

## How-to
- 2026-10-29: run tests on several Python versions and operating systems with `strategy.matrix`; set `fail-fast: false` to see every failure.
