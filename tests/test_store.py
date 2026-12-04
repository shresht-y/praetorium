import multiprocessing
import os
import time

import pytest

from conftest import events, read
from praetorium.schema import load_schema
from praetorium.store import LockTimeout, Store, WriteRefused, vault_lock

TODAY = "2026-11-24"


def store(vault):
    return Store(vault, load_schema(vault))


def test_append_adds_to_end_of_section_and_changes_nothing_else(vault):
    path = vault / "Knowledge" / "SQLite.md"
    before = read(path).split("\n")
    result = store(vault).append("SQLite", "gotchas", "2026-11-24: new gotcha.", today=TODAY)
    after = read(path).split("\n")
    assert result.section == "Gotchas" and after[result.line - 1] == f"- 2026-11-24: new gotcha. ^{result.block}"
    assert after[result.line - 2] == "  - Fix: run `PRAGMA wal_checkpoint(TRUNCATE)` before copying."
    diff = [(i, a) for i, a in enumerate(after) if i >= len(before) or before[i] != a]
    # only the updated date and the inserted bullet (which shifts the rest) differ
    assert after[before.index("updated: 2026-11-01")] == f"updated: {TODAY}"
    assert after[:8] + after[9 : result.line - 1] + after[result.line :] == before[:8] + before[9:]
    assert diff


def test_append_creates_missing_fixed_section_in_schema_order(vault):
    result = store(vault).append("demo-app", "Gotchas", "2026-11-24: a project gotcha.", today=TODAY)
    lines = read(vault / "Projects" / "demo-app.md").split("\n")
    g, r = lines.index("## Gotchas"), lines.index("## Related")
    assert lines.index("## Decisions") < g < r and lines[g + 1] == f"- 2026-11-24: a project gotcha. ^{result.block}"
    assert result.line == g + 2 and lines[g + 2] == ""


def test_append_creates_middle_section_before_later_heading(vault):
    block = store(vault).append("SQLite", "How-to", "2026-11-24: how to vacuum.", today=TODAY).block
    text = read(vault / "Knowledge" / "SQLite.md")
    assert f"\n## How-to\n- 2026-11-24: how to vacuum. ^{block}\n\n## Reference\n" in text


def test_append_creates_last_section_at_end(vault):
    block = store(vault).append("Old trick", "Reference", "2026-11-24: a reference.", today=TODAY).block
    text = read(vault / "Knowledge" / "Old trick.md")
    assert text.endswith(f"busy timeout problems.\n\n## Reference\n- 2026-11-24: a reference. ^{block}\n")


@pytest.mark.parametrize(
    "section, bullet, message",
    [
        ("Nope", "2026-11-24: x", "no section 'Nope'"),
        ("Gotchas", "no date here", "date or task ID"),
        ("Gotchas", "2026-11-24: two\nlines", "one line"),
        ("Gotchas", "2026-11-24: " + "word " * 60, "limit is 60"),
    ],
)
def test_append_refusals(vault, section, bullet, message):
    before = read(vault / "Knowledge" / "SQLite.md")
    with pytest.raises(WriteRefused, match=message):
        store(vault).append("SQLite", section, bullet)
    assert read(vault / "Knowledge" / "SQLite.md") == before
    last = events(vault)[-1]
    assert last["kind"] == "refused" and last["detail"]["op"] == "append"


def test_task_id_bullets_and_list_marker_are_accepted(vault):
    block = store(vault).append("SQLite", "Gotchas", "- Task 033: from a task.", today=TODAY).block
    assert f"\n- Task 033: from a task. ^{block}\n" in read(vault / "Knowledge" / "SQLite.md")


def test_if_match(vault):
    s = store(vault)
    first = s.append("SQLite", "Gotchas", "2026-11-24: one.", today=TODAY)
    with pytest.raises(WriteRefused, match="changed since you read it"):
        s.append("SQLite", "Gotchas", "2026-11-24: two.", if_match="000000000000")
    s.append("SQLite", "Gotchas", "2026-11-24: two.", if_match=first.hash, today=TODAY)


def test_supersede(vault):
    result = store(vault).supersede("SQLite", "busy timeout is 0", "set it in the connection factory.", today=TODAY)
    line = read(vault / "Knowledge" / "SQLite.md").split("\n")[result.line - 1]
    assert line.endswith("Source: [[demo-app]] **Superseded 2026-11-24:** set it in the connection factory.")


@pytest.mark.parametrize(
    "match, message",
    [
        ("2026-11-0", "3 bullets"),
        ("not in any bullet", "No bullet"),
    ],
)
def test_supersede_refusals(vault, match, message):
    with pytest.raises(WriteRefused, match=message):
        store(vault).supersede("SQLite", match, "x")


def test_supersede_refuses_twice(vault):
    with pytest.raises(WriteRefused, match="already superseded"):
        store(vault).supersede("demo-app", "one file is easy", "x")


def test_crlf_notes_stay_crlf(vault):
    path = vault / "Knowledge" / "crlf.md"
    path.write_bytes(
        b"---\r\ntype: knowledge\r\nstatus: active\r\nupdated: 2026-01-01\r\n---\r\n## Gotchas\r\n- 2026-01-01: a.\r\n"
    )
    block = store(vault).append("crlf", "Gotchas", "2026-11-24: b.", today=TODAY).block
    assert path.read_bytes() == (
        b"---\r\ntype: knowledge\r\nstatus: active\r\nupdated: 2026-11-24\r\n---\r\n"
        b"## Gotchas\r\n- 2026-01-01: a.\r\n- 2026-11-24: b. ^" + block.encode() + b"\r\n"
    )


def test_events_carry_identity(vault, monkeypatch):
    monkeypatch.setenv("PRAETORIUM_AGENT", "Finch")
    monkeypatch.setenv("PRAETORIUM_ROLE", "vault")
    monkeypatch.setenv("PRAETORIUM_SESSION", "task-1/2")
    result = store(vault).append("SQLite", "Gotchas", "2026-11-24: x.", today=TODAY)
    event = events(vault)[-1]
    assert (event["agent"], event["role"], event["session"], event["kind"]) == ("Finch", "vault", "task-1/2", "append")
    assert event["note"] == "Knowledge/SQLite.md" and event["detail"]["hash"] == result.hash
    assert event["detail"]["text"] == "2026-11-24: x."


def test_supersede_events_carry_what_was_matched_and_written(vault):
    store(vault).supersede("SQLite", "busy timeout is 0", "set it in the connection factory.", today=TODAY)
    event = events(vault)[-1]
    assert event["kind"] == "supersede"
    assert (event["detail"]["match"], event["detail"]["text"]) == (
        "busy timeout is 0",
        "set it in the connection factory.",
    )


def test_lock_times_out_while_held(vault, monkeypatch):
    monkeypatch.setenv("PRAETORIUM_AGENT", "Finch")
    with vault_lock(vault), pytest.raises(LockTimeout, match="by Finch"), vault_lock(vault, timeout=0.1):
        pass
    with vault_lock(vault, timeout=0.1):  # released on exit
        pass


def _hold_lock(vault_str: str, seconds: float, crash: bool, ready) -> None:
    from pathlib import Path

    with vault_lock(Path(vault_str)):
        ready.set()
        time.sleep(seconds)
        if crash:
            os._exit(1)  # dies holding the lock, without running any cleanup


def _spawn_holder(vault, seconds: float, crash: bool):
    ctx = multiprocessing.get_context("spawn")
    ready = ctx.Event()
    proc = ctx.Process(target=_hold_lock, args=(str(vault), seconds, crash, ready))
    proc.start()
    assert ready.wait(30)
    return proc


def test_a_dead_holder_never_blocks_the_next_writer(vault):
    proc = _spawn_holder(vault, 0, crash=True)
    proc.join(30)
    with vault_lock(vault, timeout=2):  # the OS released the dead process's lock
        pass


def test_a_slow_holder_is_waited_for_never_broken(vault):
    proc = _spawn_holder(vault, 1.5, crash=False)
    with pytest.raises(LockTimeout), vault_lock(vault, timeout=0.2):
        pass
    started = time.monotonic()
    with vault_lock(vault, timeout=30):  # waits for the holder to finish, however long it takes
        assert time.monotonic() - started > 0.5  # it got the lock only once the holder let go
    proc.join(30)
    assert proc.exitcode == 0


def _append_many(vault_str: str, worker: int, count: int) -> None:
    from pathlib import Path

    s = Store(Path(vault_str), load_schema(Path(vault_str)))
    for i in range(count):
        s.append("SQLite", "Gotchas", f"2026-11-24: worker {worker} bullet {i}.")


def test_parallel_writers_lose_nothing(vault):
    workers, count = 4, 8
    ctx = multiprocessing.get_context("spawn")
    procs = [ctx.Process(target=_append_many, args=(str(vault), w, count)) for w in range(workers)]
    for p in procs:
        p.start()
    for p in procs:
        p.join(60)
        assert p.exitcode == 0
    text = read(vault / "Knowledge" / "SQLite.md")
    for w in range(workers):
        for i in range(count):
            assert text.count(f"worker {w} bullet {i}.") == 1


def test_m7_supersede_keeps_the_block_id_last(vault):
    store(vault).supersede("SQLite", "smaller is better", "use rank instead.", today=TODAY)
    line = next(ln for ln in read(vault / "Knowledge" / "SQLite.md").split("\n") if "smaller is better" in ln)
    assert line.endswith("**Superseded 2026-11-24:** use rank instead. ^b-bm25")
    from praetorium.parse import parse_note

    assert parse_note("x.md", read(vault / "Knowledge" / "SQLite.md")).block("b-bm25") is not None


def test_m8_notes_with_a_byte_order_mark(vault):
    path = vault / "Knowledge" / "Bom.md"
    path.write_bytes("\ufeff---\ntype: knowledge\nstatus: archived\nupdated: 2026-01-01\n---\n## Gotchas\n".encode())
    from praetorium.parse import parse_note

    note = parse_note("Knowledge/Bom.md", read(path))
    assert note.prop("status") == "archived" and note.fm_close == 4
    store(vault).append("Bom", "Gotchas", "2026-11-24: kept.", today=TODAY)
    assert path.read_bytes().startswith("\ufeff---\ntype: knowledge".encode())
    assert "updated: 2026-11-24" in read(path)
