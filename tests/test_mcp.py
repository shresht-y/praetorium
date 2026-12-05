"""MCP (Task 2e): the CLI's commands as tools, in both protocol eras, and the `praetorium mcp` stdio bridge.

Tool calls are held to the CLI's own output: a tool must print exactly what its command prints."""

import json
import os
import subprocess
import sys

import pytest

from conftest import events
from praetorium import mcp
from praetorium.api import Api
from praetorium.cli import build_parser, main
from praetorium.identity import acting_as

MODERN = {mcp.META_VERSION: mcp.LATEST, mcp.META_CAPABILITIES: {}}


@pytest.fixture
def api(vault):
    a = Api(vault)
    yield a
    a.close()


@pytest.fixture
def server(api):
    logged: list[str] = []
    s = mcp.Server(lambda: api, log=logged.append)
    s.logged = logged
    return s


def request(server, method, params=None, msg_id=1):
    message = {"jsonrpc": "2.0", "id": msg_id, "method": method}
    if params is not None:
        message["params"] = params
    return server.handle(message)


def call(server, name, modern=False, **arguments):
    params = {"name": name, "arguments": arguments}
    if modern:
        params["_meta"] = MODERN
    reply = request(server, "tools/call", params)
    assert "result" in reply, reply
    result = reply["result"]
    return result["content"][0]["text"], result["isError"]


def cli(capsys, vault, *argv):
    code = main([*argv, "--vault", str(vault)])
    out, err = capsys.readouterr()
    return code, out.rstrip(), err.strip()


# --- the tools mirror the CLI ----------------------------------------------------------------------------------
def test_every_cli_command_is_a_tool_with_the_same_arguments():
    parser = build_parser()
    sub = next(a for a in parser._actions if a.dest == "command")
    tools = {t["name"]: t for t in mcp.tool_definitions(parser)}
    assert set(tools) == set(sub.choices) - mcp.NOT_TOOLS  # mcp itself, and eval (it reads a local file)
    for name, tool in tools.items():
        dests = {a.dest for a in sub.choices[name]._actions} - {"help", "vault", "stdin", "file"}
        assert set(tool["inputSchema"]["properties"]) == dests, name
        assert list(tool["inputSchema"]["properties"])[-1] == "json"
        assert tool["inputSchema"]["additionalProperties"] is False
        assert tool["description"].endswith(f"`prae {name}`.")
    append = tools["append"]["inputSchema"]
    assert append["required"] == ["note", "section", "bullet"]
    assert append["properties"]["wait"]["type"] == "number"
    # --file names a file on the CLI's machine: never a tool argument, and the text stays required (Task 2f, G6)
    supersede = tools["supersede"]["inputSchema"]
    assert "file" not in append["properties"] and "file" not in supersede["properties"]
    assert supersede["required"] == ["note", "match", "now_true"]
    search = tools["search"]["inputSchema"]["properties"]
    assert search["unit"]["enum"] == ["bullet", "section", "note"] and search["limit"] == {
        "type": "integer",
        "description": "at most this many results (default 8; with --recall, the vault's)",
        "minimum": 1,
        "maximum": 200,
    }
    assert search["recall"]["type"] == "boolean"
    assert tools["set-props"]["inputSchema"]["properties"]["unset"]["type"] == "array"
    assert tools["search"]["annotations"] == {"readOnlyHint": True, "openWorldHint": False}
    assert tools["write"]["annotations"]["destructiveHint"] is True
    assert tools["append"]["annotations"]["destructiveHint"] is False


@pytest.mark.parametrize(
    "argv,arguments",
    [
        (["search", "database is locked", "--limit", "2"], {"query": "database is locked", "limit": 2}),
        (["search", "database is locked", "--json"], {"query": "database is locked", "json": True}),
        (["read", "SQLite"], {"note": "SQLite"}),
        (["read", "SQLite#Gotchas"], {"note": "SQLite#Gotchas"}),
        (["neighbors", "SQLite", "--hops", "2"], {"note": "SQLite", "hops": 2}),
        (["backlinks", "SQLite", "--unlinked"], {"note": "SQLite", "unlinked": True}),
        (["leases"], {}),
        (["versions", "SQLite"], {"note": "SQLite"}),
    ],
)
def test_a_tool_prints_what_its_command_prints(vault, server, capsys, argv, arguments):
    code, out, _ = cli(capsys, vault, *argv)
    text, failed = call(server, argv[0], **arguments)
    assert code == 0 and not failed and text == out


def test_writes_through_tools_match_the_cli(vault, server, capsys):
    text, failed = call(server, "append", note="SQLite", section="Gotchas", bullet="2026-12-01: through MCP.")
    assert not failed and text.startswith("Appended to Knowledge/SQLite.md › Gotchas (line ")
    # a value starting with '-' is a value, never an option
    text, failed = call(server, "supersede", note="SQLite", match="through MCP", now_true="-1 is not a flag.")
    assert not failed and text.startswith("Superseded a bullet in Knowledge/SQLite.md")
    text, failed = call(server, "set-props", note="SQLite", pairs=["tags=[a, b]"], unset=["aliases"], json=True)
    assert not failed and json.loads(text)["note"] == "Knowledge/SQLite.md"
    code, out, _ = cli(capsys, vault, "read", "SQLite", "--tier", "full")
    assert code == 0
    assert "through MCP. **Superseded" in out and "-1 is not a flag." in out and "tags: [a, b]" in out
    assert "aliases" not in out.split("---")[1]
    kinds = [e["kind"] for e in events(vault) if e["kind"] in ("append", "supersede", "set-props")]
    assert kinds == ["append", "supersede", "set-props"]


def test_l5_a_value_like_an_option_reaches_the_command_as_a_value(server):
    """`-x` (no space, so argparse would take it for an option) must still be a value: positionals go after `--`."""
    text, failed = call(server, "append", note="SQLite", section="Gotchas", bullet="2026-12-01: second through MCP.")
    assert not failed
    text, failed = call(server, "supersede", note="SQLite", match="second through MCP", now_true="-x")
    assert not failed and text.startswith("Superseded a bullet in Knowledge/SQLite.md"), text
    text, failed = call(server, "read", note="--tier=full")
    assert failed and "required" not in text and "--tier=full" in text  # looked up as a note's name


def test_a_failed_command_is_a_failed_tool_call_with_the_clis_message_and_exit_code(vault, server, capsys):
    code, _, err = cli(capsys, vault, "append", "SQLite", "--section", "Gotchas", "undated")
    text, failed = call(server, "append", note="SQLite", section="Gotchas", bullet="undated")
    assert code == 2 and failed and text == f"{err} (exit 2)"
    text, failed = call(server, "read", note="no such note")
    assert failed and "No note matches" in text and text.endswith("(exit 1)")


@pytest.mark.parametrize(
    "arguments,message",
    [
        ({"query": "x", "colour": "red"}, "search has no argument 'colour'. Its arguments: all, budget, json,"),
        ({}, "search needs 'query'."),
        ({"query": "x", "limit": "8"}, "'limit' must be an integer, not \"8\"."),
        ({"query": "x", "limit": True}, "'limit' must be an integer, not true."),
        ({"query": "x", "all": "yes"}, "'all' must be true or false."),
        ({"query": 5}, "'query' must be a string, not 5."),
        ({"query": "x", "unit": "page"}, "argument --unit: invalid choice: 'page'"),
    ],
)
def test_bad_arguments_are_failed_tool_calls_saying_what_is_wrong(server, arguments, message):
    text, failed = call(server, "search", **arguments)
    assert failed and message in text and text.endswith("(exit 1)")


def test_list_arguments_and_numbers(server):
    text, failed = call(server, "set-props", note="SQLite", pairs="tags=[a]")
    assert failed and "'pairs' must be a list." in text
    text, failed = call(server, "read", note="SQLite", wait=0.5)
    assert not failed and text.startswith("Knowledge/SQLite.md")
    text, failed = call(server, "set-props", note="SQLite", pairs=[3])
    assert failed and "'pairs' must be a string, not 3." in text


def test_a_read_during_an_edit_carries_the_notice_the_cli_prints(vault, server, api):
    with acting_as({"agent": "Rook", "session": "s1"}):
        api.lease("SQLite#Gotchas")
    text, failed = call(server, "read", note="SQLite#Gotchas")
    assert not failed and text.startswith("note: Knowledge/SQLite.md#Gotchas is being edited by Rook (s1)")
    assert "\n## Gotchas" in text


def test_an_unexpected_error_in_a_tool_is_logged_and_reported(vault):
    def broken():
        raise RuntimeError("boom")

    logged: list[str] = []
    s = mcp.Server(broken, log=logged.append)
    text, failed = call(s, "leases")
    assert failed and text == "error: Praetorium hit an unexpected error; its log has the details."
    assert "RuntimeError: boom" in logged[0]


# --- the protocol ----------------------------------------------------------------------------------------------
@pytest.mark.parametrize("version", mcp.HANDSHAKE_VERSIONS)
def test_the_handshake_era(server, version):
    reply = request(server, "initialize", {"protocolVersion": version, "capabilities": {}, "clientInfo": {}})
    result = reply["result"]
    assert result["protocolVersion"] == version and result["serverInfo"]["name"] == "praetorium"
    assert result["capabilities"] == {"tools": {"listChanged": False}} and "search" in result["instructions"]
    assert server.handle({"jsonrpc": "2.0", "method": "notifications/initialized"}) is None
    listed = request(server, "tools/list", msg_id="two")
    assert listed["id"] == "two" and "resultType" not in listed["result"] and len(listed["result"]["tools"]) == 17
    assert request(server, "ping")["result"] == {}


def test_an_unknown_handshake_version_is_answered_with_the_newest_handshake_one(server):
    reply = request(server, "initialize", {"protocolVersion": "2024-11-05", "capabilities": {}})
    assert reply["result"]["protocolVersion"] == "2025-11-25"


def test_the_stateless_era(server):
    discovered = request(server, "server/discover", {"_meta": MODERN})["result"]
    assert discovered["resultType"] == "complete" and discovered["supportedVersions"] == list(mcp.VERSIONS)
    assert discovered["_meta"][mcp.META_SERVER]["name"] == "praetorium"
    listed = request(server, "tools/list", {"_meta": MODERN})["result"]
    assert listed["resultType"] == "complete" and listed["ttlMs"] == mcp.TTL_MS and listed["cacheScope"] == "private"
    assert request(server, "ping", {"_meta": MODERN})["result"] == {"resultType": "complete"}
    reply = request(server, "tools/call", {"name": "leases", "arguments": {}, "_meta": MODERN})["result"]
    assert reply == {"resultType": "complete", "content": [{"type": "text", "text": "No leases."}], "isError": False}


@pytest.mark.parametrize(
    "meta,code,message",
    [
        ({mcp.META_VERSION: "2099-01-01", mcp.META_CAPABILITIES: {}}, -32022, "this server speaks 2026-07-28"),
        ({mcp.META_VERSION: "2025-11-25", mcp.META_CAPABILITIES: {}}, -32022, "2025-11-25 opens with initialize"),
        ({mcp.META_VERSION: mcp.LATEST}, -32602, "_meta needs 'io.modelcontextprotocol/clientCapabilities'"),
    ],
)
def test_stateless_requests_name_a_served_version_and_their_capabilities(server, meta, code, message):
    error = request(server, "tools/list", {"_meta": meta})["error"]
    assert error["code"] == code and message in error["message"]
    if code == -32022:
        assert error["data"] == {"supported": list(mcp.VERSIONS), "requested": meta[mcp.META_VERSION]}


@pytest.mark.parametrize(
    "message,code",
    [
        ([{"jsonrpc": "2.0", "id": 1, "method": "ping"}], -32600),
        ({"jsonrpc": "1.0", "id": 1, "method": "ping"}, -32600),
        ("ping", -32600),
        ({"jsonrpc": "2.0", "id": None, "method": "ping"}, -32600),
        ({"jsonrpc": "2.0", "id": True, "method": "ping"}, -32600),
        ({"jsonrpc": "2.0", "id": 1, "method": 7}, -32600),
        ({"jsonrpc": "2.0", "id": 1, "method": "ping", "params": [1]}, -32602),
        ({"jsonrpc": "2.0", "id": 1, "method": "resources/list"}, -32601),
        ({"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {"name": "rm"}}, -32602),
        ({"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {"name": "read", "arguments": [1]}}, -32602),
    ],
)
def test_malformed_requests_get_json_rpc_errors(server, message, code):
    assert server.handle(message)["error"]["code"] == code


def test_notifications_and_responses_get_no_answer(server):
    assert server.handle({"jsonrpc": "2.0", "method": "notifications/cancelled", "params": {"requestId": 1}}) is None
    assert server.handle({"jsonrpc": "2.0", "id": 9, "result": {}}) is None


def test_a_bug_in_dispatch_is_an_internal_error_and_the_server_goes_on(server, monkeypatch):
    monkeypatch.setattr(server, "call", lambda params: 1 / 0)
    reply = request(server, "tools/call", {"name": "leases"})
    assert reply["error"]["code"] == -32603 and "ZeroDivisionError" in server.logged[0]
    assert request(server, "ping")["result"] == {}


def test_parse_errors(server):
    assert mcp.answer(server, b"{nope")["error"]["code"] == -32700
    assert mcp.answer(server, b"[" * 100_000)["error"]["code"] == -32700
    assert mcp.answer(server, b'{"jsonrpc": "2.0", "id": 1, "method": "ping"}')["result"] == {}


# --- the stdio bridge ------------------------------------------------------------------------------------------
def bridge(lines, *argv, env=None):
    full_env = {k: v for k, v in os.environ.items() if not k.startswith("PRAETORIUM_")}
    full_env.update(env or {})
    data = "".join(json.dumps(m) + "\n" if not isinstance(m, str) else m for m in lines)
    r = subprocess.run(
        [sys.executable, "-m", "praetorium", "mcp", *argv],
        input=data.encode("utf-8"),
        env=full_env,
        capture_output=True,
        timeout=60,
        check=False,
    )
    replies = [json.loads(line) for line in r.stdout.decode("utf-8").splitlines()]
    return r.returncode, replies, r.stderr.decode("utf-8")


def test_the_stdio_bridge_serves_tools_as_the_environments_agent(vault):
    lines = [
        {"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {"protocolVersion": "2025-11-25"}},
        {"jsonrpc": "2.0", "method": "notifications/initialized"},
        "\n",
        {
            "jsonrpc": "2.0",
            "id": 2,
            "method": "tools/call",
            "params": {
                "name": "append",
                "arguments": {"note": "SQLite", "section": "Gotchas", "bullet": "2026-12-01: é."},
            },
        },
        "not json\n",
        {"jsonrpc": "2.0", "id": 3, "method": "tools/call", "params": {"name": "search", "arguments": {"query": "é"}}},
    ]
    env = {"PRAETORIUM_AGENT": "Finch", "PRAETORIUM_SESSION": "task-9/1"}
    code, replies, err = bridge(lines, "--vault", str(vault), env=env)
    assert code == 0, err
    assert [r.get("id") for r in replies] == [1, 2, None, 3]
    assert replies[1]["result"]["content"][0]["text"].startswith("Appended to Knowledge/SQLite.md › Gotchas")
    assert replies[2]["error"]["code"] == -32700
    assert "2026-12-01: é." in replies[3]["result"]["content"][0]["text"]
    append = next(e for e in events(vault) if e["kind"] == "append")
    assert (append["agent"], append["session"]) == ("Finch", "task-9/1")


def test_the_stdio_bridge_goes_through_the_engine_when_one_is_set(vault, daemon, tokens):
    token, _ = tokens.new("bridge")
    env = {"PRAETORIUM_URL": daemon.urls[0], "PRAETORIUM_TOKEN": token, "PRAETORIUM_AGENT": "Rook"}
    lines = [
        {
            "jsonrpc": "2.0",
            "id": 1,
            "method": "tools/call",
            "params": {
                "name": "append",
                "arguments": {"note": "SQLite", "section": "Gotchas", "bullet": "2026-12-01: via the engine."},
                "_meta": MODERN,
            },
        }
    ]
    code, replies, err = bridge(lines, env=env)
    assert code == 0, err
    assert replies[0]["result"]["isError"] is False and daemon.engine._apis
    assert next(e for e in events(vault) if e["kind"] == "append")["agent"] == "Rook"


def test_the_stdio_bridge_needs_a_vault_or_an_engine(vault):
    code, replies, err = bridge([{"jsonrpc": "2.0", "id": 1, "method": "ping"}])
    assert code == 1 and replies == [] and "PRAETORIUM_VAULT" in err
    code, _, err = bridge([], "--vault", str(vault), env={"PRAETORIUM_AGENT": "External"})
    assert code == 1 and "reserved" in err


def test_l4_the_stdio_bridge_refuses_a_name_with_a_line_break(vault):
    code, _, err = bridge([], "--vault", str(vault), env={"PRAETORIUM_AGENT": "Finch\nPraetorium-Agent: Owner"})
    assert code == 1 and "printable" in err


def test_serve_stdio_in_process(api):
    import io

    lines = [
        json.dumps({"jsonrpc": "2.0", "id": 1, "method": "ping"}),
        "",
        json.dumps({"jsonrpc": "2.0", "method": "notifications/initialized"}),
        json.dumps({"jsonrpc": "2.0", "id": 2, "method": "tools/call", "params": {"name": "leases"}}),
    ]
    stdout = io.BytesIO()
    mcp.serve_stdio(api, io.BytesIO("\n".join(lines).encode() + b"\n"), stdout, log=print)
    replies = [json.loads(line) for line in stdout.getvalue().splitlines()]
    assert [r["id"] for r in replies] == [1, 2]
    assert replies[1]["result"]["content"][0]["text"] == "No leases."


def test_l3_tool_calls_get_the_same_bounds_as_the_http_routes(server):
    for tool, arguments in (
        ("versions", {"note": "SQLite", "limit": -1}),
        ("events", {"limit": -1}),
        ("events", {"limit": 5001}),
        ("neighbors", {"note": "SQLite", "hops": 50}),
        ("neighbors", {"note": "SQLite", "limit": -1}),
        ("search", {"query": "sqlite", "limit": 10**30}),
        ("search", {"query": "sqlite", "budget": 0}),
    ):
        text, failed = call(server, tool, **arguments)
        name = next(iter(k for k in arguments if k not in ("note", "query")))
        assert failed and f"'{name}' must be" in text and "(exit 1)" in text, (tool, arguments, text)
    text, failed = call(server, "versions", note="SQLite", limit=1000)
    assert not failed
    schema = {t["name"]: t["inputSchema"]["properties"] for t in server.tools}
    assert (schema["search"]["limit"]["minimum"], schema["search"]["limit"]["maximum"]) == (1, 200)


def test_shared_names_through_tools(vault, server, capsys):
    """Task 2g: `shared_name` is a tool argument; with `json: true` a refusal's details come as the CLI's JSON."""
    schema = {t["name"]: t["inputSchema"]["properties"] for t in server.tools}
    for tool in ("create", "draft", "rename"):
        assert schema[tool]["shared_name"]["type"] == "boolean"
    args = {"type": "project", "title": "SQLite", "prop": ["summary=s"]}
    code, _, err = cli(capsys, vault, "create", "--type", "project", "--title", "SQLite", "--prop", "summary=s")
    text, failed = call(server, "create", **args)
    assert code == 2 and failed and text == f"{err} (exit 2)"
    text, failed = call(server, "create", **args, json=True)
    body, exit_line = text.rsplit("\n", 1)
    assert failed and exit_line == "(exit 2)" and json.loads(body)["shared_with"] == ["Knowledge/SQLite.md"]
    text, failed = call(server, "create", **args, shared_name=True)
    assert not failed and text.startswith("Created Projects/SQLite.md, sharing its name with Knowledge/SQLite.md")
