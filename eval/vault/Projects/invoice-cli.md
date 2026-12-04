---
type: project
status: active
summary: A command-line tool that renders invoices from YAML to PDF with a Jinja template.
aliases: [invoices]
tags: [project]
created: 2026-10-01
updated: 2026-11-16
---
# invoice-cli

## Summary
- 2026-10-01: Renders invoices from YAML files to PDF through an HTML template.

## Decisions
- 2026-10-08: amounts are stored as integer cents, never floats, so totals don't drift by a cent when lines are summed.
- 2026-10-21: render PDFs with WeasyPrint rather than a headless browser, to keep installs small.

## Gotchas
- 2026-10-14: WeasyPrint on Windows needs the GTK runtime; without it the import fails with a missing DLL (`libgobject`).
- 2026-11-16: invoice numbers repeated after two runs on the same day, because the counter file was read before the lock was taken. Take the file lock first, then read and write the counter.
