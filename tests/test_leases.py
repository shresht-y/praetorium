"""Slice 2c: write leases, expiry, FIFO wait queues and caps (PLAN.md, "Leases")."""

import json
import os
import sqlite3
import subprocess
import sys
import threading
import time
from contextlib import closing

import pytest

from conftest import events
from praetorium.cli import main
from praetorium.errors import LeaseHeld, LeaseRefused, LockTimeout, WriteRefused
from praetorium.history import LAYOUT, History
from praetorium.index import open_index
from praetorium.leases import (
    HOST,
    MAX_HOLD_S,
    MAX_LEASES,
    WAITER_STALE_S,
    Leases,
    Scope,
    frontmatter_scope,
    lease_ref,
    scope_for,
)
from praetorium.parse import parse_note
from praetorium.schema import load_schema
from praetorium.store import Store, vault_lock

TODAY = "2026-11-25"
FINCH = {"agent": "Finch", "role": "vault", "session": "task-1"}
WREN = {"agent": "Wren", "role": "vault", "session": "task-2"}


class FakeClock:
    """Time that moves only when told to, or when a waiter sleeps."""

    def __init__(self, start: float = 1_800_000_000.0):
        self.t = start

    def now(self) -> float:
        return self.t

    def sleep(self, seconds: float) -> None:
        self.t += seconds

    def advance(self, seconds: float) -> None:
        self.t += seconds


@pytest.fixture
def clock():
    return FakeClock()


@pytest.fixture
def leases(vault, clock):
    return Leases(vault, clock)


@pytest.fixture
def index(vault):
    ix = open_index(vault, load_schema(vault))
    yield ix
    ix.close()


def sqlite_note(index):
    return index.note("Knowledge/SQLite.md")


# --- scopes ----------------------------------------------------------------------------------------------------
def test_scopes_conflict_when_one_contains_the_other(index):
    note = sqlite_note(index)
    whole, title = scope_for(note), scope_for(note, "SQLite")
    gotchas, reference = scope_for(note, "gotchas"), scope_for(note, "Reference")
    block, props = scope_for(note, block="b-bm25"), frontmatter_scope(note)
    assert gotchas.section == ("sqlite", "gotchas") and block.section == ("sqlite", "reference")
    assert whole.conflicts(gotchas) and whole.conflicts(block) and whole.conflicts(props)
    assert title.conflicts(gotchas) and title.conflicts(block)  # a section contains its subsections
    assert reference.conflicts(block) and block.conflicts(reference)
    assert not gotchas.conflicts(reference) and not gotchas.conflicts(block)
    assert not props.conflicts(gotchas) and not props.conflicts(title)  # the frontmatter is outside every section
    other = scope_for(index.note("Projects/demo-app.md"))
    assert not whole.conflicts(other)
    assert (block.label, props.label) == ("Knowledge/SQLite.md#^b-bm25", "Knowledge/SQLite.md (properties)")


def test_scope_errors_name_what_exists(index):
    with pytest.raises(LeaseRefused, match="Its sections: SQLite, Gotchas, Reference"):
        scope_for(sqlite_note(index), "Nope")
    with pytest.raises(LeaseRefused, match="no block"):
        scope_for(sqlite_note(index), block="b-missing")


def test_notes_with_an_id_are_keyed_by_it():
    note = parse_note("A.md", "---\nid: n-1234abcd\n---\n# A\n")
    assert scope_for(note).note == "n-1234abcd"


# --- taking, holding, expiry -----------------------------------------------------------------------------------
def test_a_lease_blocks_everyone_but_its_holder(vault, index, leases):
    gotchas = scope_for(sqlite_note(index), "Gotchas")
    lease = leases.acquire(gotchas, who=FINCH)
    with pytest.raises(LeaseHeld, match="being edited by Finch \\(task-1\\)") as exc:
        leases.acquire(scope_for(sqlite_note(index)), who=WREN)
    assert exc.value.holders == [lease.to_json()] and exc.value.waited == 0
    assert "token" not in exc.value.holders[0]  # an error names the holder, never its token
    leases.admit([gotchas], who=FINCH)  # its holder, from any process
    leases.admit([scope_for(sqlite_note(index), "Reference")], who=WREN)  # another section is free
    kinds = [(e["kind"], e["agent"]) for e in events(vault)]
    assert kinds == [("lease", "Finch")]  # admitting a short write records nothing by itself


def test_leases_expire_and_the_holder_is_named(vault, index, leases, clock):
    scope = scope_for(sqlite_note(index), "Gotchas")
    first = leases.acquire(scope, ttl=30, who=FINCH)
    clock.advance(29)
    with pytest.raises(LeaseHeld):
        leases.acquire(scope, who=WREN)
    clock.advance(2)
    assert leases.held(scope, who=WREN) == []  # lapsed, even before anyone clears it out
    second = leases.acquire(scope, who=WREN)
    expired = [e for e in events(vault) if e["kind"] == "expire"]
    assert len(expired) == 1 and expired[0]["agent"] == "Finch"
    assert expired[0]["detail"]["lease"] == lease_ref(first.token)
    with pytest.raises(LeaseRefused, match="expired or was released"):
        leases.renew(first.token, who=FINCH)
    assert second.expires == clock.now() + 120


def test_renew_and_release(vault, index, leases, clock):
    lease = leases.acquire(scope_for(sqlite_note(index)), ttl=10, who=FINCH)
    clock.advance(9)
    renewed = leases.renew(lease.token, ttl=60, who=FINCH)
    clock.advance(30)
    assert leases.get(lease.token, FINCH).expires == renewed.expires == lease.since + 69
    leases.release(lease.token, FINCH)
    with pytest.raises(LeaseRefused):
        leases.release(lease.token, FINCH)
    assert [e["kind"] for e in events(vault)] == ["lease", "lease", "release"]
    assert events(vault)[1]["detail"]["renewed"] is True


@pytest.mark.parametrize("ttl", [0, 0.5, 601])
def test_ttl_bounds(index, leases, ttl):
    with pytest.raises(LeaseRefused, match="1 to 600 seconds"):
        leases.acquire(scope_for(sqlite_note(index)), ttl=ttl, who=FINCH)


def test_at_most_three_leases_per_session(index, leases):
    notes = [index.note(p) for p in sorted(index.meta)]
    taken = [leases.acquire(scope_for(n), who=FINCH) for n in notes[:MAX_LEASES]]
    with pytest.raises(LeaseRefused, match=f"limit is {MAX_LEASES} per session"):
        leases.acquire(scope_for(notes[MAX_LEASES]), who=FINCH)
    leases.acquire(scope_for(notes[MAX_LEASES]), who=WREN)  # another session has its own allowance
    leases.release(taken[0].token, FINCH)
    leases.acquire(scope_for(notes[0], "Home") if notes[0].section("Home") else scope_for(notes[0]), who=FINCH)


# --- waiting and the queue -------------------------------------------------------------------------------------
def test_a_wait_gives_up_at_its_timeout(vault, index, leases, clock):
    scope = scope_for(sqlite_note(index), "Gotchas")
    leases.acquire(scope, who=FINCH)
    started = clock.now()
    with pytest.raises(LeaseHeld, match="Waited 2 s") as exc:
        leases.acquire(scope, wait=2, who=WREN)
    assert exc.value.waited == pytest.approx(2) and clock.now() - started == pytest.approx(2)
    assert leases.current()[1] == []  # it left the queue
    wait = next(e for e in events(vault) if e["kind"] == "wait")
    assert wait["agent"] == "Wren" and wait["detail"]["queue_position"] == 1


def test_a_lease_lapsing_while_waiting_lets_the_waiter_in(index, leases, clock):
    scope = scope_for(sqlite_note(index), "Gotchas")
    leases.acquire(scope, ttl=5, who=FINCH)
    lease = leases.acquire(scope, wait=30, who=WREN)
    assert lease.agent == "Wren" and lease.since >= 5


def test_waiters_are_served_first_in_first_out(vault, index):
    scope = scope_for(sqlite_note(index), "Gotchas")
    real = Leases(vault, poll=0.02)
    holder = real.acquire(scope, who=FINCH)
    order: list[str] = []

    def waiter(name: str) -> None:
        who = {"agent": name, "role": "", "session": name}
        lease = Leases(vault, poll=0.02).acquire(scope, wait=20, who=who)
        order.append(name)
        time.sleep(0.1)
        real.release(lease.token, who)

    threads = []
    for n, name in enumerate(("first", "second")):
        t = threading.Thread(target=waiter, args=(name,))
        t.start()
        threads.append(t)
        deadline = time.monotonic() + 10
        while len(real.current()[1]) < n + 1 and time.monotonic() < deadline:
            time.sleep(0.01)
    assert [w.agent for w in real.current()[1]] == ["first", "second"]
    with pytest.raises(LeaseHeld, match="2 writers are queued ahead of you"):
        real.admit([scope], who=WREN)  # a newcomer can't jump the queue...
    real.admit([scope], who=FINCH)  # ...but the holder keeps writing under its own lease
    real.release(holder.token, FINCH)
    for t in threads:
        t.join(20)
    assert order == ["first", "second"]


def test_read_wait_returns_once_the_edit_ends(index, leases, clock):
    scope = scope_for(sqlite_note(index), "Gotchas")
    leases.acquire(scope, ttl=3, who=FINCH)
    leases.wait_clear(scope, 10, who=WREN)
    assert clock.now() - 1_800_000_000.0 >= 3
    leases.acquire(scope, ttl=30, who=FINCH)
    with pytest.raises(LeaseHeld, match="Waited 5 s"):
        leases.wait_clear(scope, 5, who=WREN)


@pytest.mark.parametrize(
    "older",
    [
        "DROP TABLE leases; DROP TABLE waits; DROP TABLE wait_scopes; PRAGMA user_version = 1;",  # before 2c
        "DROP TABLE waits; DROP TABLE wait_scopes; CREATE TABLE waits(seq INTEGER PRIMARY KEY, note TEXT); "
        "INSERT INTO waits(note) VALUES ('x'); PRAGMA user_version = 2;",  # 2c's first queue layout
    ],
)
def test_an_older_history_database_is_upgraded_in_place(vault, index, leases, older):
    with History(vault) as h:
        h.record_event("read", "Home.md", None, {})
        h.db.executescript(older)
    assert leases.acquire(scope_for(sqlite_note(index)), who=FINCH).agent == "Finch"
    with closing(sqlite3.connect(vault / ".praetorium" / "history.db")) as db:
        assert db.execute("PRAGMA user_version").fetchall() == [(LAYOUT,)]
        assert "ticket" in {row[1] for row in db.execute("PRAGMA table_info(waits)").fetchall()}
        assert db.execute("SELECT count(*) FROM events WHERE kind = 'read'").fetchall() == [(1,)]  # history kept


# --- regressions from the 2c audit (docs/reviews/2026-11-25-phase-2c-audit.md) ---------------------------------
def until(condition, timeout: float = 30.0) -> None:
    deadline = time.monotonic() + timeout
    while not condition():
        assert time.monotonic() < deadline, "timed out"
        time.sleep(0.02)


def prae(vault, agent: str, *argv: str) -> subprocess.Popen:
    """`prae` in its own process, as an agent would run it."""
    env = {**os.environ, "PRAETORIUM_VAULT": str(vault), "PRAETORIUM_AGENT": agent, "PRAETORIUM_SESSION": agent}
    return subprocess.Popen(
        [sys.executable, "-m", "praetorium", *argv],
        env=env,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        encoding="utf-8",
    )


def queued(leases) -> list[str]:
    return [w.agent for w in leases.current()[1]]


def test_h1_a_writer_let_in_keeps_its_place_until_it_has_written(vault, index):
    real = Leases(vault)
    finch = real.acquire(scope_for(sqlite_note(index), "Gotchas"), who=FINCH)
    alpha = prae(
        vault, "Alpha", "append", "SQLite", "--section", "Gotchas", "2026-11-25: alpha was first.", "--wait", "30"
    )
    until(lambda: queued(real) == ["Alpha"])
    echo = prae(vault, "Echo", "lease", "SQLite#Gotchas", "--wait", "30")
    try:
        until(lambda: queued(real) == ["Alpha", "Echo"])
        with vault_lock(vault):  # another writer holds the vault lock while the lease is released
            real.release(finch.token, FINCH)
            time.sleep(1.0)  # Alpha has been let in and waits for the lock; Echo keeps polling
        alpha_out, echo_out = alpha.communicate(timeout=60), echo.communicate(timeout=60)
    finally:
        for proc in (alpha, echo):  # never leave a waiter running into the next test
            proc.kill()
            proc.communicate()
    assert alpha.returncode == 0, alpha_out
    assert echo.returncode == 0, echo_out
    order = [(e["agent"], e["kind"]) for e in events(vault, limit=100)]
    assert order.index(("Alpha", "append")) < order.index(("Echo", "lease"))


def test_m2_a_rename_queues_on_every_note_it_rewrites(vault, index, monkeypatch):
    monkeypatch.setenv("PRAETORIUM_AGENT", "Renamer")
    monkeypatch.setenv("PRAETORIUM_SESSION", "renamer")
    real = Leases(vault, poll=0.02)
    demo = real.acquire(scope_for(index.note("Projects/demo-app.md")), who=FINCH)
    home = real.acquire(scope_for(index.note("Home.md")), who=WREN)
    outcome: dict = {}

    def rename() -> None:
        own = open_index(vault, load_schema(vault))  # one index per thread (index.py)
        try:
            outcome["result"] = Store(vault, own.schema, own, Leases(vault, poll=0.02)).rename(
                "demo-app", "Projects/Web app", wait=20
            )
        except Exception as exc:
            outcome["error"] = exc
        finally:
            own.close()

    thread = threading.Thread(target=rename)
    thread.start()
    until(lambda: {w.scope.path for w in real.current()[1]} >= {"Projects/demo-app.md", "Home.md"})
    real.release(home.token, WREN)
    with pytest.raises(LeaseHeld, match="1 writer is queued ahead"):  # a newcomer on Home waits behind the rename
        real.acquire(scope_for(index.note("Home.md")), who={"agent": "Yara", "role": "", "session": "yara"})
    real.release(demo.token, FINCH)
    thread.join(30)
    assert "error" not in outcome and outcome["result"].new == "Projects/Web app.md"
    assert real.current() == ([], [])


def test_m7_a_live_waiter_keeps_its_place_and_a_dead_one_leaves(vault, index, leases, clock):
    scope = scope_for(sqlite_note(index), "Gotchas")
    dead = subprocess.run(
        [sys.executable, "-c", "import os; print(os.getpid())"], capture_output=True, text=True, check=True
    )
    with History(vault) as h:
        for agent, pid, host in (("Dead", int(dead.stdout), HOST), ("Alive", os.getpid(), HOST), ("Remote", 1, "x")):
            cur = h.db.execute(
                "INSERT INTO waits(agent, session, pid, host, since, seen) VALUES (?,?,?,?,?,?)",
                (agent, agent, pid, host, clock.t, clock.t),
            )
            h.db.execute(
                "INSERT INTO wait_scopes(ticket, note, path, section, heading) VALUES (?,?,?,?,?)",
                (cur.lastrowid, scope.note, scope.path, json.dumps(list(scope.section)), scope.heading),
            )
    assert queued(leases) == ["Alive", "Remote"]  # the dead process's ticket is gone at once
    clock.advance(WAITER_STALE_S + 1)  # no poll for a minute: a stall, or a waiter on another machine gone
    assert queued(leases) == ["Alive"]  # this machine checks the process itself, so a stalled waiter stays
    with pytest.raises(LeaseHeld, match="1 writer is queued"):
        leases.acquire(scope, who=WREN)


def test_m7_a_waiter_purged_while_stalled_gets_its_place_back(vault, index):
    scope = scope_for(sqlite_note(index), "Gotchas")
    real = Leases(vault, poll=0.02)
    holder = real.acquire(scope, who=FINCH)
    order: list[str] = []

    def waiter(name: str) -> None:
        who = {"agent": name, "role": "", "session": name}
        lease = Leases(vault, poll=0.02).acquire(scope, wait=20, who=who)
        order.append(name)
        real.release(lease.token, who)

    first = threading.Thread(target=waiter, args=("first",))
    first.start()
    until(lambda: queued(real) == ["first"])
    with History(vault) as h:  # as another process's purge would after a long stall
        h.db.executescript("DELETE FROM wait_scopes; DELETE FROM waits;")
    second = threading.Thread(target=waiter, args=("second",))
    second.start()
    until(lambda: sorted(queued(real)) == ["first", "second"])
    assert queued(real) == ["first", "second"]  # back under its old ticket, ahead of the newcomer
    real.release(holder.token, FINCH)
    for t in (first, second):
        t.join(20)
    assert order == ["first", "second"]


def test_l1_a_holder_at_the_cap_is_refused_before_it_queues(index, leases, clock):
    notes = [index.note(p) for p in sorted(index.meta)]
    for note in notes[:MAX_LEASES]:
        leases.acquire(scope_for(note), who=FINCH)
    leases.acquire(scope_for(notes[MAX_LEASES]), who=WREN)
    started = clock.now()
    with pytest.raises(LeaseRefused, match="limit is"):
        leases.acquire(scope_for(notes[MAX_LEASES]), wait=30, who=FINCH)
    assert clock.now() == started  # refused at once, not after waiting


class Interrupted(BaseException):
    pass


class InterruptingClock(FakeClock):
    def sleep(self, seconds: float) -> None:
        raise Interrupted


def test_l6_an_interrupted_waiter_leaves_the_queue(vault, index):
    leases = Leases(vault, InterruptingClock())
    scope = scope_for(sqlite_note(index), "Gotchas")
    leases.acquire(scope, who=FINCH)
    with pytest.raises(Interrupted):
        leases.acquire(scope, wait=10, who=WREN)
    assert leases.current()[1] == []


def test_m1_a_copied_token_is_useless_to_anyone_but_its_holder(vault, index, leases, store, monkeypatch):
    lease = leases.acquire(scope_for(sqlite_note(index), "Gotchas"), who=FINCH)
    be(monkeypatch, WREN)
    for attempt in (
        lambda: store.write_section(
            "SQLite", "Gotchas", "- 2026-11-25: x.\n", sqlite_note(index).hash, lease=lease.token
        ),
        lambda: leases.renew(lease.token, who=WREN),
        lambda: leases.release(lease.token, WREN),
    ):
        with pytest.raises(LeaseRefused, match="belongs to Finch"):
            attempt()
    logged = json.dumps(events(vault))
    assert lease.token not in logged and lease_ref(lease.token) in logged  # events carry a digest, never the token


def test_m5_a_session_is_shared_by_several_agents_and_guests_take_no_lease(index, leases):
    implement = {"agent": "implement", "role": "implement", "session": "proj#42"}
    vault_loop = {"agent": "vault", "role": "vault", "session": "proj#42"}  # legion: one session per issue
    leases.acquire(scope_for(sqlite_note(index), "Gotchas"), who=implement)
    with pytest.raises(LeaseHeld, match="being edited by implement"):
        leases.admit([scope_for(sqlite_note(index), "Gotchas")], who=vault_loop)
    for guest in ({"agent": "guest", "role": "", "session": ""}, {"agent": "Finch", "role": "", "session": ""}):
        with pytest.raises(LeaseRefused, match="set PRAETORIUM_AGENT and PRAETORIUM_SESSION"):
            leases.acquire(scope_for(sqlite_note(index), "Reference"), who=guest)
    for n, note in enumerate(sorted(index.meta)[:MAX_LEASES]):  # the cap is per agent and session
        if n:
            leases.acquire(scope_for(index.note(note)), who=implement)
    leases.acquire(scope_for(index.note(sorted(index.meta)[MAX_LEASES])), who=vault_loop)


def test_h2_a_leased_write_survives_writes_elsewhere_in_the_note(vault, capsys, monkeypatch):
    """The documented flow: lease a section, read it, write it with the section's hash. Others may write the
    rest of the note meanwhile; only a change to the section itself makes the write stale."""
    monkeypatch.setenv("PRAETORIUM_VAULT", str(vault))
    be(monkeypatch, FINCH)
    token = json.loads(run(capsys, "lease", "SQLite#Gotchas", "--json")[1])["token"]
    read = json.loads(run(capsys, "read", "SQLite#Gotchas", "--json")[1])
    be(monkeypatch, WREN)
    assert run(capsys, "append", "SQLite", "--section", "Reference", "2026-11-25: elsewhere.")[0] == 0
    assert run(capsys, "set-props", "SQLite", "owner=Wren")[0] == 0
    be(monkeypatch, FINCH)
    write = ("write", "SQLite#Gotchas", "--lease", token, "--body", "- 2026-11-25: rewritten.")
    code, _, err = run(capsys, *write, "--if-match", read["hash"])  # the note's hash has moved on
    assert code == 2 and "changed since you read it" in err
    code, _, err = run(capsys, *write, "--if-match", read["section_hash"])
    assert code == 0, err
    text = (vault / "Knowledge" / "SQLite.md").read_text(encoding="utf-8")
    assert "- 2026-11-25: rewritten.\n" in text and "2026-11-25: elsewhere." in text and "owner: Wren" in text
    code, _, err = run(capsys, *write, "--if-match", read["section_hash"])  # the section itself has changed now
    assert code == 2 and "Knowledge/SQLite.md#Gotchas changed since you read it" in err


DUP = """---
type: knowledge
status: active
summary: Two sections share a name.
updated: 2026-11-01
---
## Alpha
### Notes
- 2026-11-25: alpha note.

## Beta
### Notes
- 2026-11-25: beta note.
"""


def test_m3_same_named_sections_are_told_apart(vault, store, leases, index, monkeypatch):
    (vault / "Knowledge" / "Dup.md").write_text(DUP, encoding="utf-8", newline="\n")
    index.refresh()
    dup = index.note("Knowledge/Dup.md")
    beta_notes = scope_for(dup, "Beta#Notes")
    assert beta_notes.section == ("beta", "notes") and beta_notes.label == "Knowledge/Dup.md#Beta#Notes"
    assert scope_for(dup, "Notes").label == "Knowledge/Dup.md#Notes"  # the first one keeps its short name
    for wrong in ("Notes#Beta", "Gamma#Notes"):
        with pytest.raises(LeaseRefused, match="no section"):
            scope_for(dup, wrong)
    beta = leases.acquire(scope_for(dup, "Beta"), who=FINCH)
    be(monkeypatch, WREN)
    with pytest.raises(LeaseHeld, match=r"Dup\.md#Beta is being edited by Finch"):
        store.supersede("Dup", "beta note", "inside Finch's lease.", today=TODAY)
    with pytest.raises(LeaseHeld):
        store.append("Dup", "Beta#Notes", "2026-11-25: inside Finch's lease.", today=TODAY)
    store.supersede("Dup", "alpha note", "the first Notes is free.", today=TODAY)
    store.append("Dup", "Notes", "2026-11-25: so is its short name.", today=TODAY)
    be(monkeypatch, FINCH)
    dup = parse_note("Knowledge/Dup.md", (vault / "Knowledge" / "Dup.md").read_text(encoding="utf-8"))
    store.write_section(
        "Dup",
        "Beta#Notes",
        "- 2026-11-25: beta rewritten.",
        dup.section_hash(dup.section("Beta#Notes")),
        today=TODAY,
        lease=beta.token,
    )
    text = (vault / "Knowledge" / "Dup.md").read_text(encoding="utf-8")
    assert text.endswith("## Beta\n### Notes\n- 2026-11-25: beta rewritten.\n")
    assert "alpha note. **Superseded" in text and "so is its short name." in text


# --- robustness (increment 5) ---------------------------------------------------------------------------------
OPEN_HISTORY = """
import sys, time
from pathlib import Path
from praetorium.history import History
time.sleep(max(0.0, float(sys.argv[2]) - time.time()))
with History(Path(sys.argv[1])) as h:
    h.record_event("read", "x.md", None, {})
"""


def test_m4_processes_opening_a_new_history_together_all_get_in(tmp_path):
    for trial in range(2):
        vault = tmp_path / f"vault{trial}"
        vault.mkdir()
        start = str(time.time() + 2.5)  # every process opens the new database at the same moment
        procs = [
            subprocess.Popen([sys.executable, "-c", OPEN_HISTORY, str(vault), start], stderr=subprocess.PIPE, text=True)
            for _ in range(8)
        ]
        errors = [proc.communicate(timeout=60)[1] for proc in procs]
        assert [proc.returncode for proc in procs] == [0] * 8, errors
        with History(vault) as h:
            assert len(h.events(limit=50)) == 8


TRICK = (
    "---\ntype: knowledge\nstatus: active\nsummary: A trick.\nupdated: 2026-11-01\n---\n## Gotchas\n- 2026-11-25: x.\n"
)


def test_m6_no_lease_appears_while_a_rename_moves_a_note(vault, index, monkeypatch):
    """Wren tries to lease the note under both its paths while Finch's rename is moving it (the audit's case 7)."""
    (vault / "Knowledge" / "Old trick.md").write_text(TRICK, encoding="utf-8", newline="\n")
    index.refresh()
    leases = Leases(vault, poll=0.02)
    store = Store(vault, index.schema, index, leases)
    be(monkeypatch, FINCH)
    leases.acquire(scope_for(index.note("Knowledge/Old trick.md")), who=FINCH)
    paths = {"old": "Knowledge/Old trick.md", "new": "Knowledge/New trick.md"}
    outcome: dict = {}

    def take(key: str) -> None:
        try:
            outcome[key] = Leases(vault).acquire(Scope(paths[key], paths[key]), wait=5, who=WREN)
        except (LeaseHeld, LeaseRefused) as exc:
            outcome[key] = exc

    threads = [threading.Thread(target=take, args=(key,)) for key in paths]
    real_replace = os.replace

    def replace(src, dst) -> None:
        if not threads[0].is_alive() and not outcome:  # the note's move, not a later file write
            for t in threads:
                t.start()
            time.sleep(0.5)  # both try while the rename is under way
        real_replace(src, dst)

    monkeypatch.setattr(os, "replace", replace)
    store.rename("Old trick", "Knowledge/New trick")
    for t in threads:
        t.join(timeout=30)
    assert isinstance(outcome["new"], LeaseHeld), outcome  # Finch's lease followed the note before it moved
    assert isinstance(outcome["old"], LeaseRefused) and "moved or deleted" in str(outcome["old"])
    assert [(x.agent, x.scope.path) for x in leases.current()[0]] == [("Finch", "Knowledge/New trick.md")]


def test_l2_wait_bounds_the_whole_wait(vault, index, monkeypatch):
    be(monkeypatch, WREN)
    History(vault).close()
    leases = Leases(vault)
    store = Store(vault, index.schema, index, leases)
    with closing(sqlite3.connect(vault / ".praetorium" / "history.db", isolation_level=None)) as other:
        other.execute("BEGIN IMMEDIATE")  # another process holds the lease database
        began = time.monotonic()
        with pytest.raises(sqlite3.OperationalError, match="locked"):
            leases.acquire(scope_for(sqlite_note(index), "Gotchas"), wait=0.5, who=WREN)
        assert time.monotonic() - began < 6  # not its 30 s busy timeout
        other.execute("ROLLBACK")
    with vault_lock(vault):  # another writer holds the vault lock
        began = time.monotonic()
        with pytest.raises(LockTimeout):
            store.append("SQLite", "Reference", "2026-11-25: x.", today=TODAY, wait=0.5)
        assert time.monotonic() - began < 6  # not the lock's 10 s default


def test_l3_refusals_and_waits_leave_no_gap_in_the_log(vault, index, clock, monkeypatch):
    leases = Leases(vault, clock, poll=4)
    store = Store(vault, index.schema, index, leases)
    scope = scope_for(sqlite_note(index), "Gotchas")
    leases.acquire(scope, ttl=60, who=FINCH)
    be(monkeypatch, WREN)
    with pytest.raises(LeaseHeld):
        store.append("SQLite", "Gotchas", "2026-11-25: blocked.", today=TODAY)
    refused = events(vault)[-1]
    assert (refused["kind"], refused["detail"]["op"], refused["detail"]["cause"]) == ("refused", "append", "lease")
    with pytest.raises(LeaseHeld):
        leases.acquire(scope, wait=25, who=WREN)  # polls at 0, 4, 8 … 24, 25
    waits = [e["detail"] for e in events(vault) if e["kind"] == "wait"]
    assert [(w.get("outcome"), w.get("waited")) for w in waits] == [
        (None, None),
        (None, 12),
        (None, 24),
        ("timeout", 25),
    ]
    assert waits[0]["queue_position"] == 1
    lease = leases.acquire(scope, wait=60, who=WREN)  # Finch's lease lapses at 60 s, 25 s in
    last = [e for e in events(vault) if e["kind"] == "wait"][-1]
    assert lease.agent == "Wren" and last["detail"]["outcome"] == "in" and last["agent"] == "Wren"


def test_a_lapsed_lease_is_cleared_by_the_next_short_write(vault, index, clock, monkeypatch):
    leases = Leases(vault, clock)
    store = Store(vault, index.schema, index, leases)
    leases.acquire(scope_for(sqlite_note(index), "Gotchas"), ttl=10, who=FINCH)
    clock.advance(11)
    be(monkeypatch, WREN)
    store.append("SQLite", "Gotchas", "2026-11-25: after Finch's lease lapsed.", today=TODAY)
    expired = [e for e in events(vault) if e["kind"] == "expire"]
    assert len(expired) == 1 and expired[0]["agent"] == "Finch" and leases.current() == ([], [])


def test_l4_a_lease_is_held_at_most_thirty_minutes(vault, index, leases, clock):
    scope = scope_for(sqlite_note(index), "Gotchas")
    lease = leases.acquire(scope, ttl=600, who=FINCH)
    for _ in range(3):
        clock.advance(590)
        renewed = leases.renew(lease.token, ttl=600, who=FINCH)
    assert renewed.expires == lease.since + MAX_HOLD_S  # not 1770 + 600
    assert events(vault)[-1]["detail"]["limit"] is True
    clock.advance(31)
    with pytest.raises(LeaseRefused, match="expired"):
        leases.renew(lease.token, ttl=600, who=FINCH)
    assert leases.acquire(scope, who=WREN).agent == "Wren"
    expired = [e for e in events(vault) if e["kind"] == "expire"]
    assert expired[0]["agent"] == "Finch" and expired[0]["detail"]["limit"] is True


# --- the write operations --------------------------------------------------------------------------------------
@pytest.fixture
def store(vault, index, leases):
    return Store(vault, index.schema, index, leases)


def be(monkeypatch, who) -> None:
    """Run as this agent and session from here on, as legion would launch it."""
    monkeypatch.setenv("PRAETORIUM_AGENT", who["agent"])
    monkeypatch.setenv("PRAETORIUM_SESSION", who["session"])


def test_short_writes_respect_other_holders(vault, store, leases, index, monkeypatch):
    be(monkeypatch, WREN)
    gotchas = leases.acquire(scope_for(sqlite_note(index), "Gotchas"), who=FINCH)
    with pytest.raises(LeaseHeld, match="being edited by Finch"):
        store.append("SQLite", "Gotchas", "2026-11-25: blocked.", today=TODAY)
    with pytest.raises(LeaseHeld):
        store.supersede("SQLite", "busy timeout is 0", "blocked.", today=TODAY)
    store.append("SQLite", "Reference", "2026-11-25: another section is free.", today=TODAY)
    store.set_props("SQLite", {"owner": "Wren"}, today=TODAY)  # the frontmatter is outside the section
    be(monkeypatch, FINCH)
    store.append("SQLite", "Gotchas", "2026-11-25: by the holder.", today=TODAY)  # its own lease never blocks it
    whole = leases.acquire(scope_for(sqlite_note(index)), who=FINCH)
    be(monkeypatch, WREN)
    with pytest.raises(LeaseHeld):
        store.set_props("SQLite", {"owner": "Finch"}, today=TODAY)
    leases.release(whole.token, FINCH)
    leases.release(gotchas.token, FINCH)
    store.supersede("SQLite", "busy timeout is 0", "free again.", today=TODAY)


def test_a_short_write_can_wait_its_turn(vault, store, index, monkeypatch):
    be(monkeypatch, WREN)
    real = Leases(vault)
    held = real.acquire(scope_for(sqlite_note(index), "Gotchas"), who=FINCH)
    timer = threading.Timer(0.3, real.release, args=(held.token, FINCH))
    timer.start()
    store.leases = Leases(vault, poll=0.02)
    result = store.append("SQLite", "Gotchas", "2026-11-25: after waiting.", today=TODAY, wait=10)
    timer.join()
    assert result.section == "Gotchas"
    kinds = [e["kind"] for e in events(vault)]
    assert kinds.index("wait") < kinds.index("release") < kinds.index("append")


def test_write_needs_a_live_lease_covering_its_section(vault, store, index, clock, monkeypatch):
    be(monkeypatch, WREN)
    leases = store.leases
    h = sqlite_note(index).hash
    with pytest.raises(WriteRefused, match=r"needs a lease on Knowledge/SQLite\.md#Gotchas"):
        store.write_section("SQLite", "Gotchas", "- 2026-11-25: x.\n", h)
    other = leases.acquire(scope_for(sqlite_note(index), "Reference"), who=WREN)
    with pytest.raises(WriteRefused, match=r"covers Knowledge/SQLite\.md#Reference, not"):
        store.write_section("SQLite", "Gotchas", "- 2026-11-25: x.\n", h, lease=other.token)
    leases.release(other.token, WREN)  # a section around it can't be leased while someone holds the inner one
    outer = leases.acquire(scope_for(sqlite_note(index), "SQLite"), ttl=10, who=WREN)
    clock.advance(11)
    with pytest.raises(WriteRefused, match="expired or was released"):
        store.write_section("SQLite", "Gotchas", "- 2026-11-25: x.\n", h, lease=outer.token)
    outer = leases.acquire(scope_for(sqlite_note(index), "SQLite"), who=WREN)
    store.write_section("SQLite", "Gotchas", "- 2026-11-25: rewritten.\n", h, today=TODAY, lease=outer.token)
    assert "## Gotchas\n- 2026-11-25: rewritten.\n\n## Reference" in (vault / "Knowledge" / "SQLite.md").read_text(
        encoding="utf-8"
    )


def test_rename_needs_every_note_it_touches_free_and_leases_follow(vault, store, leases, index, monkeypatch):
    be(monkeypatch, FINCH)
    home = leases.acquire(scope_for(index.note("Home.md"), "Home"), who=WREN)  # Home links to demo-app
    with pytest.raises(LeaseHeld, match=r"Home\.md#Home is being edited"):
        store.rename("demo-app", "Projects/Web app")
    leases.release(home.token, WREN)
    own = leases.acquire(scope_for(index.note("Projects/demo-app.md")), who=FINCH)
    store.rename("demo-app", "Projects/Web app")  # the renamer's own lease on the note doesn't stop it
    moved = leases.get(own.token, FINCH)
    assert (moved.scope.path, moved.scope.note) == ("Projects/Web app.md", "Projects/Web app.md")


# --- the command line ------------------------------------------------------------------------------------------
def run(capsys, *argv):
    code = main(list(argv))
    out, err = capsys.readouterr()
    return code, out, err


def test_cli_lease_commands_and_read_notice(vault, capsys, monkeypatch):
    monkeypatch.setenv("PRAETORIUM_VAULT", str(vault))
    monkeypatch.setenv("PRAETORIUM_AGENT", "Finch")
    monkeypatch.setenv("PRAETORIUM_SESSION", "task-1")
    code, out, _ = run(capsys, "lease", "SQLite#Gotchas", "--ttl", "60", "--json")
    token = json.loads(out)["token"]
    assert code == 0 and json.loads(out)["scope"] == "Knowledge/SQLite.md#Gotchas"
    code, out, _ = run(capsys, "renew", token, "--ttl", "90")
    assert code == 0 and out.startswith("Renewed Knowledge/SQLite.md#Gotchas until")
    code, out, _ = run(capsys, "leases")
    assert code == 0 and "Knowledge/SQLite.md#Gotchas  Finch (task-1)" in out and token in out  # its holder sees it
    monkeypatch.setenv("PRAETORIUM_AGENT", "Wren")
    monkeypatch.setenv("PRAETORIUM_SESSION", "task-2")
    code, out, _ = run(capsys, "leases", "--json")
    assert token not in out and json.loads(out)["leases"][0]["agent"] == "Finch"  # nobody else does
    code, _, err = run(capsys, "release", token)
    assert code == 2 and "belongs to Finch (task-1)" in err
    code, out, err = run(capsys, "read", "SQLite#Gotchas")
    assert code == 0 and out.startswith("## Gotchas") and err.startswith("note: Knowledge/SQLite.md#Gotchas is being")
    code, out, _ = run(capsys, "read", "SQLite", "--json")
    assert json.loads(out)["lease"]["agent"] == "Finch"  # a summary read covers the whole note
    code, out, err = run(capsys, "read", "SQLite#Reference")
    assert code == 0 and not err  # nobody is editing that section
    code, _, err = run(capsys, "read", "SQLite#Gotchas", "--wait", "0.2")
    assert code == 3 and "Waited 0.2 s" in err
    code, _, err = run(capsys, "lease", "SQLite")
    assert code == 3 and err.startswith("busy: Knowledge/SQLite.md#Gotchas is being edited by Finch")
    code, _, err = run(capsys, "append", "SQLite", "--section", "Gotchas", "2026-11-25: x.")
    assert code == 3 and "--wait SECONDS" in err
    code, _, err = run(capsys, "lease", "SQLite#Nope")
    assert code == 2 and "no section 'Nope'" in err
    monkeypatch.delenv("PRAETORIUM_SESSION")
    code, _, err = run(capsys, "lease", "SQLite#Reference")
    assert code == 2 and "set PRAETORIUM_AGENT and PRAETORIUM_SESSION" in err
    monkeypatch.setenv("PRAETORIUM_AGENT", "Finch")
    monkeypatch.setenv("PRAETORIUM_SESSION", "task-1")
    code, out, _ = run(capsys, "release", token)
    assert code == 0 and out == "Released Knowledge/SQLite.md#Gotchas\n"
    code, out, _ = run(capsys, "leases", "--note", "SQLite", "--json")
    assert json.loads(out) == {"leases": [], "waiting": []}
    code, _, err = run(capsys, "release", token)
    assert code == 2 and "expired or was released" in err
