"""Link-out URL templates (linkouts.py, `serve --link`, `GET /health`) and revision numbers on `/versions`, Task 3g
increment 2."""

import re
import sys
from pathlib import Path

import pytest

from conftest import Client
from praetorium import autostart
from praetorium.api import Api
from praetorium.cli import main as cli_main
from praetorium.errors import UsageError
from praetorium.history import History
from praetorium.linkouts import MAX_LENGTH, MAX_LINKS, PLACEHOLDERS, check_links
from praetorium.server import Daemon
from praetorium.server import main as daemon_main

RUN = "run=https://hub.tailnet.ts.net:8080/runs/{session}?agent={agent}"
GRAFANA = "grafana=http://127.0.0.1:3000/d/legion?from={from}&to={to}&var-note={note}&x={{literal}}"


# --- the templates -------------------------------------------------------------------------------------------------
def test_templates_are_kept_in_order_as_given():
    assert check_links([RUN, GRAFANA]) == [
        {"name": "run", "template": RUN.removeprefix("run=")},
        {"name": "grafana", "template": GRAFANA.removeprefix("grafana=")},
    ]
    assert check_links(None) == [] and check_links([]) == []
    every = "/".join("{" + p + "}" for p in PLACEHOLDERS)
    assert check_links([f"all=https://h/{every}"])[0]["template"] == f"https://h/{every}"


@pytest.mark.parametrize(
    ("spec", "message"),
    [
        ("run", "give NAME=TEMPLATE"),
        ("run=", "give NAME=TEMPLATE"),
        ("Run=https://h/", "a name is lower-case"),
        ("9run=https://h/", "a name is lower-case"),
        ("r_n=https://h/", "a name is lower-case"),
        ("run=javascript:alert(1)", "http:// or https://"),
        ("run=file:///C:/x", "http:// or https://"),
        ("run=//h/runs", "http:// or https://"),
        ("run=https:///runs", "http:// or https://"),
        ("run=https://{agent}.example/", "only after it"),
        ("run=https://h:{seq}/", "only after it"),
        ("run=https://h/{token}", "no placeholder {token}"),
        ("run=https://h/{}", "no placeholder {}"),
        ("run=https://h/{0}", "no placeholder {0}"),
        ("run=https://h/{agent.x}", "no placeholder {agent.x}"),
        ("run=https://h/{ts:%Y}", "takes no format"),
        ("run=https://h/{agent!r}", "takes no format"),
        ("run=https://h/{agent", "a lone brace"),
        ("run=https://h/agent}", "a lone brace"),
        ("run=https://h/a b", "spaces or control"),
        ("run=https://h/a\tb", "spaces or control"),
        ("run=https://h/" + "x" * MAX_LENGTH, f"at most {MAX_LENGTH} characters"),
        ("run=http://[::1/runs/{session}", "not a URL"),  # 3g audit L2: urlsplit raised, a traceback at start
    ],
)
def test_a_template_the_hub_mustnt_use_is_refused(spec, message):
    with pytest.raises(UsageError, match=re.escape(message)):
        check_links([spec])


def test_names_are_unique_and_links_are_capped():
    with pytest.raises(UsageError, match="given twice"):
        check_links([RUN, RUN])
    with pytest.raises(UsageError, match=f"at most {MAX_LINKS} links"):
        check_links([f"l{n}=https://h/{n}" for n in range(MAX_LINKS + 1)])
    assert len(check_links([f"l{n}=https://h/{n}" for n in range(MAX_LINKS)])) == MAX_LINKS


# --- the engine --------------------------------------------------------------------------------------------------
def test_health_serves_the_links(vault, tokens):
    tokens.new("t")
    token, _ = tokens.new("c")
    d = Daemon(vault, tokens, [("127.0.0.1", 0)], quiet=True, links=check_links([RUN, GRAFANA]))
    d.start()
    try:
        status, body = Client(d.urls[0], token).get("/health")
        assert status == 200
        assert body["links"] == [
            {"name": "run", "template": RUN.removeprefix("run=")},
            {"name": "grafana", "template": GRAFANA.removeprefix("grafana=")},
        ]
    finally:
        d.stop()


def test_health_has_no_links_by_default(daemon, token):
    assert Client(daemon.urls[0], token).get("/health")[1]["links"] == []


def test_serve_refuses_a_bad_link_at_start(vault, tokens, capsys):
    tokens.new("t")
    serve = ["--token-file", str(tokens.path), "serve", "--vault", str(vault), "--port", "0"]
    assert daemon_main([*serve, "--link", "run=ftp://h/{session}"]) == 1
    assert "--link run: a template must be an http:// or https:// URL" in capsys.readouterr().err


@pytest.mark.skipif(sys.platform != "win32", reason="autostart is Windows only: elsewhere it stops before the links")
def test_autostart_refuses_a_bad_link_at_start(vault, tokens, capsys):
    tokens.new("t")
    install = ["--token-file", str(tokens.path), "autostart", "install", "--vault", str(vault)]
    assert daemon_main([*install, "--link", "run=https://{agent}/"]) == 1
    assert "only after it" in capsys.readouterr().err


def test_autostart_passes_the_links_on():
    argv = autostart.serve_arguments(Path("t"), Path("v"), [], 1, Path("l"), links=[RUN, GRAFANA])
    assert argv[-4:] == ["--link", RUN, "--link", GRAFANA]
    assert "--link" not in autostart.serve_arguments(Path("t"), Path("v"), [], 1, Path("l"))


# --- revision numbers ----------------------------------------------------------------------------------------------
def test_each_version_has_its_place_in_the_notes_whole_history(vault):
    with Api(vault) as api:
        for n in range(3):
            api.append("SQLite", "Gotchas", f"2026-11-25: bullet {n}.")
        every = api.versions("SQLite", limit=1000)["versions"]
        assert [v["revision"] for v in every] == list(range(len(every), 0, -1))  # newest first, 1 is the first
        page = api.versions("SQLite", limit=2)["versions"]
        assert [v["revision"] for v in page] == [len(every), len(every) - 1]  # counted over all, not the page
        api.rename("SQLite", "Knowledge/SQLite engine.md")
        api.append("SQLite engine", "Gotchas", "2026-11-25: after the move.")
        moved = api.versions("SQLite engine", limit=1000)["versions"]
    assert len(moved) == len(every) + 2  # the rename and the append
    assert [v["revision"] for v in moved] == list(range(len(moved), 0, -1))
    with History(vault) as history:  # the history layer gives it too
        latest = history.versions("Knowledge/SQLite engine.md", limit=2)
    assert [v.revision for v in latest] == [len(moved), len(moved) - 1]


def test_l7_prae_versions_shows_the_revision(vault, capsys):
    """The text output left the revision out; only --json had it (3g audit L7)."""
    with Api(vault) as api:
        api.append("SQLite", "Gotchas", "2026-11-25: one more.")
        count = len(api.versions("SQLite", limit=1000)["versions"])
    assert cli_main(["versions", "SQLite", "--vault", str(vault), "--limit", "2"]) == 0
    lines = capsys.readouterr().out.splitlines()
    assert lines[1].lstrip().startswith(f"r{count} ") and lines[2].lstrip().startswith(f"r{count - 1} ")


def test_versions_over_http_carry_the_revision(client):
    client.post("/ops/append", {"note": "SQLite", "section": "Gotchas", "text": "2026-11-25: over HTTP."})
    status, body = client.get("/versions/SQLite?limit=1")
    _, every = client.get("/versions/SQLite?limit=1000")
    assert status == 200 and body["versions"][0]["revision"] == len(every["versions"])
