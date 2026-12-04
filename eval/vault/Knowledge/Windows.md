---
type: knowledge
status: active
summary: Windows lessons: Modern Standby, long paths, console encoding, file locks and PowerShell quirks.
aliases: [win11, PowerShell]
tags: [knowledge, windows]
created: 2026-10-01
updated: 2026-11-21
---
# Windows

## Gotchas
- 2026-10-04: the laptop wakes up in a bag and drains its battery: Modern Standby (S0 sleep) keeps networking on. Disable network in standby in the power settings, or use hibernate.
- 2026-10-08: paths longer than 260 characters fail with "file not found" in older tools. Enable long paths (`LongPathsEnabled` in the registry) and `git config core.longpaths true`.
- 2026-10-12: Python prints garbled characters (mojibake) in the console because it uses the code page, not UTF-8. Set `PYTHONUTF8=1` or call `sys.stdout.reconfigure(encoding="utf-8")`.
- 2026-10-16: deleting a folder fails with "used by another process" when an editor or antivirus has a file open. Find the holder with Resource Monitor's handle search.
- 2026-11-21: Ctrl+C does not stop a background Python server started from PowerShell; send Ctrl+Break, or stop it by process ID.

## How-to
- 2026-10-22: run a script at logon without a console window: a Task Scheduler task with `pythonw.exe` and "run whether user is logged on or not".
