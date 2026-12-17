"""Task 3i: sources. A `type: source` note is a summary of an outside source (or the fleet's own report) plus its link.
Its body is fixed once created, only `status` may change, and its properties are checked by the schema's property
rules, the general framework that Task 3k extends (owner, 2026-12-16)."""

import json
import time
from datetime import date

import pytest

from conftest import events, read
from praetorium import mcp
from praetorium.api import Api
from praetorium.checks import check_note
from praetorium.cli import main
from praetorium.errors import WriteRefused
from praetorium.index import open_index
from praetorium.parse import parse_note
from praetorium.schema import PropRule, Schema, load_schema
from praetorium.store import Store

TODAY = "2026-12-16"
TITLE = "2026-12-16 LLM Wiki"
PATH = f"Sources/{TITLE}.md"
PROPS = {
    "url": "https://example.com/llm-wiki",
    "kind": "gist",
    "retrieved": "2026-12-16",
    "summary": "An idea file for LLM-maintained wikis: sources, a wiki and a schema.",
}
BODY = f"# {TITLE}\n\nThree layers: raw sources, the wiki the model owns, and a schema file.\n\n- Lint finds orphans.\n"
FIXED = "its body is fixed once created"


@pytest.fixture
def store(vault, monkeypatch):
    monkeypatch.setenv("PRAETORIUM_AGENT", "Scout")
    index = open_index(vault, load_schema(vault))
    yield Store(vault, index.schema, index)
    index.close()


@pytest.fixture
def engine_env(daemon, tokens, monkeypatch):
    """Sets the environment for the CLI's client mode; the CLI reads it on each call."""

    def use() -> None:
        token, _ = tokens.new("cli")
        monkeypatch.setenv("PRAETORIUM_URL", daemon.urls[0])
        monkeypatch.setenv("PRAETORIUM_TOKEN", token)

    return use


@pytest.fixture
def source(store):
    return store.create("source", TITLE, props=dict(PROPS), body=BODY, today=TODAY)


# --- creating a source -----------------------------------------------------------------------------------------
def test_create_makes_a_checked_source_in_sources(vault, store, source):
    assert source.path == PATH
    note = store.index.note(PATH)
    assert (note.prop("type"), note.prop("status"), note.prop("kind")) == ("source", "active", "gist")
    assert note.prop("url") == PROPS["url"] and note.prop("retrieved") == "2026-12-16"
    assert "Three layers: raw sources" in read(vault / PATH)
    assert check_note(note, store.schema) == []
    assert events(vault)[-1]["kind"] == "create"


@pytest.mark.parametrize(
    "change, message",
    [
        ({"url": None}, "needs a 'url' property"),
        ({"kind": None}, "needs a 'kind' property"),
        ({"retrieved": None}, "needs a 'retrieved' property"),
        ({"url": "  "}, "needs a 'url' property"),
        ({"kind": "blog"}, "'kind' of a 'source' note must be one of article, paper, gist, report, conversation"),
        ({"kind": ["gist", "paper"]}, "'kind' of a 'source' note must be a single value, not a list"),
        ({"retrieved": "yesterday"}, "'retrieved' of a 'source' note must be a date, YYYY-MM-DD"),
        ({"retrieved": "2026-13-01"}, "must be a date, YYYY-MM-DD"),
        ({"url": ["a", "b"]}, "'url' of a 'source' note must be a single value"),
    ],
)
def test_create_refuses_missing_or_bad_properties(vault, store, change, message):
    props = {k: v for k, v in {**PROPS, **change}.items() if v is not None}
    with pytest.raises(WriteRefused, match=message):
        store.create("source", TITLE, props=props, body=BODY, today=TODAY)
    assert not (vault / PATH).exists() and events(vault)[-1]["kind"] == "refused"


@pytest.mark.parametrize("body", [None, "", "  \n"])
def test_create_needs_the_body_now(vault, store, body):
    with pytest.raises(WriteRefused, match="body is fixed once created, so give it now"):
        store.create("source", TITLE, props=dict(PROPS), body=body, today=TODAY)
    assert not (vault / PATH).exists()


def test_create_refuses_a_source_outside_sources(store):
    with pytest.raises(WriteRefused, match="belongs in Sources"):
        store.create("source", TITLE, props=dict(PROPS), body=BODY, folder="Knowledge", today=TODAY)


def test_m3_a_draft_source_needs_its_required_properties_and_its_body_is_fixed(vault, store):
    """A source's draft could never get a missing property later (only `status` may change), so it needs them all at
    once, like its body (owner, 2026-12-17)."""
    with pytest.raises(WriteRefused, match="needs a 'url' property"):
        store.create("source", "Half read", draft=True, body="# Half read\n\nNotes so far.\n", today=TODAY)
    with pytest.raises(WriteRefused, match="must be one of"):
        store.create("source", "Bad kind", draft=True, props={**PROPS, "kind": "blog"}, body="# Bad\n", today=TODAY)
    result = store.create("source", TITLE, draft=True, props=dict(PROPS), body=BODY, today=TODAY)
    assert result.path == f"Inbox/drafts/{TITLE}.md"
    with pytest.raises(WriteRefused, match=FIXED):  # a draft's body is fixed too
        store.append(TITLE, TITLE, "more")
    assert store.rename(TITLE, PATH).new == PATH  # promoted: a person's review


def _required_owner(vault, store):
    """A vault whose knowledge notes require an `owner`, a type whose body isn't fixed."""
    (vault / ".praetorium").mkdir(exist_ok=True)
    (vault / ".praetorium" / "schema.toml").write_text(
        '[types.knowledge]\nfolders = ["Knowledge"]\nheadings = ["Gotchas", "How-to", "Reference"]\n'
        'required = ["owner"]\n',
        encoding="utf-8",
    )
    store.schema = load_schema(vault)


def test_m3_a_draft_leaves_the_drafts_folder_only_with_its_required_properties(vault, store):
    _required_owner(vault, store)
    store.create("knowledge", "Idea", draft=True, body="# Idea\n", today=TODAY)  # a draft may leave owner out
    store.rename("Idea", "Inbox/drafts/Better idea.md")  # a move within the drafts folder stays a draft's
    with pytest.raises(WriteRefused, match="needs a 'owner' property"):
        store.rename("Better idea", "Knowledge/Better idea.md")
    assert (vault / "Inbox" / "drafts" / "Better idea.md").exists() and not (
        vault / "Knowledge" / "Better idea.md"
    ).exists()
    store.set_props("Better idea", {"owner": "Finch", "summary": "An idea."})
    assert store.rename("Better idea", "Knowledge/Better idea.md").new == "Knowledge/Better idea.md"


def test_m3_a_note_outside_the_drafts_folder_keeps_its_old_gaps(vault, store):
    """Only a note leaving the drafts folder is held to them: a note that already lacked one may still move."""
    _required_owner(vault, store)
    assert store.rename("SQLite", "Knowledge/SQLite notes.md").new == "Knowledge/SQLite notes.md"


# --- the body is fixed ---------------------------------------------------------------------------------------------
def test_writes_to_the_body_are_refused_with_a_fix_it_message(vault, store, source):
    before = read(vault / PATH)
    note = store.index.note(PATH)
    attempts = [
        lambda: store.append(TITLE, TITLE, "2026-12-16: one more line."),
        lambda: store.append(TITLE, "Notes", "2026-12-16: a new section."),
        lambda: store.supersede(TITLE, "Lint finds orphans", "lint finds more."),
        lambda: store.write_section(TITLE, TITLE, "Rewritten.", note.hash),
    ]
    for attempt in attempts:
        with pytest.raises(WriteRefused) as caught:
            attempt()
        message = str(caught.value)
        assert f"{PATH} is a 'source' note, and {FIXED}" in message
        assert f"Source: [[{TITLE}]]" in message and "set-props: status" in message
        assert read(vault / PATH) == before
    refused = [e for e in events(vault) if e["kind"] == "refused"]
    assert [e["detail"]["op"] for e in refused] == ["append", "append", "supersede", "write"]


def test_the_body_rule_is_checked_before_another_agents_lease(vault, store, source):
    """The agent is told the real reason, not to wait for a lease it could never use."""
    from praetorium.leases import scope_for

    store.leases.acquire(scope_for(store.index.note(PATH)), who={"agent": "Iris", "role": "vault", "session": "other"})
    with pytest.raises(WriteRefused, match=FIXED):
        store.append(TITLE, TITLE, "2026-12-16: one more line.")


def _lease_elsewhere(store):
    from praetorium.leases import scope_for

    store.leases.acquire(scope_for(store.index.note(PATH)), who={"agent": "Iris", "role": "vault", "session": "other"})


@pytest.mark.parametrize(
    "op, message",
    [
        (lambda s: s.append(TITLE, TITLE, "more", wait=2), FIXED),
        (lambda s: s.supersede(TITLE, "Lint finds orphans", "more", wait=2), FIXED),
        (lambda s: s.set_props(TITLE, {"url": "https://example.com/x"}, wait=2), "may change only its status"),
        (lambda s: s.set_props(TITLE, {"url": "https://example.com/x"}), "may change only its status"),
    ],
    ids=["append --wait", "supersede --wait", "set-props --wait", "set-props"],
)
def test_m2_a_write_a_sources_rules_refuse_never_waits_for_a_lease(vault, store, source, op, message):
    """Refused at once with the real reason, not after waiting out a lease it could never use (audit 3i M2)."""
    _lease_elsewhere(store)
    started = time.monotonic()
    with pytest.raises(WriteRefused, match=message):
        op(store)
    assert time.monotonic() - started < 1.0
    assert events(vault)[-1]["detail"]["cause"] == "check"  # a refusal, not a lease timeout


def test_m2_the_sources_rules_answer_before_the_writes_other_checks(vault, store, source):
    """Fixing the hash or the bullet first would only lead to the same refusal."""
    for attempt in (
        lambda: store.write_section(TITLE, TITLE, "Rewritten.", None),  # no --if-match
        lambda: store.write_section(TITLE, TITLE, "Rewritten.", "stale"),
        lambda: store.append(TITLE, TITLE, "2026-12-16: more.", if_match="stale"),
        lambda: store.append(TITLE, TITLE, "two\nlines"),
        lambda: store.supersede(TITLE, "Lint finds orphans", "two\nlines"),
    ):
        with pytest.raises(WriteRefused, match=FIXED):
            attempt()
    with pytest.raises(WriteRefused, match="may change only its status"):
        store.set_props(TITLE, {"url": "x"}, if_match="stale")


def test_m2_the_cli_says_exit_2_under_another_agents_lease(vault, store, source, capsys):
    _lease_elsewhere(store)
    code, _, err = run(capsys, vault, "append", TITLE, "--section", TITLE, "--wait", "2", "2026-12-16: more.")
    assert code == 2 and FIXED in err


def test_l1_a_type_given_as_a_property_is_refused(vault, store):
    props = {**PROPS, "type": "source"}
    with pytest.raises(WriteRefused, match="Give the note's type with --type"):
        store.create("knowledge", "Fake", props=props, folder="Sources", today=TODAY)
    with pytest.raises(WriteRefused, match="Give the note's type with --type"):
        store.create("knowledge", "Fake", props=props, draft=True, body="# Fake\n", today=TODAY)
    assert not (vault / "Sources" / "Fake.md").exists()


def test_l4_a_type_with_nothing_editable_says_so(vault, store):
    (vault / ".praetorium").mkdir(exist_ok=True)
    (vault / ".praetorium" / "schema.toml").write_text(
        '[types.knowledge]\nfolders = ["Knowledge"]\neditable_props = []\n', encoding="utf-8"
    )
    store.schema = load_schema(vault)
    with pytest.raises(WriteRefused, match="set-props can't change any of its properties, not status"):
        store.set_props("SQLite", {"status": "archived"})


def test_any_write_that_changes_the_body_is_refused_at_the_last_step(vault, store, source):
    """The backstop in `_finish`: whatever the operation, a changed body is refused."""
    note = parse_note(PATH, read(vault / PATH))
    with pytest.raises(WriteRefused, match=FIXED):
        store._finish(note, note.text + "- 2026-12-16: sneaked in.\n", "set-props", "", 1)
    assert read(vault / PATH) == note.text


def test_status_may_change_and_nothing_else(vault, store, source):
    result = store.set_props(TITLE, {"status": "archived"}, today="2026-12-17")
    text = read(vault / PATH)
    assert "status: archived" in text and "updated: 2026-12-17" in text and result.path == PATH
    for change in ({"url": "https://example.com/other"}, {"type": "knowledge"}, {"status": "active", "tags": "x"}):
        with pytest.raises(WriteRefused, match="set-props may change only its status, not"):
            store.set_props(TITLE, change)
    assert read(vault / PATH) == text


def test_a_source_can_be_renamed_and_links_follow(vault, store, source):
    store.append("SQLite", "Gotchas", f"2026-12-16: wikis die of upkeep. Source: [[{TITLE}]]", today=TODAY)
    result = store.rename(TITLE, "Sources/2026-12-16 The LLM Wiki.md")
    assert result.new == "Sources/2026-12-16 The LLM Wiki.md" and "Three layers" in read(vault / result.new)
    assert "Source: [[2026-12-16 The LLM Wiki]]" in read(vault / "Knowledge" / "SQLite.md")


def test_renaming_a_note_a_source_links_to_rewrites_the_link_in_its_body(vault, store):
    """The engine's own link rewrites keep the meaning, so they reach a fixed body (owner, 2026-12-16)."""
    body = f"# {TITLE}\n\nCompare [[SQLite]], which keeps the index.\n"
    store.create("source", TITLE, props=dict(PROPS), body=body, today=TODAY)
    store.rename("SQLite", "Knowledge/SQLite notes.md")
    assert "Compare [[SQLite notes]], which keeps the index." in read(vault / PATH)


def test_a_migration_adds_block_ids_to_a_hand_made_source(vault, store):
    from praetorium import migrate

    (vault / "Sources").mkdir()
    (vault / PATH).write_text(
        "---\ntype: source\nstatus: active\nurl: u\nkind: paper\nretrieved: 2026-12-01\nsummary: s\n---\n"
        "# By hand\n\n- a point from the paper\n",
        encoding="utf-8",
        newline="\n",
    )
    store.index.refresh()
    plan = migrate.plan("block-ids", vault, store.index.meta)
    assert PATH in [n.path for n in plan.notes]
    store.migrate("block-ids", plan.hash)
    assert "- a point from the paper ^" in read(vault / PATH)


# --- the property rules framework ----------------------------------------------------------------------------------
def test_only_new_property_breaks_refuse_a_write(vault, store):
    """A note that already breaks a rule can still be written; a write that adds a break, or swaps one bad value for
    another, is refused (the rule every check follows)."""
    (vault / ".praetorium").mkdir(exist_ok=True)
    (vault / ".praetorium" / "schema.toml").write_text(
        '[types.knowledge]\nfolders = ["Knowledge"]\nheadings = ["Gotchas", "How-to", "Reference"]\n'
        'required = ["owner"]\n[types.knowledge.props]\nlevel = { one_of = ["low", "high"] }\n',
        encoding="utf-8",
    )
    store.schema = load_schema(vault)
    path = vault / "Knowledge" / "SQLite.md"
    path.write_text(read(path).replace("status: active", "status: active\nlevel: medium"), encoding="utf-8")
    store.append("SQLite", "Gotchas", "2026-12-16: still writable.", today=TODAY)  # no owner, a bad level: kept
    with pytest.raises(WriteRefused, match="'level' of a 'knowledge' note must be one of low, high, not 'mid'"):
        store.set_props("SQLite", {"level": "mid"})
    store.set_props("SQLite", {"level": "high", "owner": "Finch"})
    with pytest.raises(WriteRefused, match="needs a 'owner' property"):
        store.set_props("SQLite", {"owner": None})


@pytest.mark.parametrize(
    "raw, message",
    [
        ({"props": "kind"}, r"\[types.t.props\] must be a table"),
        ({"props": {"kind": "gist"}}, r"\[types.t.props.kind\] must be a table"),
        ({"props": {"kind": {"pattern": "x"}}}, "unknown rule pattern; known: format, one_of"),
        ({"props": {"kind": {"format": "url"}}}, "format must be one of text, date, not 'url'"),
        ({"props": {"kind": {"one_of": []}}}, "one_of must be a non-empty list of text values"),
        ({"props": {"kind": {"one_of": [1, 2]}}}, "one_of must be a non-empty list of text values"),
        ({"props": {"kind": {}}}, "give a rule: format or one_of"),
    ],
)
def test_a_bad_rule_in_the_schema_says_what_is_wrong(raw, message):
    with pytest.raises(ValueError, match=message):
        Schema({"types": {"t": raw}}).prop_rules("t")


@pytest.mark.parametrize(
    "raw, ask, message",
    [
        ({"required": "url"}, "required_props", r"\[types.t\] required must be a list of property names, not 'url'"),
        ({"required": [1]}, "required_props", "required must be a list of property names"),
        ({"editable_props": "status"}, "editable_props", "editable_props must be a list of property names"),
        ({"fixed_body": "false"}, "fixed_body", r"\[types.t\] fixed_body must be true or false, not 'false'"),
        ({"dated_bullets": "no"}, "dated_bullets", "dated_bullets must be true or false"),
    ],
)
def test_l2_a_type_key_of_the_wrong_kind_is_a_schema_error(raw, ask, message):
    with pytest.raises(ValueError, match=message):
        getattr(Schema({"types": {"t": raw}}), ask)("t")


def test_l2_a_schema_error_in_a_type_is_a_usage_error_on_a_write(vault, capsys):
    (vault / ".praetorium").mkdir(exist_ok=True)
    (vault / ".praetorium" / "schema.toml").write_text(
        '[types.knowledge]\nfolders = ["Knowledge"]\nrequired = "owner"\n', encoding="utf-8"
    )
    code, _, err = run(capsys, vault, "append", "SQLite", "--section", "Gotchas", "2026-12-16: more.")
    assert code == 1 and "required must be a list of property names" in err


def test_rules_accept_what_they_say():
    rule = PropRule.of("x", {"format": "date"})
    assert rule.problem("2026-02-28") is None and rule.problem("2026-02-30") == "a date, YYYY-MM-DD"
    assert PropRule.of("x", {"format": "text"}).problem("anything") is None
    both = PropRule.of("x", {"one_of": ["a"], "format": "text"})
    assert both.problem("a") is None and both.problem("b") == "one of a"


def test_the_default_schema_has_the_source_type():
    schema = load_schema(__import__("pathlib").Path("no-such-vault"))
    assert schema.folders_for("source") == ["Sources"] and schema.fixed_body("source")
    assert schema.editable_props("source") == ["status"] and schema.editable_props("knowledge") is None
    assert schema.required_props("source") == ["url", "kind", "retrieved", "summary"]
    assert not schema.dated_bullets("source") and not schema.fixed_body("knowledge")


# --- every tier ----------------------------------------------------------------------------------------------------
CREATE = ["create", "--type", "source", "--title", TITLE, "--body", BODY]
CREATE += [arg for key, value in PROPS.items() for arg in ("--prop", f"{key}={value}")]


def run(capsys, vault, *argv):
    code = main([*argv, *(["--vault", str(vault)] if vault else [])])
    out, err = capsys.readouterr()
    return code, out, err


def _tier_story(capsys, vault):
    code, _, err = run(capsys, vault, *CREATE)
    assert code == 0, err
    code, _, err = run(capsys, vault, "append", TITLE, "--section", TITLE, "2026-12-16: more.")
    assert code == 2 and FIXED in err and f"Source: [[{TITLE}]]" in err
    code, _, err = run(capsys, vault, "set-props", TITLE, "url=https://example.com/x")
    assert code == 2 and "set-props may change only its status" in err
    code, _, err = run(capsys, vault, "set-props", TITLE, "status=archived")
    assert code == 0, err
    code, _, err = run(capsys, vault, "create", "--type", "source", "--title", "Bare", "--prop", "summary=s")
    assert code == 2 and "give it now" in err


def test_the_cli_in_direct_mode(vault, capsys):
    _tier_story(capsys, vault)
    assert "status: archived" in read(vault / PATH)


def test_the_cli_in_client_mode(vault, engine_env, capsys):
    engine_env()
    _tier_story(capsys, None)
    assert "status: archived" in read(vault / PATH)


def test_http(vault, client):
    status, body = client.post("/ops/create", {"type": "source", "title": TITLE, "props": PROPS, "body": BODY})
    assert status == 201, body
    status, body = client.post("/ops/append", {"note": TITLE, "section": TITLE, "text": "2026-12-16: more."})
    assert status == 409 and body["error"] == "refused" and FIXED in body["message"]
    status, body = client.post("/ops/set-props", {"note": TITLE, "props": {"kind": "paper"}})
    assert status == 409 and "set-props may change only its status" in body["message"]
    status, body = client.post("/ops/set-props", {"note": TITLE, "props": {"status": "archived"}})
    assert status == 200, body
    status, body = client.post("/ops/create", {"type": "source", "title": "Bad", "props": {**PROPS, "kind": "x"}})
    assert status == 409 and "give it now" in body["message"]


def test_mcp(vault):
    api = Api(vault)
    try:
        server = mcp.Server(lambda: api, log=lambda _: None)

        def call(name, **arguments):
            reply = server.handle(
                {"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {"name": name, "arguments": arguments}}
            )
            result = reply["result"]
            return result["content"][0]["text"], result["isError"]

        pairs = [f"{k}={v}" for k, v in PROPS.items()]
        text, failed = call("create", type="source", title=TITLE, prop=pairs, body=BODY, json=True)
        assert not failed and json.loads(text)["note"] == PATH
        text, failed = call("supersede", note=TITLE, match="Lint finds orphans", now_true="more.")
        assert failed and FIXED in text and text.endswith("(exit 2)")
        text, failed = call("set-props", note=TITLE, pairs=["status=archived"])
        assert not failed, text
    finally:
        api.close()


# --- citations show in backlinks (increment 2) ---------------------------------------------------------------------
CITE = f"2026-12-16: wikis die when upkeep outgrows their value. Source: [[{TITLE}]]"
CITE_BY_PATH = f"2026-12-16: an index works up to about 100 sources. Source: [[Sources/{TITLE}|LLM Wiki]]"


def _cite(store):
    """A source, then bullets citing it: two in one note (by name, by path with an alias), one added by supersede."""
    store.create("source", TITLE, props=dict(PROPS), body=BODY, today=TODAY)
    store.append("SQLite", "Gotchas", CITE, today=TODAY)
    store.append("SQLite", "Gotchas", CITE_BY_PATH, today=TODAY)
    store.supersede("Old trick", "trick", f"the wiki pattern replaces it. Source: [[{TITLE}]]", today=TODAY)


def _check_cited(linked, day=TODAY):
    """`day`: the date the supersede was written with (the engine stamps its own over HTTP and MCP: audit 3i M1)."""
    by_note = {}
    for item in linked:
        by_note.setdefault(item["note"], []).append(item["text"])
    assert sorted(by_note) == ["Knowledge/Old trick.md", "Knowledge/SQLite.md"]
    sqlite = by_note["Knowledge/SQLite.md"]
    assert len(sqlite) == 2 and sqlite[0].startswith(f"- {CITE} ^b-") and sqlite[1].startswith(f"- {CITE_BY_PATH} ^b-")
    (old,) = by_note["Knowledge/Old trick.md"]
    assert f"**Superseded {day}:** the wiki pattern replaces it. Source: [[{TITLE}]]" in old


def test_citations_show_in_the_sources_backlinks(vault, store):
    _cite(store)
    api = Api(vault)
    try:
        _check_cited(api.backlinks(TITLE)["linked"])
    finally:
        api.close()


def test_citations_in_the_cli_in_both_modes(vault, store, engine_env, capsys):
    _cite(store)
    code, out, _ = run(capsys, vault, "backlinks", TITLE)
    assert code == 0 and out.startswith(f"{PATH}: 3 backlinks\n")
    assert "  Knowledge/SQLite.md:" in out and "Source: [[Sources/2026-12-16 LLM Wiki|LLM Wiki]]" in out
    code, out, _ = run(capsys, vault, "backlinks", TITLE, "--json")
    _check_cited(json.loads(out)["linked"])
    engine_env()  # client mode from here on
    code, out, _ = run(capsys, None, "backlinks", TITLE, "--json")
    assert code == 0
    _check_cited(json.loads(out)["linked"])


def test_citations_over_http_and_mcp(vault, client):
    from urllib.parse import quote

    today = date.today().isoformat()  # the engine's own date: the supersede below takes no `today`
    status, _ = client.post("/ops/create", {"type": "source", "title": TITLE, "props": PROPS, "body": BODY})
    assert status == 201
    for note, text in (("SQLite", CITE), ("SQLite", CITE_BY_PATH)):
        status, body = client.post("/ops/append", {"note": note, "section": "Gotchas", "text": text})
        assert status == 200, body
    status, body = client.post(
        "/ops/supersede",
        {"note": "Old trick", "match": "trick", "text": f"the wiki pattern replaces it. Source: [[{TITLE}]]"},
    )
    assert status == 200, body
    status, body = client.get(f"/notes/{quote(TITLE)}/backlinks")
    assert status == 200 and body["note"] == PATH
    _check_cited(body["linked"], day=today)
    api = Api(vault)
    try:
        server = mcp.Server(lambda: api, log=lambda _: None)
        params = {"name": "backlinks", "arguments": {"note": TITLE, "json": True}}
        reply = server.handle({"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": params})
        assert not reply["result"]["isError"]
        _check_cited(json.loads(reply["result"]["content"][0]["text"])["linked"], day=today)
    finally:
        api.close()
