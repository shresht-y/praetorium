"""The CLI. Every test that uses a vault runs twice: in direct mode, and in client mode against an engine serving
that vault (Task 2d), so both modes are held to the same output and exit codes."""

import io
import json

import pytest

from conftest import events
from praetorium.cli import build_parser, main, parse
from praetorium.parse import BOM


@pytest.fixture(autouse=True, params=["direct", "client"])
def mode(request, monkeypatch):
    if request.param == "direct":
        yield "direct"
        return
    if "vault" not in request.fixturenames:
        pytest.skip("client mode needs a vault to serve")
    daemon = request.getfixturevalue("daemon")
    token, _ = request.getfixturevalue("tokens").new("cli")
    monkeypatch.setenv("PRAETORIUM_URL", daemon.urls[0])
    monkeypatch.setenv("PRAETORIUM_TOKEN", token)
    yield "client"
    assert daemon.engine._apis, "client mode never reached the engine"


def run(capsys, *argv):
    code = main(list(argv))
    out, err = capsys.readouterr()
    return code, out, err


def test_search_text_and_json(vault, capsys):
    code, out, _ = run(capsys, "search", "database is locked", "--vault", str(vault))
    assert code == 0 and out.startswith("1. Knowledge/SQLite › Gotchas") and "tokens" in out
    code, out, _ = run(capsys, "search", "database is locked", "--vault", str(vault), "--json", "--limit", "1")
    data = json.loads(out)
    assert data["results"][0]["note"] == "Knowledge/SQLite.md" and data["results"][0]["line"] == 18


def test_read_tiers(vault, capsys, monkeypatch):
    monkeypatch.setenv("PRAETORIUM_VAULT", str(vault))
    code, out, _ = run(capsys, "read", "sqlite3")
    assert code == 0 and "summary: SQLite lessons" in out and "## Gotchas  (~" in out and "links: [[demo-app]]" in out
    code, out, _ = run(capsys, "read", "SQLite#Reference")
    assert out.startswith("## Reference") and "^b-bm25" in out and "Gotchas" not in out
    code, out, _ = run(capsys, "read", "SQLite", "--tier", "full", "--json")
    assert json.loads(out)["text"].startswith("---")


def test_write_commands_and_exit_codes(vault, capsys, monkeypatch):
    monkeypatch.setenv("PRAETORIUM_VAULT", str(vault))
    code, out, _ = run(capsys, "append", "SQLite", "--section", "Gotchas", "2026-11-24: from the CLI.")
    assert code == 0 and out.startswith("Appended to Knowledge/SQLite.md › Gotchas")
    code, _, err = run(capsys, "append", "SQLite", "--section", "Gotchas", "undated")
    assert code == 2 and err.startswith("refused:")
    code, _, err = run(capsys, "read", "no such note")
    assert code == 1 and "No note matches" in err
    code, out, _ = run(capsys, "supersede", "SQLite", "--match", "from the CLI", "now from the hub.")
    assert code == 0 and out.startswith("Superseded a bullet in")


def test_append_and_supersede_take_their_text_from_a_file(vault, tmp_path, capsys, monkeypatch):
    """Task 2f, G6: text holding backticks keeps a command inside an agent's sandbox, so it can come from a file. In
    client mode the CLI reads the file and sends its text; the engine never sees the path."""
    monkeypatch.setenv("PRAETORIUM_VAULT", str(vault))
    bullet = tmp_path / "bullet.md"
    text = "2026-12-03: `git merge-tree` needs git 2.38; $(not run) and 'quotes' stay text.\r\n"
    bullet.write_text(BOM + text, encoding="utf-8")
    code, out, _ = run(capsys, "append", "SQLite", "--section", "Gotchas", "--file", str(bullet), "--json")
    assert code == 0
    block = json.loads(out)["block"]
    code, out, _ = run(capsys, "read", f"SQLite#^{block}")
    assert out.startswith("- 2026-12-03: `git merge-tree` needs git 2.38; $(not run) and 'quotes' stay text. ^")
    now = tmp_path / "now.txt"
    now.write_text("use `git` 2.38 or newer.\n", encoding="utf-8")
    code, _, _ = run(capsys, "supersede", "SQLite", "--match", "needs git 2.38", "--file", str(now))
    assert code == 0
    code, out, _ = run(capsys, "read", f"SQLite#^{block}")
    assert code == 0 and "use `git` 2.38 or newer." in out and "**Superseded" in out


def cp1252_stdin(text: str) -> io.TextIOWrapper:
    """Standard input as Windows gives a pipe to Python: UTF-8 bytes under a code-page decoder."""
    return io.TextIOWrapper(io.BytesIO(text.encode("utf-8")), encoding="cp1252")


def test_m2_text_from_standard_input_is_utf8(vault, capsys, monkeypatch):
    """Audit 2f M2: `--file -` and `--stdin` read the bytes as UTF-8, not with the console's code page."""
    monkeypatch.setenv("PRAETORIUM_VAULT", str(vault))
    bullet = "2026-12-03: café → naïve ✓, with `backticks`."
    monkeypatch.setattr("sys.stdin", cp1252_stdin(bullet + "\n"))
    code, out, _ = run(capsys, "append", "SQLite", "--section", "Gotchas", "--file", "-")
    assert code == 0 and out.startswith("Appended to Knowledge/SQLite.md › Gotchas")
    assert f"- {bullet} ^b-" in (vault / "Knowledge" / "SQLite.md").read_text(encoding="utf-8")
    monkeypatch.setattr("sys.stdin", cp1252_stdin("# Café\n\n## Gotchas\n- 2026-12-03: naïve ✓.\n"))
    code, _, _ = run(capsys, "create", "--type", "knowledge", "--title", "Cafe", "--prop", "summary=s", "--stdin")
    assert code == 0 and "- 2026-12-03: naïve ✓. ^b-" in (vault / "Knowledge" / "Cafe.md").read_text(encoding="utf-8")
    monkeypatch.setattr("sys.stdin", io.TextIOWrapper(io.BytesIO(b"2026-12-03: \xff bad"), encoding="cp1252"))
    code, _, err = run(capsys, "append", "SQLite", "--section", "Gotchas", "--file", "-")
    assert code == 1 and "isn't UTF-8" in err


@pytest.mark.parametrize(
    "case",
    [
        (("append", "SQLite", "--section", "Gotchas"), "not neither"),
        (("append", "SQLite", "--section", "Gotchas", "2026-12-03: x.", "--file", "b.md"), "not both"),
        (("supersede", "SQLite", "--match", "busy timeout"), "not neither"),
        (("append", "SQLite", "--section", "Gotchas", "--file", "missing.md"), "Can't read missing.md"),
        (("append", "SQLite", "--section", "Gotchas", "--file", "empty.md"), "empty.md holds no bullet"),
    ],
)
def test_text_given_twice_or_not_at_all_is_a_usage_error(vault, tmp_path, capsys, monkeypatch, case):
    argv, message = case
    monkeypatch.setenv("PRAETORIUM_VAULT", str(vault))
    monkeypatch.chdir(tmp_path)
    (tmp_path / "b.md").write_text("2026-12-03: y.", encoding="utf-8")
    (tmp_path / "empty.md").write_text("\n\n", encoding="utf-8")
    before = (vault / "Knowledge" / "SQLite.md").read_bytes()
    code, _, err = run(capsys, *argv)
    assert code == 1 and message in err
    assert (vault / "Knowledge" / "SQLite.md").read_bytes() == before
    code, out, _ = run(capsys, "read", "SQLite#Gotchas")  # the vault still answers, unchanged
    assert code == 0 and "y." not in out


def test_missing_vault(capsys, monkeypatch):
    monkeypatch.delenv("PRAETORIUM_VAULT", raising=False)
    code, _, err = run(capsys, "search", "x")
    assert code == 1 and "PRAETORIUM_VAULT" in err


def test_read_block(vault, capsys, monkeypatch):
    monkeypatch.setenv("PRAETORIUM_VAULT", str(vault))
    code, out, _ = run(capsys, "read", "SQLite#^b-bm25")
    assert code == 0 and out.startswith("- 2026-11-03: FTS5 `bm25()`")
    code, out, _ = run(capsys, "read", "SQLite^b-bm25", "--json")
    assert json.loads(out)["line"] == 23 and json.loads(out)["section"] == "Reference"
    code, _, err = run(capsys, "read", "SQLite#^nope")
    assert code == 1 and "Its block IDs: ^b-bm25" in err


def test_neighbors_and_backlinks(vault, capsys, monkeypatch):
    monkeypatch.setenv("PRAETORIUM_VAULT", str(vault))
    code, out, _ = run(capsys, "neighbors", "demo")
    assert code == 0 and "↔ Knowledge/SQLite.md" in out and "← Home.md" in out
    code, out, _ = run(capsys, "backlinks", "demo-app", "--unlinked", "--json")
    data = json.loads(out)
    assert {x["note"] for x in data["linked"]} == {"Home.md", "Knowledge/SQLite.md"}
    assert [x["note"] for x in data["unlinked"]] == ["Home.md"]
    assert [e["kind"] for e in events(vault)[-2:]] == ["neighbors", "backlinks"]


def test_search_grammar_errors_are_usage_errors(vault, capsys, monkeypatch):
    monkeypatch.setenv("PRAETORIUM_VAULT", str(vault))
    code, _, err = run(capsys, "search", "(sqlite")
    assert code == 1 and "Missing ')'" in err


def test_2b_commands(vault, capsys, monkeypatch):
    monkeypatch.setenv("PRAETORIUM_VAULT", str(vault))
    monkeypatch.setenv("PRAETORIUM_AGENT", "Finch")
    monkeypatch.setenv("PRAETORIUM_SESSION", "task-1")
    code, out, _ = run(capsys, "set-props", "SQLite", "owner=Finch", "tags=[a, b]", "--unset", "applies_to")
    assert code == 0 and out.startswith("Set properties on Knowledge/SQLite.md")
    code, out, _ = run(
        capsys,
        "create",
        "--type",
        "knowledge",
        "--title",
        "New one",
        "--prop",
        "summary=Short.",
        "--body",
        "# New one\n\n## Gotchas\n",
        "--json",
    )
    assert code == 0 and json.loads(out)["note"] == "Knowledge/New one.md"
    code, out, _ = run(capsys, "draft", "--type", "knowledge", "--title", "Idea")
    assert code == 0 and out.startswith("Drafted Inbox/drafts/Idea.md")
    code, out, _ = run(capsys, "read", "demo-app", "--json")
    h = json.loads(out)["hash"]
    code, _, err = run(capsys, "write", "demo-app#Summary", "--if-match", h, "--body", "Rewritten.")
    assert code == 2 and "needs a lease" in err
    code, out, _ = run(capsys, "lease", "demo-app#Summary", "--json")
    token = json.loads(out)["token"]
    code, out, _ = run(capsys, "write", "demo-app#Summary", "--if-match", h, "--lease", token, "--body", "Rewritten.")
    assert code == 0 and out.startswith("Rewrote Projects/demo-app.md › Summary")
    code, _, err = run(capsys, "write", "demo-app#Summary", "--if-match", h, "--lease", token, "--body", "Again.")
    assert code == 2 and "changed since you read it" in err
    code, out, _ = run(capsys, "release", token)
    assert code == 0 and out.startswith("Released Projects/demo-app.md#Summary")
    code, out, _ = run(capsys, "rename", "demo-app", "Projects/Web app")
    assert code == 0 and "rewrote 3 links in 2 other notes" in out
    code, out, _ = run(capsys, "versions", "Web app", "--json")
    ops = [v["op"] for v in json.loads(out)["versions"]]
    assert ops[:2] == ["rename", "write"]
    first = json.loads(out)["versions"][-1]["hash"]
    code, out, _ = run(capsys, "versions", "Web app", "--show", first)
    assert "A small web app." in out
    code, out, _ = run(capsys, "events", "--agent", "finch", "--kind", "rename")
    assert code == 0 and "Projects/Web app.md" in out
    code, out, _ = run(capsys, "search", "agent:Finch", "--json")
    assert "Projects/Web app.md" in {r["note"] for r in json.loads(out)["results"]}


def test_l6_a_busy_database_is_exit_code_3(vault, capsys, monkeypatch):
    import sqlite3

    from praetorium import api

    def busy(*args, **kwargs):
        raise sqlite3.OperationalError("database is locked")

    monkeypatch.setattr(api, "search", busy)
    code, _, err = run(capsys, "search", "x", "--vault", str(vault))
    assert code == 3 and err.startswith("busy:")


# --- shared names (Task 2g) --------------------------------------------------------------------------------------
def test_a_shared_name_is_refused_with_its_links_and_goes_through_with_the_flag(vault, capsys):
    create = ("create", "--type", "project", "--title", "SQLite", "--prop", "summary=s", "--vault", str(vault))
    code, _, err = run(capsys, *create)
    assert code == 2 and err.startswith("refused: Projects/SQLite.md would share its name with Knowledge/SQLite.md")
    assert "Home.md (1), Projects/demo-app.md (1)" in err and "--shared-name" in err
    code, _, err = run(capsys, *create, "--json")
    refusal = json.loads(err)
    assert code == 2 and refusal["error"] == "refused" and refusal["shared_with"] == ["Knowledge/SQLite.md"]
    assert {(ln["note"], ln["change"]) for ln in refusal["links"]} == {
        ("Home.md", "captured"),
        ("Projects/demo-app.md", "captured"),
    }
    assert not (vault / "Projects" / "SQLite.md").exists()
    code, out, _ = run(capsys, *create, "--shared-name")
    assert code == 0
    assert out.startswith("Created Projects/SQLite.md, sharing its name with Knowledge/SQLite.md; qualified 2 links")
    assert "[[Knowledge/SQLite]]" in (vault / "Home.md").read_text(encoding="utf-8")

    code, _, err = run(capsys, "rename", "Old trick", "Knowledge/Home", "--vault", str(vault))
    assert code == 2 and "No link would change today" in err
    code, out, _ = run(
        capsys, "rename", "Old trick", "Knowledge/Home", "--shared-name", "--json", "--vault", str(vault)
    )
    assert code == 0 and json.loads(out)["shared_with"] == ["Home.md"]


def test_draft_takes_the_flag_too(vault, capsys):
    draft = ("draft", "--type", "knowledge", "--title", "SQLite", "--body", "# SQLite", "--vault", str(vault))
    code, _, err = run(capsys, *draft)
    assert code == 2 and "Inbox/drafts/SQLite.md would share its name" in err
    code, out, _ = run(capsys, *draft, "--shared-name", "--json")
    payload = json.loads(out)
    assert code == 0 and payload["note"] == "Inbox/drafts/SQLite.md"
    assert payload["rewritten"] == ["Home.md", "Projects/demo-app.md"] and payload["links"] == 2


def test_l3_the_output_counts_the_new_notes_own_qualified_links(vault, capsys):
    body = "# SQLite\n\n- 2026-12-04: see [[SQLite]].\n"
    create = ("create", "--type", "project", "--title", "SQLite", "--prop", "summary=s", "--body", body)
    code, out, _ = run(capsys, *create, "--shared-name", "--vault", str(vault))
    assert code == 0 and "; qualified 2 links in 2 other notes and 1 in its own text; hash " in out
    code, out, _ = run(
        capsys,
        "draft",
        "--type",
        "knowledge",
        "--title",
        "SQLite",
        "--body",
        body,
        "--shared-name",
        "--json",
        "--vault",
        str(vault),
    )
    assert code == 0 and json.loads(out)["own_links"] == 1


@pytest.mark.parametrize(
    "argv, dest, text",
    [
        (["append", "SQLite", "--section", "Gotchas", "2026-12-06: x."], "bullet", "2026-12-06: x."),
        (["append", "SQLite", "2026-12-06: x.", "--section", "Gotchas"], "bullet", "2026-12-06: x."),
        (["supersede", "SQLite", "--match", "old", "what is true"], "now_true", "what is true"),
        (["append", "SQLite", "--section", "Gotchas", "--file", "-"], "bullet", None),
    ],
)
def test_the_text_after_an_option_is_the_commands_text_on_every_python(argv, dest, text):
    """Python 3.11's argparse took `append Note --section S "text"` for an empty bullet and an unrecognized
    argument (CI on 3.11, Phase 2's PR); 3.12 and later don't. `parse` gives the text its place on both."""
    assert getattr(parse(build_parser(), argv), dest) == text


def test_arguments_left_over_are_still_a_usage_error(capsys):
    with pytest.raises(SystemExit) as caught:
        parse(build_parser(), ["append", "SQLite", "--section", "Gotchas", "2026-12-06: x.", "extra"])
    err = capsys.readouterr().err  # 3.11 names the text too, as it left both over
    assert caught.value.code == 2 and "unrecognized arguments: " in err and err.rstrip().endswith(" extra")


def test_the_engine_prints_the_answer_as_the_cli_does(vault, capsys):
    """Task 3f: the search screen's "What an agent would get" is the CLI's own text, made by the engine."""
    from praetorium.api import Api

    for query, extra in (("database is locked", []), ("sqlite", ["--unit", "section"]), ("nothingmatcheshere", [])):
        code, out, _ = run(capsys, "search", query, "--vault", str(vault), *extra)
        assert code == 0
        with Api(vault) as api:
            unit = extra[1] if extra else "bullet"
            answer = api.search(query, unit=unit, printed=True)
            assert "printed" not in api.search(query, unit=unit)
        assert answer["printed"] + "\n" == out
