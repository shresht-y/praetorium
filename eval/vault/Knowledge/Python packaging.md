---
type: knowledge
status: active
summary: Python packaging lessons: uv, lock files, entry points, wheels and virtual environments.
aliases: [uv, pip, pyproject, venv]
tags: [knowledge, python]
created: 2026-10-01
updated: 2026-11-19
---
# Python packaging

## Gotchas
- 2026-10-05: `uv run` uses the project's `.venv`, not the activated one, so a package installed with pip into another environment is not found. Add it with `uv add` instead.
- 2026-10-10: a console script from `[project.scripts]` is missing after editing pyproject.toml: entry points are written at install time, so reinstall with `uv sync`.
- 2026-10-14: `import` works in tests but fails after installing the wheel, because the package data files were not included. List them under the build backend's include setting.
- 2026-11-19: two projects pin different versions of the same library; one shared virtual environment breaks one of them. Give each project its own `.venv`.

## How-to
- 2026-10-24: publish to PyPI from CI with trusted publishing: no API token, just an OIDC permission (`id-token: write`) in the workflow.
- 2026-10-30: add optional dependencies as extras (`[project.optional-dependencies]`) and install with `uv sync --extra semantic`.
