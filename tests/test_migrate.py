"""Migrations (`prae migrate note-ids|block-ids`) and block IDs on `append`, Task 2f increment 4: a dry run that lists
every change and ends with a plan hash, an apply that refuses unless the vault still gives that plan, and changes
that only ever insert."""

import json
import re
import shutil
from pathlib import Path

import pytest

from conftest import events, read
from praetorium import migrate
from praetorium.api import Api
from praetorium.cli import EXIT_OK, EXIT_REFUSED, EXIT_USAGE, main
from praetorium.errors import LeaseHeld, WriteRefused
from praetorium.history import History
from praetorium.parse import BLOCK_ID, parse_note
from praetorium.schema import load_schema
from praetorium.store import Store

EVAL_VAULT = Path(__file__).parent.parent / "eval" / "vault"
ID = re.compile(r" \^b-[0-9a-f]{4}$")


def cli(capsys, *argv: str) -> tuple[int, str, str]:
    code = main(list(argv))
    out, err = capsys.readouterr()
    return code, out, err


def snapshot(vault: Path) -> dict[str, bytes]:
    return {p.relative_to(vault).as_posix(): p.read_bytes() for p in vault.rglob("*.md")}


def only_inserted(old: bytes, new: bytes) -> list[str]:
    """The pieces `new` adds to `old`, checking that it removes or changes nothing: each old line is in `new`
    unchanged, or with text added at its end (before its line ending)."""
    added, rest = [], new.decode("utf-8").splitlines(keepends=True)
    for line in old.decode("utf-8").splitlines(keepends=True):
        while rest and rest[0] != line and not _grown(line, rest[0]):
            added.append(rest.pop(0))  # an inserted line
        assert rest, f"line lost: {line!r}"
        got = rest.pop(0)
        if got != line:
            body = line.rstrip("\r\n")
            added.append(got[len(body) : len(got) - (len(line) - len(body))])
    return added + rest


def _grown(line: str, got: str) -> bool:
    body, ending = line.rstrip("\r\n"), line[len(line.rstrip("\r\n")) :]
    return got.startswith(body) and got.endswith(ending) and len(got) > len(line)


def plan(vault: Path, kind: str) -> dict:
    with Api(vault) as api:
        return api.migrate(kind)


def apply(vault: Path, kind: str, plan_hash: str) -> dict:
    with Api(vault) as api:
        return api.migrate(kind, plan=plan_hash)


@pytest.fixture
def evalvault(tmp_path: Path, monkeypatch) -> Path:
    dest = tmp_path / "evalvault"
    shutil.copytree(EVAL_VAULT, dest)
    for var in ("PRAETORIUM_AGENT", "PRAETORIUM_ROLE", "PRAETORIUM_SESSION", "PRAETORIUM_URL", "PRAETORIUM_TOKEN"):
        monkeypatch.delenv(var, raising=False)
    return dest


# --- block IDs -------------------------------------------------------------------------------------------------
def test_block_ids_dry_run_writes_nothing_and_apply_only_inserts_ids(evalvault):
    before = snapshot(evalvault)
    dry = plan(evalvault, "block-ids")
    assert snapshot(evalvault) == before
    assert dry["applied"] is False and dry["counts"]["changes"] > 40
    assert plan(evalvault, "block-ids")["plan"] == dry["plan"]  # the same files give the same plan

    done = apply(evalvault, "block-ids", dry["plan"])
    assert done["applied"] is True and done["counts"] == dry["counts"]
    after = snapshot(evalvault)
    for path, old in before.items():
        added = only_inserted(old, after[path])
        assert all(ID.fullmatch(piece) for piece in added), (path, added)
        note = parse_note(path, after[path].decode("utf-8"))
        bullets = [b for b in note.blocks if b.kind == "bullet"]
        assert all(b.block_id for b in bullets), path  # superseded and archived bullets included
        assert len({b.block_id.lower() for b in bullets}) == len(bullets)
    assert sum(len(only_inserted(before[p], after[p])) for p in before) == dry["counts"]["changes"]


def test_a_rerun_finds_nothing_and_the_old_plan_is_refused(evalvault, capsys):
    dry = plan(evalvault, "block-ids")
    apply(evalvault, "block-ids", dry["plan"])
    again = plan(evalvault, "block-ids")
    assert again["counts"]["changes"] == 0 and again["counts"]["done"] == dry["counts"]["notes"] + dry["counts"]["done"]
    before = snapshot(evalvault)
    code, _, err = cli(capsys, "migrate", "block-ids", "--apply", "--plan", dry["plan"], "--vault", str(evalvault))
    assert code == EXIT_REFUSED and "changed since that dry run" in err
    assert snapshot(evalvault) == before


def test_a_note_changed_after_the_dry_run_refuses_the_whole_migration(evalvault):
    dry = plan(evalvault, "block-ids")
    docker = evalvault / "Knowledge" / "Docker.md"
    docker.write_bytes(docker.read_bytes() + b"- 2026-12-02: a bullet added in Obsidian after the dry run.\n")
    before = snapshot(evalvault)
    with pytest.raises(WriteRefused, match="changed since that dry run"):
        apply(evalvault, "block-ids", dry["plan"])
    assert snapshot(evalvault) == before
    refused = events(evalvault)[-1]
    assert refused["kind"] == "refused" and refused["detail"]["op"] == "migration"


def test_a_lease_on_a_note_it_changes_refuses_it(evalvault, monkeypatch):
    for var, value in (("PRAETORIUM_AGENT", "Finch"), ("PRAETORIUM_ROLE", "vault"), ("PRAETORIUM_SESSION", "s1")):
        monkeypatch.setenv(var, value)
    with Api(evalvault) as api:
        api.lease("Docker#Gotchas")
    monkeypatch.setenv("PRAETORIUM_AGENT", "Owner")
    dry = plan(evalvault, "block-ids")
    before = snapshot(evalvault)
    with pytest.raises(LeaseHeld):
        apply(evalvault, "block-ids", dry["plan"])
    assert snapshot(evalvault) == before


def test_m1_a_migration_that_fails_partway_logs_what_it_wrote_and_says_so(evalvault, monkeypatch):
    """Audit 2f M1: a write that fails partway (a file another program holds open on Windows) left the notes before it
    migrated, with no events, and said nothing was written. Now each note is logged as it is written, the error
    names them, and a new dry run covers only the rest."""
    from praetorium import store as store_module

    dry = plan(evalvault, "block-ids")
    assert len(dry["notes"]) >= 3
    real, calls = store_module.atomic_write, []

    def locked_third(path, text):
        calls.append(path)
        if len(calls) == 3:
            raise WriteRefused(f"{path.name} stayed locked by another program, so it wasn't written.")
        real(path, text)

    monkeypatch.setattr(store_module, "atomic_write", locked_third)
    with pytest.raises(WriteRefused) as refused:
        apply(evalvault, "block-ids", dry["plan"])
    first_two = [n["note"] for n in dry["notes"][:2]]
    message = str(refused.value)
    assert "stopped partway" in message and f"2 of {len(dry['notes'])} notes" in message
    assert all(note in message for note in first_two) and dry["notes"][2]["note"] not in message.split("notes:")[1]
    logged = [e["note"] for e in events(evalvault, 200) if e["kind"] == "migration"]
    assert logged == first_two
    monkeypatch.setattr(store_module, "atomic_write", real)
    again = plan(evalvault, "block-ids")
    assert [n["note"] for n in again["notes"]] == [n["note"] for n in dry["notes"][2:]]


def test_each_note_is_versioned_and_logged_as_a_migration(evalvault):
    dry = plan(evalvault, "block-ids")
    apply(evalvault, "block-ids", dry["plan"])
    logged = [e for e in events(evalvault, 200) if e["kind"] == "migration"]
    assert sorted(e["note"] for e in logged) == sorted(n["note"] for n in dry["notes"])
    assert {(e["detail"]["migration"], e["detail"]["plan"], e["detail"]["review"]) for e in logged} == {
        ("block-ids", dry["plan"], False)
    }
    with History(evalvault) as history:
        latest = history.versions("Knowledge/Docker.md")[0]
    assert latest.op == "migration"


def test_ids_go_on_a_list_item_own_last_line_before_its_children(tmp_path):
    vault = tmp_path / "v"
    (vault / "Knowledge").mkdir(parents=True)
    text = (
        "---\ntype: knowledge\nstatus: active\nsummary: s.\n---\n## Gotchas\n"
        "- 2026-01-01: one line.\n"
        "- 2026-01-02: a parent\n  - a child\n  - another child ^kid\n"
        "- 2026-01-03: wraps onto\n  a second line\n  - and has a child\n"
        "- 2026-01-04: has one already ^keep\n"
        "- \n- [ ]\n"
        "Lessons paragraph.\n"
    )
    (vault / "Knowledge" / "N.md").write_text(text, encoding="utf-8")
    dry = plan(vault, "block-ids")
    lines = {c["line"]: c for c in dry["notes"][0]["changes"]}
    assert sorted(lines) == [7, 8, 12]  # not the children, the ID'd item, the empty items or the paragraph
    assert lines[12]["before"] == "  a second line"
    apply(vault, "block-ids", dry["plan"])
    note = parse_note("Knowledge/N.md", read(vault / "Knowledge" / "N.md"))
    parent = note.block_at(7)
    assert parent is not None and parent.block_id == lines[8]["after"].rsplit("^", 1)[1]
    assert note.block("kid") is None  # a child's ID is the child's: not the parent's (and children aren't blocks)
    assert plan(vault, "block-ids")["counts"]["changes"] == 0


def test_a_bullet_at_the_word_limit_or_breaking_a_rule_already_still_gets_its_id(tmp_path):
    vault = tmp_path / "v"
    (vault / "Knowledge").mkdir(parents=True)
    full = "2026-01-01: " + " ".join(["word"] * 59)  # 60 words: the limit
    text = f"---\ntype: knowledge\nstatus: active\nsummary: s.\n---\n## Gotchas\n- {full}\n- no date here\n"
    (vault / "Knowledge" / "N.md").write_text(text, encoding="utf-8")
    dry = plan(vault, "block-ids")
    assert apply(vault, "block-ids", dry["plan"])["counts"]["changes"] == 2


def test_crlf_bom_and_files_that_are_not_utf8(tmp_path):
    vault = tmp_path / "v"
    (vault / "Knowledge").mkdir(parents=True)
    crlf = (
        b"\xef\xbb\xbf---\r\ntype: knowledge\r\nstatus: active\r\nsummary: s.\r\n---\r\n## Gotchas\r\n- 2026-01-01: a."
    )
    latin = b"---\ntype: knowledge\nstatus: active\nsummary: s.\n---\n## Gotchas\n- 2026-01-01: caf\xe9.\n"
    (vault / "Knowledge" / "crlf.md").write_bytes(crlf)
    (vault / "Knowledge" / "latin.md").write_bytes(latin)
    why = f"not UTF-8 (byte {latin.index(bytes([0xE9]))}); left as it is"
    for kind in migrate.KINDS:
        dry = plan(vault, kind)
        assert dry["skipped"] == [{"note": "Knowledge/latin.md", "why": why}]
        apply(vault, kind, dry["plan"])
    new = (vault / "Knowledge" / "crlf.md").read_bytes()
    assert new.startswith(b"\xef\xbb\xbf---\r\nid: n-") and b"\n" not in new.replace(b"\r\n", b"")
    assert ID.fullmatch(new.decode("utf-8").rsplit("- 2026-01-01: a.", 1)[1])  # the last line had no line ending
    assert (vault / "Knowledge" / "latin.md").read_bytes() == latin


# --- note ids --------------------------------------------------------------------------------------------------
def test_note_ids_go_first_in_the_frontmatter_and_notes_without_one_get_one(tmp_path):
    vault = tmp_path / "v"
    (vault / "Knowledge").mkdir(parents=True)
    files = {
        "Knowledge/plain.md": b"\xef\xbb\xbf# No frontmatter\n\n- 2026-01-01: a.\n",
        "Knowledge/has.md": b"---\nid: n-11111111\ntype: knowledge\n---\n",
        "Knowledge/twin.md": b"---\nid: n-11111111\n---\n",
        "Knowledge/blank.md": b"---\nid:\ntype: knowledge\n---\n",
        "Knowledge/new.md": b"---\r\ntype: knowledge\r\n---\r\nbody\r\n",
    }
    for path, raw in files.items():
        (vault / path).write_bytes(raw)
    dry = plan(vault, "note-ids")
    assert [n["note"] for n in dry["notes"]] == ["Knowledge/new.md", "Knowledge/plain.md"]
    assert dry["duplicates"] == {"n-11111111": ["Knowledge/has.md", "Knowledge/twin.md"]}
    assert dry["skipped"] == [{"note": "Knowledge/blank.md", "why": "its `id` (line 2) is empty or a list"}]
    apply(vault, "note-ids", dry["plan"])
    new, plain = (vault / "Knowledge/new.md").read_bytes(), (vault / "Knowledge/plain.md").read_bytes()
    assert re.fullmatch(rb"---\r\nid: n-[0-9a-f]{8}\r\ntype: knowledge\r\n---\r\nbody\r\n", new)
    assert re.fullmatch(rb"\xef\xbb\xbf---\nid: n-[0-9a-f]{8}\n---\n# No frontmatter\n\n- 2026-01-01: a.\n", plain)
    for path in ("Knowledge/has.md", "Knowledge/twin.md", "Knowledge/blank.md"):
        assert (vault / path).read_bytes() == files[path]
    with Api(vault) as api:
        ids = {m.id for m in api.index.meta.values()}
    assert len(ids - {None, "", "n-11111111"}) == 2  # blank.md's `id:` reads as ""


def test_note_ids_on_the_eval_vault_only_insert_an_id_line(evalvault):
    before = snapshot(evalvault)
    dry = plan(evalvault, "note-ids")
    apply(evalvault, "note-ids", dry["plan"])
    after = snapshot(evalvault)
    for path, old in before.items():
        added = only_inserted(old, after[path])
        assert len(added) == 1 and re.fullmatch(r"id: n-[0-9a-f]{8}\n", added[0]), (path, added)
    assert plan(evalvault, "note-ids")["counts"]["changes"] == 0


# --- the command -----------------------------------------------------------------------------------------------
def test_the_command_reports_then_applies(evalvault, capsys, monkeypatch):
    monkeypatch.setenv("PRAETORIUM_URL", "http://127.0.0.1:9")  # an engine that isn't there: migrate never asks it
    monkeypatch.setenv("PRAETORIUM_TOKEN", "prae_x")
    code, out, err = cli(capsys, "migrate", "block-ids", "--vault", str(evalvault))
    assert code == EXIT_OK and out.startswith("migrate block-ids: dry run, nothing written.")
    assert "under the vault lock" in err
    assert "Knowledge/Docker.md (" in out and "    before: - 2026-" in out and "    after:  - 2026-" in out
    hash_ = re.search(r"--plan ([0-9a-f]{12})$", out.strip()).group(1)
    code, out, _ = cli(capsys, "migrate", "block-ids", "--apply", "--plan", hash_, "--vault", str(evalvault), "--json")
    assert code == EXIT_OK and json.loads(out)["applied"] is True
    code, out, _ = cli(capsys, "migrate", "block-ids", "--vault", str(evalvault))
    assert "Nothing to change." in out


@pytest.mark.parametrize("extra", [("--apply",), ("--plan", "abc")])
def test_apply_and_plan_go_together(evalvault, capsys, extra):
    code, _, err = cli(capsys, "migrate", "note-ids", *extra, "--vault", str(evalvault))
    assert code == EXIT_USAGE and "--apply needs --plan" in err


def test_migrate_is_not_an_mcp_tool():
    from praetorium.mcp import NOT_TOOLS

    assert "migrate" in NOT_TOOLS


# --- append ----------------------------------------------------------------------------------------------------
def test_append_gives_each_new_bullet_a_unique_block_id(vault, capsys):
    store = Store(vault, load_schema(vault))
    first = store.append("SQLite", "Gotchas", "2026-12-02: first.")
    second = store.append("SQLite", "Gotchas", "2026-12-02: second.")
    assert re.fullmatch(r"b-[0-9a-f]{4}", first.block) and first.block != second.block
    code, out, _ = cli(capsys, "read", f"SQLite#^{first.block}", "--vault", str(vault), "--json")
    assert code == EXIT_OK and "2026-12-02: first." in json.loads(out)["text"]
    logged = [e for e in events(vault) if e["kind"] == "append"]
    assert logged[-1]["detail"]["block"] == second.block and logged[-1]["detail"]["text"] == "2026-12-02: second."
    code, out, _ = cli(capsys, "append", "SQLite", "--section", "Gotchas", "2026-12-02: third.", "--vault", str(vault))
    assert code == EXIT_OK and re.search(r"\(line \d+, \^b-[0-9a-f]{4}\)", out)


def test_append_keeps_an_id_it_is_given_unless_the_note_has_it(vault):
    store = Store(vault, load_schema(vault))
    assert store.append("SQLite", "Gotchas", "2026-12-02: mine. ^my-id").block == "my-id"
    with pytest.raises(WriteRefused, match="already has a block \\^B-BM25"):
        store.append("SQLite", "Gotchas", "2026-12-02: clash. ^B-BM25")


def test_new_block_id():
    assert migrate.new_block_id(set(), "seed") == migrate.new_block_id(set(), "seed")
    first = migrate.new_block_id(set(), "seed")
    assert migrate.new_block_id({first}, "seed") != first
    assert BLOCK_ID.search(f"text ^{migrate.new_block_id(set())}")
