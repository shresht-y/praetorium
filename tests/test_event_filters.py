"""The event log's filters (history.py, api.py, server.py, stream.py), Task 3g increment 1: `until`, `before`, a
list of kinds, `kind` on the stream, ISO times in any offset, and agent names in any letter case."""

import json
from pathlib import Path

import pytest

from conftest import Client
from praetorium import mcp
from praetorium.api import Api
from praetorium.cli import build_parser, main
from praetorium.errors import UsageError
from praetorium.history import History, kinds_of, utc_time
from test_stream import Stream, append

# (ts, agent, kind, note): seeded straight into the log, so times are exact
SEED = [
    ("2026-11-24T09:00:00.000Z", "Finch", "read", "Knowledge/SQLite.md"),
    ("2026-11-24T10:00:00.000Z", "Łukasz", "append", "Knowledge/SQLite.md"),
    ("2026-11-24T11:00:00.000Z", "Finch", "supersede", "Home.md"),
    ("2026-11-24T12:00:00.000Z", "Iris", "lease", "Home.md"),
    ("2026-11-24T13:00:00.000Z", "Finch", "append", "Home.md"),
    ("2026-11-24T14:00:00.000Z", "Iris", "wait", "Knowledge/SQLite.md"),
]


def seed(vault) -> list[int]:
    """The seeded events' seqs, oldest first."""
    with History(vault) as history:
        for ts, agent, kind, note in SEED:
            history.db.execute(
                "INSERT INTO events(ts, agent, role, session, kind, note, section, detail) VALUES (?,?,?,?,?,?,?,?)",
                (ts, agent, "vault", f"{agent}-1", kind, note, None, "{}"),
            ).fetchall()
        rows = history.db.execute("SELECT seq FROM events ORDER BY seq DESC LIMIT ?", (len(SEED),)).fetchall()
    return sorted(seq for (seq,) in rows)


def listed(vault, **filters) -> list[tuple[str, str]]:
    """(agent, ts) of each event the listing returns, newest first."""
    with Api(vault) as api:
        return [(e["agent"], e["ts"][11:13]) for e in api.events(limit=100, **filters)["events"]]


# --- the listing -------------------------------------------------------------------------------------------------
def test_kind_takes_a_comma_separated_list(vault):
    seed(vault)
    assert listed(vault, kind="append, supersede") == [("Finch", "13"), ("Finch", "11"), ("Łukasz", "10")]
    assert listed(vault, kind="lease") == [("Iris", "12")]
    assert listed(vault, kind=" , ") == listed(vault)  # nothing named: every kind
    assert kinds_of("append,,set-props ") == ["append", "set-props"]


def test_since_is_included_and_until_is_not(vault):
    seed(vault)
    got = listed(vault, since="2026-11-24T10:00Z", until="2026-11-24T12:00:00.000Z")
    assert got == [("Finch", "11"), ("Łukasz", "10")]
    assert listed(vault, until="2026-11-24") == []  # a date alone is its midnight
    assert len(listed(vault, since="2026-11-24")) == len(SEED)


def test_times_with_an_offset_are_taken_in_utc(vault):
    seed(vault)
    assert listed(vault, since="2026-11-24T15:00+02:00", until="2026-11-24T14:00Z") == [("Finch", "13")]
    assert utc_time("2026-11-24T16:30:00+02:00", "since") == "2026-11-24T14:30:00.000Z"
    assert utc_time("2026-11-24T09:00", "since") == "2026-11-24T09:00:00.000Z"  # no offset: UTC, as before
    assert utc_time("2026-11-24T09:00:00.5Z", "since") == "2026-11-24T09:00:00.500Z"


def test_a_time_that_isnt_iso_is_a_usage_error(vault):
    seed(vault)
    with pytest.raises(UsageError, match="until must be an ISO time"):
        listed(vault, until="yesterday")
    with pytest.raises(UsageError, match="since must be an ISO time"):
        listed(vault, since="24/11/2026")


def test_before_pages_back_without_gaps_or_repeats(vault):
    seqs = seed(vault)
    pages: list[int] = []
    before = None
    with Api(vault) as api:
        while True:
            page = api.events(limit=2, before=before, since="2026-11-24")["events"]
            if not page:
                break
            pages.extend(e["seq"] for e in page)
            before = page[-1]["seq"]
    assert pages == sorted(seqs, reverse=True)
    assert listed(vault, before=seqs[2], kind="append,read") == [("Łukasz", "10"), ("Finch", "09")]


def test_agent_names_match_in_any_letter_case_beyond_ascii(vault):
    """SQLite's own lower() folds only ASCII, so `łukasz` didn't find `Łukasz` in the listing, while the stream
    (which folds in Python) did: the log's agent filter must give the listing's answer."""
    seed(vault)
    assert listed(vault, agent="łukasz") == [("Łukasz", "10")]
    assert listed(vault, agent="ŁUKASZ") == [("Łukasz", "10")]
    assert listed(vault, agent="FINCH", kind="append") == [("Finch", "13")]


# --- over HTTP, the CLI and MCP ------------------------------------------------------------------------------------
def test_http_listing_takes_the_same_filters(vault, daemon, token):
    seqs = seed(vault)
    client = Client(daemon.urls[0], token)
    status, body = client.get(f"/events?kind=append,supersede&until=2026-11-24T13:00Z&before={seqs[-1]}&limit=10")
    assert status == 200
    assert [(e["agent"], e["kind"]) for e in body["events"]] == [("Finch", "supersede"), ("Łukasz", "append")]
    status, body = client.get("/events?agent=%C5%82ukasz")
    assert status == 200 and [e["kind"] for e in body["events"]] == ["append"]
    for query, message in (("before=0", "before"), ("before=x", "before"), ("until=soon", "until")):
        status, body = client.get(f"/events?{query}")
        assert status == 400 and body["error"] == "usage" and message in body["message"], query


def test_cli_events_takes_the_new_filters(vault, capsys):
    seqs = seed(vault)
    filters = ["--kind", "append,lease", "--until", "2026-11-24T13:00Z", "--before", str(seqs[-1])]
    code = main(["events", "--vault", str(vault), "--json", *filters, "--since", "2026-11-24"])
    out = json.loads(capsys.readouterr().out)
    assert code == 0 and [(e["agent"], e["kind"]) for e in out["events"]] == [("Iris", "lease"), ("Łukasz", "append")]


def test_mcp_events_tool_has_until_and_before():
    tools = {t["name"]: t for t in mcp.tool_definitions(build_parser())}
    props = tools["events"]["inputSchema"]["properties"]
    assert props["until"]["type"] == "string"
    assert props["before"]["type"] == "integer" and props["before"]["minimum"] == 1


# --- the stream --------------------------------------------------------------------------------------------------
def test_stream_takes_kinds(daemon, token, client):
    stream = Stream(daemon.urls[0], token, "?kind=supersede,set-props")
    try:
        append(client, "2026-11-25: the WAL file grows until a checkpoint.")
        status, _ = client.post(
            "/ops/supersede",
            {"note": "SQLite", "match": "WAL file grows", "text": "2026-11-25: checkpoints keep it small."},
        )
        assert status == 200
        first = stream.next()
        assert first is not None and first["data"]["kind"] == "supersede"  # the append was filtered out
    finally:
        stream.close()


def test_stream_replays_only_its_kinds(daemon, token, client):
    for n in range(2):
        append(client, f"2026-11-25: bullet {n}.")
    stream = Stream(daemon.urls[0], token, "?since=2000-01-01&kind=append")
    try:
        kinds = [stream.next()["data"]["kind"] for _ in range(2)]  # type: ignore[index]
        assert kinds == ["append", "append"]
    finally:
        stream.close()


def test_stream_refuses_until_and_before(daemon, token):
    for query in ("?until=2026-11-25", "?before=10"):
        stream = Stream(daemon.urls[0], token, query)
        try:
            assert stream.status == 400
            body = json.loads(stream.resp.read())
            assert body["error"] == "usage" and "listing" in body["message"]
        finally:
            stream.close()


def test_m1_a_stream_with_a_since_that_isnt_iso_is_refused_before_it_starts(daemon, token):
    """`since` was checked only in the replay, after the 200 and `retry:` were sent: the 400 went out inside the
    stream's body, and an EventSource reconnected to it every 2 s (3g audit M1)."""
    for query in ("?since=yesterday", "?since=0001-01-01T00:00%2B01:00"):
        stream = Stream(daemon.urls[0], token, query)
        try:
            assert stream.status == 400, query
            assert stream.resp.getheader("Content-Type", "").startswith("application/json")
            body = json.loads(stream.resp.read())
            assert body["error"] == "usage" and "since must be an ISO time" in body["message"]
        finally:
            stream.close()


def test_l2_a_time_past_the_ends_of_the_calendar_is_a_usage_error(vault, daemon, token):
    """An offset that takes a time before year 1 or after 9999 raised OverflowError, a 500 (3g audit L2)."""
    for value in ("0001-01-01T00:00+01:00", "9999-12-31T23:59-01:00"):
        with pytest.raises(UsageError, match="since must be an ISO time"):
            utc_time(value, "since")
    status, body = Client(daemon.urls[0], token).get("/events?until=9999-12-31T23:59-01:00")
    assert status == 400 and body["error"] == "usage" and "until" in body["message"]


def test_l7_the_bounds_hold_without_an_engine_too(vault, capsys):
    """Direct mode took `--before 0` and `--limit 0`, which HTTP and MCP refuse (3g audit L7)."""
    for flags, name in ((["--before", "0"], "before"), (["--limit", "0"], "limit"), (["--limit", "5001"], "limit")):
        assert main(["events", "--vault", str(vault), "--json", *flags]) == 1, flags
        assert f"'{name}' must be" in capsys.readouterr().err
    with Api(vault) as api, pytest.raises(UsageError, match="'before' must be 1 to"):
        api.events(before=0)


def test_l8_the_stream_matches_an_agent_in_any_letter_case_beyond_ascii(vault, daemon, token):
    """The replay folds in SQL (`fold`) and the live side in Python (`Subscription.wants`): both find `Łukasz` for
    `ŁUKASZ` (3g audit L8)."""
    seed(vault)
    url = daemon.urls[0]
    stream = Stream(url, token, "?since=2026-11-24&agent=%C5%81UKASZ")
    try:
        replayed = stream.next()["data"]  # type: ignore[index]
        assert (replayed["agent"], replayed["kind"]) == ("Łukasz", "append")
        lukasz = Client(url, token, agent="Łukasz".encode(), session="s9")  # header bytes, as client.py sends them
        append(Client(url, token, agent="Finch", session="s1"), "2026-11-25: from Finch.")
        append(lukasz, "2026-11-25: from Łukasz.")
        live = stream.next_kind("append")["data"]
        assert (live["agent"], live["session"]) == ("Łukasz", "s9")
    finally:
        stream.close()


# --- the cases the UI's live tail runs too ------------------------------------------------------------------------
SHARED = json.loads((Path(__file__).parent / "fixtures" / "events" / "filters.json").read_text(encoding="utf-8"))


def seed_shared(vault) -> dict[int, int]:
    """The shared events, logged in order: each one's `n` -> its seq."""
    with History(vault) as history:
        seqs = {}
        for e in SHARED["events"]:
            history.db.execute(
                "INSERT INTO events(ts, agent, role, session, kind, note, section, detail) VALUES (?,?,?,?,?,?,?,?)",
                (e["ts"], e["agent"], "vault", "s1", e["kind"], e["note"], None, "{}"),
            ).fetchall()
            seqs[e["n"]] = history.db.execute("SELECT max(seq) FROM events").fetchall()[0][0]
    return seqs


@pytest.mark.parametrize("case", SHARED["cases"], ids=lambda c: json.dumps(c["query"], ensure_ascii=False))
def test_the_shared_filter_cases(vault, case):
    seqs = seed_shared(vault)
    n_of = {seq: n for n, seq in seqs.items()}
    query = dict(case["query"])
    if "before" in query:
        query["before"] = seqs[query["before"]]
    with Api(vault) as api:
        found = api.events(limit=100, **query)["events"]
    assert [n_of[e["seq"]] for e in found] == case["found"]
