"""The UI's browser tests replay a recording of the engine's event stream (ui/e2e/fixtures/events.json, made by
tools/record_events/record_events.py). These tests fail when the engine's events no longer look like the recording,
so it is made again rather than the browser tests passing against a shape the engine no longer sends (Task 3a)."""

import json
from pathlib import Path

from conftest import events

RECORDING = Path(__file__).parent.parent / "ui" / "e2e" / "fixtures" / "events.json"


def _recorded() -> list[dict]:
    return [item["event"] for item in json.loads(RECORDING.read_text(encoding="utf-8"))["events"]]


def test_the_recording_has_the_engines_event_shape(vault):
    from praetorium.api import Api
    from praetorium.identity import acting_as

    with acting_as({"agent": "scout", "role": "research", "session": "s"}), Api(vault) as api:
        api.search("sqlite")
    fresh = events(vault)[-1]
    for event in _recorded():
        assert event.keys() == fresh.keys(), "the event shape changed: run tools/record_events/record_events.py"
        assert event["v"] == fresh["v"]


def test_the_recording_shows_what_the_browser_tests_look_for():
    recorded = _recorded()
    assert [e["seq"] for e in recorded] == list(range(1, len(recorded) + 1))  # a fresh engine, nothing before
    kinds = [(e["agent"], e["kind"], "outcome" in e["detail"]) for e in recorded]
    assert ("keeper", "wait", False) in kinds  # waiting behind scribe's lease
    assert ("keeper", "append", False) in kinds  # then in, on the release
    assert sum(e["kind"] == "append" for e in recorded) == 2
    assert ("scout", "read", False) in kinds and [e["note"] for e in recorded if e["agent"] == "scout"][1:3] == [
        "Home.md",
        "Knowledge/SQLite.md",
    ]  # a walk along Home's link to SQLite (the live graph's pulse, Task 3c)
    notes = [(e["agent"], e["kind"], e["note"]) for e in recorded]
    lease = notes.index(("scribe", "lease", "Knowledge/Git.md"))
    elsewhere = notes.index(("scribe", "read", "Knowledge/Windows.md"))
    assert lease < notes.index(("keeper", "wait", "Knowledge/Git.md")) < elsewhere  # Git left to keeper: waiting
    assert len(recorded) == 14  # ui/e2e/smoke.spec.ts counts the feed's rows


def test_l4_the_fake_engine_sends_the_engines_csp():
    """Audit L4: the browser tests run the built UI under the engine's own Content-Security-Policy, so a bundle that
    needs an inline script, eval or an outside font fails in CI, not on an installed engine."""
    from praetorium.server import UI_CSP

    csp = Path(__file__).parent.parent / "ui" / "e2e" / "fixtures" / "csp.json"
    assert json.loads(csp.read_text(encoding="utf-8"))["content_security_policy"] == UI_CSP


def test_l6_the_fake_engine_sends_the_engines_file_headers():
    """Audit 3b L6: the browser tests' `/files` sends what the engine sends with a vault file."""
    from praetorium.server import FILE_HEADERS

    csp = Path(__file__).parent.parent / "ui" / "e2e" / "fixtures" / "csp.json"
    assert json.loads(csp.read_text(encoding="utf-8"))["file_headers"] == FILE_HEADERS


def test_the_graph_fixture_is_the_engines_graph_of_eval_vault():
    """The browser tests' `/graph` (ui/e2e/fixtures/graph.json) is what the engine answers for eval/vault, the vault
    the event recording plays out on (Task 3c). If this fails, run tools/record_events/record_graph.py."""
    import importlib.util

    tool = Path(__file__).parent.parent / "tools" / "record_events" / "record_graph.py"
    spec = importlib.util.spec_from_file_location("record_graph", tool)
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    fixtures = Path(__file__).parent.parent / "ui" / "e2e" / "fixtures"
    assert json.loads((fixtures / "graph.json").read_text(encoding="utf-8")) == module.graph_of_eval_vault()
    # and each note's summary tier, what the side panel shows
    summaries = json.loads((fixtures / "summaries.json").read_text(encoding="utf-8"))
    assert summaries == module.summaries_of_eval_vault()
    assert {"note", "hash", "tokens", "type", "status", "summary", "outline"} <= set(summaries["Knowledge/SQLite.md"])
    # and each note as the Notes screen reads it (Task 3e)
    notes = json.loads((fixtures / "notes.json").read_text(encoding="utf-8"))
    assert notes == module.notes_of_eval_vault()
    assert {"text", "properties", "outline", "resolved"} <= set(notes["Knowledge/SQLite.md"])
    # and each note's backlinks, linked and unlinked (the reading view's right column, Task 3e)
    backlinks = json.loads((fixtures / "backlinks.json").read_text(encoding="utf-8"))
    assert backlinks == module.backlinks_of_eval_vault()
    assert backlinks["Knowledge/SQLite.md"]["linked"]
    # and the search screen's searches, as the engine answers them (Task 3f)
    searches = json.loads((fixtures / "search.json").read_text(encoding="utf-8"))
    assert searches == module.searches_of_eval_vault()
    assert {answer["status"] for answer in searches.values()} == {200, 400}  # an error is recorded too


def test_the_render_fixtures_are_the_engines_reads_of_the_render_vault():
    """The reading view's rendering tests (ui/src/notes/markdown.test.ts) render tests/fixtures/render with the links
    the engine resolved there (Task 3e). If this fails, run tools/record_events/record_graph.py."""
    import importlib.util

    tool = Path(__file__).parent.parent / "tools" / "record_events" / "record_graph.py"
    spec = importlib.util.spec_from_file_location("record_graph", tool)
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    recorded = json.loads(module.RENDER_OUT.read_text(encoding="utf-8"))
    assert recorded == module.notes_of_render_vault()
    assert recorded["Links.md"]["resolved"]["Same name"] == "Same name.md"  # next to the note, first
    assert recorded["Links.md"]["resolved"]["Someday note"] is None
