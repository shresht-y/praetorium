"""The shared operations layer (api.py) and per-request identity (identity.py), Task 2d increment 1."""

import json
import threading
from pathlib import Path

import pytest

from conftest import events
from praetorium.api import Api
from praetorium.errors import UsageError
from praetorium.history import History
from praetorium.identity import acting_as, identity


def test_identity_defaults_to_the_environment(monkeypatch):
    monkeypatch.delenv("PRAETORIUM_AGENT", raising=False)
    assert identity() == {"agent": "guest", "role": "", "session": ""}
    monkeypatch.setenv("PRAETORIUM_AGENT", "Finch")
    monkeypatch.setenv("PRAETORIUM_SESSION", "task-1/2")
    assert identity()["agent"] == "Finch" and identity()["session"] == "task-1/2"


def test_acting_as_overrides_the_environment_and_resets(monkeypatch):
    monkeypatch.setenv("PRAETORIUM_AGENT", "Finch")
    with acting_as({"agent": "Wren", "role": "vault", "session": "s1"}):
        assert identity() == {"agent": "Wren", "role": "vault", "session": "s1"}
        with acting_as({"agent": "  ", "session": "s2"}):  # a blank agent is a guest
            assert identity() == {"agent": "guest", "role": "", "session": "s2"}
        assert identity()["agent"] == "Wren"
    assert identity()["agent"] == "Finch"


def test_threads_write_under_their_own_identity(vault):
    """The engine serves many agents from one process: each request thread acts as its own caller."""
    errors: list[BaseException] = []
    barrier = threading.Barrier(2)

    def work(agent: str) -> None:
        try:
            with acting_as({"agent": agent, "role": "vault", "session": f"{agent}-1"}), Api(vault) as api:
                barrier.wait()
                for n in range(3):
                    api.append("SQLite", "Gotchas", f"2026-11-25: {agent} bullet {n}.")
        except BaseException as exc:
            errors.append(exc)

    threads = [threading.Thread(target=work, args=(name,)) for name in ("Wren", "Finch")]
    for t in threads:
        t.start()
    for t in threads:
        t.join()
    assert not errors
    appends = [e for e in events(vault) if e["kind"] == "append"]
    assert len(appends) == 6
    for e in appends:
        assert e["detail"]["text"].split(": ", 1)[1].startswith(e["agent"])
        assert e["session"] == f"{e['agent']}-1" and e["role"] == "vault"
    with History(vault) as history:
        versions = history.versions("Knowledge/SQLite.md", limit=50)
    assert {v.agent for v in versions if v.op == "append"} == {"Wren", "Finch"}


def test_versions_name_the_writers_role(vault):
    """The reading view (Task 3e) shows who wrote a note by profile, found by name or role as /agents finds it."""
    with acting_as({"agent": "Wren", "role": "scribe", "session": "s1"}), Api(vault) as api:
        api.append("Knowledge/SQLite.md", "Gotchas", "- 2026-12-11: a new gotcha.")
        latest = api.versions("Knowledge/SQLite.md")["versions"][0]
    assert (latest["agent"], latest["role"], latest["op"]) == ("Wren", "scribe", "append")


def test_lease_holder_is_the_request_identity(vault):
    with Api(vault) as api:
        with acting_as({"agent": "Wren", "session": "s1"}):
            lease = api.lease("SQLite#Gotchas")
            assert api.leases()["leases"][0]["token"] == lease["token"]  # its holder sees the token
        with acting_as({"agent": "Finch", "session": "s2"}):
            listed = api.leases()["leases"][0]
            assert "token" not in listed and listed["agent"] == "Wren"
            read = api.read("SQLite#Gotchas")
            assert read["tier"] == "section" and read["lease"]["agent"] == "Wren"
        with acting_as({"agent": "Wren", "session": "s1"}):
            assert api.renew(lease["token"])["limit"] is False
            api.release(lease["token"])


def test_api_payloads_and_usage_errors(vault):
    with Api(vault) as api:
        assert api.read("SQLite")["tier"] == "summary"
        assert api.read("SQLite", tier="full")["text"].startswith("---")
        assert api.read("SQLite#^b-bm25")["tier"] == "block"
        with pytest.raises(UsageError, match="tier must be one of"):
            api.read("SQLite", tier="everything")
        with pytest.raises(UsageError, match="unit must be one of"):
            api.search("sqlite", unit="paragraph")
        with pytest.raises(UsageError, match="no words or filters"):
            api.search("   ")
        with pytest.raises(UsageError, match="needs a section"):
            api.write_section("SQLite", "body", if_match="x")
        with pytest.raises(LookupError, match="No stored version"):
            api.version_text("SQLite", "0" * 12)
        assert api.search("zzzz-no-such-word") == {"results": []}


def test_write_lock_holder_is_the_request_identity(vault):
    import json

    from praetorium.locks import vault_lock

    with acting_as({"agent": "Wren", "session": "s1"}), vault_lock(vault):
        holder = json.loads((vault / ".praetorium" / "write.holder").read_text(encoding="utf-8"))
    assert holder["agent"] == "Wren" and holder["session"] == "s1"


PRESENCE_CASES = json.loads(
    (Path(__file__).parent / "fixtures" / "presence" / "cases.json").read_text(encoding="utf-8")
)


@pytest.mark.parametrize("case", PRESENCE_CASES["cases"], ids=lambda c: f"{c['kind']}-{c['age']}")
def test_presence_rule(case):
    """The cases the UI's presence runs too (ui/src/presence.test.ts): one rule on both sides (Task 3a)."""
    from praetorium.api import presence

    assert presence(case["kind"], case["detail"], case["age"]) == case["state"]


def test_presence_cases_cover_the_rule():
    from praetorium.api import EDITING, PRESENCE_S

    assert PRESENCE_CASES["window_s"] == PRESENCE_S
    kinds = {c["kind"] for c in PRESENCE_CASES["cases"]}
    assert kinds >= EDITING  # every kind that means editing has a case
    assert {c["state"] for c in PRESENCE_CASES["cases"]} == {"reading", "editing", "waiting", "idle"}


def test_graph_nodes_carry_updated_and_tags(vault):
    """`/graph` gives each note its `updated` and tags, for the live graph's freshness tint and tag filter (Task 3c);
    a note without `updated` gets None, and unresolved targets stay bare."""
    (vault / "Loose.md").write_text("A note with no frontmatter, #inline-tag and [[Nowhere yet]].\n", encoding="utf-8")
    with Api(vault) as api:
        graph = api.graph()
    nodes = {n["path"] or n["target"]: n for n in graph["nodes"]}
    assert nodes["Knowledge/SQLite.md"]["updated"] == "2026-11-01"
    assert nodes["Knowledge/SQLite.md"]["tags"][:2] == ["knowledge", "database"]
    assert nodes["Loose.md"]["updated"] is None and nodes["Loose.md"]["tags"] == ["inline-tag"]
    assert nodes["Nowhere yet"] == {"path": None, "target": "Nowhere yet"}


def test_render_read_gives_properties_outline_and_resolved_links(vault):
    """The hub's reading view (Task 3e) reads a note with `render`: its frontmatter in file order, the summary
    tier's outline and every target written in it mapped to the path it resolves to, so the browser can draw the
    links as Obsidian does without a copy of the resolver."""
    (vault / "Attachments").mkdir()
    (vault / "Attachments" / "diagram.png").write_bytes(b"\x89PNG\r\n\x1a\n")
    note = vault / "Knowledge" / "Render.md"
    note.write_text(
        '---\ntags: [a, b]\nowner: "[[demo-app]]"\nzeta: last\n---\n# Render\n\n## Links\n'
        "See [[SQLite#Gotchas]], [[Home|the catalog]], [[Nowhere yet]], [[#Embeds]] and "
        "[demo](../Projects/demo-app.md).\n\n## Embeds\n![[diagram.png]]\n![[SQLite#^b-bm25]]\n",
        encoding="utf-8",
    )
    with Api(vault) as api:
        summary = api.read("Render", tier="summary")
        full = api.read("Render", tier="full")
        rendered = api.read("Render", tier="full", render=True)
        section = api.read("Render#Embeds", render=True)
    assert set(full) == {"note", "hash", "tokens", "text", "tier", "lease"}  # without render, unchanged
    assert rendered["text"] == full["text"] and rendered["tier"] == "full"
    assert list(rendered["properties"]) == ["tags", "owner", "zeta"]
    assert rendered["properties"]["tags"] == ["a", "b"] and rendered["properties"]["owner"] == "[[demo-app]]"
    assert rendered["outline"] == summary["outline"]  # the same token costs as `read --tier summary`
    assert rendered["resolved"] == {
        "demo-app": "Projects/demo-app.md",  # a wikilink in a property
        "SQLite": "Knowledge/SQLite.md",
        "Home": "Home.md",
        "Nowhere yet": None,
        "": "Knowledge/Render.md",  # [[#Embeds]]: the note itself
        "../Projects/demo-app.md": "Projects/demo-app.md",  # a markdown link, relative to the note's folder
        "diagram.png": "Attachments/diagram.png",  # an attachment
    }
    # a section read with render resolves the whole note's links, for a section embedded elsewhere
    assert section["tier"] == "section" and section["resolved"] == rendered["resolved"]


def test_graph_nodes_carry_aliases(vault):
    """The quick switcher (Task 3e) finds notes by alias from `/graph`; a note without aliases has an empty list."""
    with Api(vault) as api:
        nodes = {n["path"]: n for n in api.graph()["nodes"] if n["path"]}
    assert nodes["Knowledge/SQLite.md"]["aliases"] == ["sqlite3", "FTS5"]
    assert nodes["Projects/demo-app.md"]["aliases"] == ["demo"] and nodes["Home.md"]["aliases"] == []
