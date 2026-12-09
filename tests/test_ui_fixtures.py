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
    assert len(recorded) == 12  # ui/e2e/smoke.spec.ts counts the feed's rows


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
