import json

from praetorium.cli import main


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


def test_missing_vault(capsys, monkeypatch):
    monkeypatch.delenv("PRAETORIUM_VAULT", raising=False)
    code, _, err = run(capsys, "search", "x")
    assert code == 1 and "PRAETORIUM_VAULT" in err
