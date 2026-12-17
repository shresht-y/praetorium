"""MCP: the CLI's commands as Model Context Protocol tools (docs/mcp.md). Standard library only.

- **Tools mirror the CLI one to one.** Each command of `prae` (`cli.build_parser`) is a tool of the same name, its
  input schema made from the command's own arguments. A call is parsed by the same parser and runs the same
  `cmd_*` function, with its output captured: a tool returns exactly the text the command prints (or its JSON, with
  `json: true`), and fails with the message and exit code the command would. Nothing here can drift from the CLI.
- **Both protocol eras.** 2026-07-28 is stateless: every request names its version in `params._meta`, and there is
  no handshake (`server/discover` describes the server). Earlier clients open with `initialize`; 2025-11-25 and
  2025-06-18 are served that way, without sessions. `Server.handle` tells them apart per request.
- **Transports.** `serve_stdio` is the local bridge (`praetorium mcp`): one JSON-RPC message per line on stdin and
  stdout. The engine serves the same `Server` over streamable HTTP at `/mcp` (server.py).
"""

from __future__ import annotations

import argparse
import io
import json
import traceback
from collections.abc import Callable
from typing import IO, Any

from praetorium import __version__
from praetorium.errors import UsageError

LATEST = "2026-07-28"  # stateless: the version comes with every request
HANDSHAKE_VERSIONS = ("2025-11-25", "2025-06-18")  # opened with `initialize`; the first is offered by default
VERSIONS = (LATEST, *HANDSHAKE_VERSIONS)
META_VERSION = "io.modelcontextprotocol/protocolVersion"
META_CAPABILITIES = "io.modelcontextprotocol/clientCapabilities"
META_SERVER = "io.modelcontextprotocol/serverInfo"
TTL_MS = 300_000  # how long a 2026-07-28 client may cache the tool list (it changes only with an upgrade)
BOUNDS: dict[str, dict[str, tuple[int, int]]] = {  # the API's bounds, for its routes and its tools (audit 2e L3)
    "search": {"limit": (1, 200), "budget": (1, 1_000_000)},
    "neighbors": {"hops": (1, 5), "limit": (1, 5000)},
    "versions": {"limit": (1, 1000)},
    "events": {"limit": (1, 5000), "before": (1, 2**63 - 1)},
}

# JSON-RPC and MCP error codes
PARSE_ERROR, INVALID_REQUEST, METHOD_NOT_FOUND, INVALID_PARAMS, INTERNAL_ERROR = -32700, -32600, -32601, -32602, -32603
HEADER_MISMATCH, UNSUPPORTED_VERSION = -32020, -32022

SERVER_INFO = {"name": "praetorium", "title": "Praetorium", "version": __version__}
INSTRUCTIONS = (
    "Praetorium is the team's knowledge vault: markdown notes made of dated bullets. Start with `search`, which "
    "returns the matching bullets with their note and section; `read` a note's summary before reading all of it. "
    "Add knowledge with `append` (a bullet starting 'YYYY-MM-DD: ') and mark a bullet out of date with `supersede`; "
    "bullets are never rewritten or deleted. A refused write says how to fix it."
)
NOT_TOOLS = frozenset({"mcp", "eval", "migrate"})  # not tools: eval reads a local file; migrate is the owner's
# CLI arguments that aren't tool arguments: fixed by the server, or (`file`) naming a file on the CLI's machine
SKIPPED = frozenset({"help", "vault", "stdin", "file"})
# Optional on the CLI only because `--file` can give them instead; a tool call always gives them.
TEXT_ARGS = frozenset({"bullet", "now_true"})
READ_ONLY = frozenset({"search", "read", "neighbors", "backlinks", "leases", "versions", "events"})
DESTRUCTIVE = frozenset({"write", "rename"})  # replace a section's text; move a note and rewrite links to it
JSON_HELP = "return the result as JSON (the CLI's --json) instead of text"


class McpError(Exception):
    """A protocol error: answered as a JSON-RPC error, not as a failed tool call."""

    def __init__(self, code: int, message: str, data: Any = None):
        super().__init__(message)
        self.code, self.data = code, data


class _Parser(argparse.ArgumentParser):
    """The CLI's parser, raising where it would print usage and exit."""

    def error(self, message: str) -> Any:
        raise UsageError(f"{self.prog}: {message}")

    def exit(self, status: int = 0, message: str | None = None) -> Any:
        raise UsageError(message or f"{self.prog}: exited")


def _subcommands(parser: argparse.ArgumentParser) -> dict[str, tuple[str, argparse.ArgumentParser]]:
    """The CLI's commands that are tools: name -> (help, parser)."""
    for action in parser._actions:
        if isinstance(action, argparse._SubParsersAction):
            helps = {a.dest: a.help or "" for a in action._choices_actions}
            return {name: (helps.get(name, ""), sub) for name, sub in action.choices.items() if name not in NOT_TOOLS}
    raise AssertionError("the CLI has no subcommands")  # pragma: no cover


def _arguments(sub: argparse.ArgumentParser) -> list[argparse.Action]:
    """A command's arguments that are tool arguments, its own first and the shared `json` last."""
    actions = [a for a in sub._actions if a.dest not in SKIPPED]
    return sorted(actions, key=lambda a: a.dest == "json")


def _is_list(action: argparse.Action) -> bool:
    return action.nargs in ("*", "+") or isinstance(action, argparse._AppendAction)


def _is_flag(action: argparse.Action) -> bool:
    return isinstance(action, argparse._StoreTrueAction)


def _required(action: argparse.Action) -> bool:
    if action.dest in TEXT_ARGS:
        return True
    return bool(action.required) if action.option_strings else action.nargs in (None, "+")


def _property(action: argparse.Action, bounds: dict[str, tuple[int, int]]) -> dict[str, Any]:
    if _is_flag(action):
        schema: dict[str, Any] = {"type": "boolean"}
    else:
        item: dict[str, Any] = {"type": {int: "integer", float: "number"}.get(action.type, "string")}  # type: ignore[call-overload]
        if action.choices:
            item["enum"] = list(action.choices)
        if action.dest in bounds:
            item["minimum"], item["maximum"] = bounds[action.dest]
        schema = {"type": "array", "items": item} if _is_list(action) else item
    description = JSON_HELP if action.dest == "json" else action.help
    if description and description != argparse.SUPPRESS:
        schema["description"] = description
    if action.default not in (None, False, argparse.SUPPRESS) and not _is_list(action):
        schema["default"] = action.default
    return schema


def tool_definitions(parser: argparse.ArgumentParser) -> list[dict[str, Any]]:
    """Every tool, as `tools/list` gives it: one per CLI command, with the command's arguments as its input."""
    tools = []
    for name, (help_text, sub) in _subcommands(parser).items():
        actions = _arguments(sub)
        schema: dict[str, Any] = {
            "type": "object",
            "properties": {a.dest: _property(a, BOUNDS.get(name, {})) for a in actions},
            "additionalProperties": False,
        }
        if required := [a.dest for a in actions if _required(a)]:
            schema["required"] = required
        annotations: dict[str, Any] = {"readOnlyHint": name in READ_ONLY, "openWorldHint": False}
        if name not in READ_ONLY:
            annotations["destructiveHint"] = name in DESTRUCTIVE
        description = help_text[:1].upper() + help_text[1:] + f". The CLI's `prae {name}`."
        tools.append({"name": name, "description": description, "inputSchema": schema, "annotations": annotations})
    return tools


def _text(name: str, action: argparse.Action, value: Any) -> str:
    """One argument value as the command line would spell it, after checking its JSON type."""
    kind = {int: "integer", float: "number"}.get(action.type, "string")  # type: ignore[call-overload]
    ok = {
        "integer": isinstance(value, int) and not isinstance(value, bool),
        "number": isinstance(value, (int, float)) and not isinstance(value, bool),
        "string": isinstance(value, str),
    }[kind]
    if not ok:
        raise UsageError(f"'{name}' must be {'an' if kind == 'integer' else 'a'} {kind}, not {json.dumps(value)}.")
    return str(value)


def to_argv(tool: str, sub: argparse.ArgumentParser, arguments: dict[str, Any]) -> list[str]:
    """A tool call's arguments as the command's argv. Options are spelled `--opt=value` and positionals come after
    `--`, so a value starting with `-` (a bullet, say) is never read as an option."""
    actions = _arguments(sub)
    names = {a.dest for a in actions}
    if unknown := sorted(set(arguments) - names):
        listed = ", ".join(sorted(names))
        raise UsageError(f"{tool} has no argument {', '.join(map(repr, unknown))}. Its arguments: {listed}.")
    if missing := [a.dest for a in actions if _required(a) and arguments.get(a.dest) is None]:
        raise UsageError(f"{tool} needs {', '.join(map(repr, missing))}.")
    options: list[str] = []
    positionals: list[str] = []
    for action in actions:
        value = arguments.get(action.dest)
        if value is None:
            continue
        flag = max(action.option_strings, key=len) if action.option_strings else ""
        if _is_flag(action):
            if not isinstance(value, bool):
                raise UsageError(f"'{action.dest}' must be true or false.")
            if value:
                options.append(flag)
        elif _is_list(action):
            if not isinstance(value, list):
                raise UsageError(f"'{action.dest}' must be a list.")
            texts = [_text(action.dest, action, v) for v in value]
            if flag:
                options += [f"{flag}={t}" for t in texts]
            else:
                positionals += texts
        elif flag:
            options.append(f"{flag}={_text(action.dest, action, value)}")
            if (bound := BOUNDS.get(tool, {}).get(action.dest)) and not bound[0] <= value <= bound[1]:
                raise UsageError(f"'{action.dest}' must be {bound[0]} to {bound[1]}, not {value}.")
        else:
            positionals.append(_text(action.dest, action, value))
    return [tool, *options, "--", *positionals] if positionals else [tool, *options]


class Server:
    """One MCP server over the CLI's commands. `api()` gives the operations a tool call runs on (direct mode, client
    mode, or the engine's own); `log` takes a line about an unexpected error. `handle` is safe to call from many
    threads at once, given an `api()` that is."""

    def __init__(self, api: Callable[[], Any], *, log: Callable[[str], None] | None = None):
        from praetorium.cli import build_parser

        self.api = api
        self.log = log or (lambda line: None)
        self.parser = build_parser(_Parser)
        self.commands = _subcommands(self.parser)
        self.tools = tool_definitions(self.parser)

    # --- messages ------------------------------------------------------------------------------------------------
    def handle(self, message: Any) -> dict | None:
        """The answer to one JSON-RPC message, or None for a notification or a response (nothing to answer)."""
        if isinstance(message, list):
            return error(None, INVALID_REQUEST, "Batches aren't supported: send one JSON-RPC message at a time.")
        if not isinstance(message, dict) or message.get("jsonrpc") != "2.0":
            return error(None, INVALID_REQUEST, "Not a JSON-RPC 2.0 message.")
        method = message.get("method")
        if "id" not in message:
            return None  # a notification (initialized, cancelled, …): nothing to answer
        msg_id = message["id"]
        if method is None:
            return None  # a response to a request of ours: we send none
        if not isinstance(msg_id, (str, int)) or isinstance(msg_id, bool) or not isinstance(method, str):
            return error(None, INVALID_REQUEST, "A request needs a string or integer 'id' and a string 'method'.")
        params = message.get("params")
        try:
            if params is None:
                params = {}
            if not isinstance(params, dict):
                raise McpError(INVALID_PARAMS, "'params' must be an object.")
            result = self.dispatch(method, params)
        except McpError as exc:
            return error(msg_id, exc.code, str(exc), exc.data)
        except Exception:  # a bug: answered, logged, and the server goes on
            self.log(f"mcp: unexpected error in {method}: {traceback.format_exc()}")
            return error(msg_id, INTERNAL_ERROR, "Praetorium hit an unexpected error; its log has the details.")
        return {"jsonrpc": "2.0", "id": msg_id, "result": result}

    def dispatch(self, method: str, params: dict[str, Any]) -> dict[str, Any]:
        modern = self.era(params)
        if method == "initialize":
            return self.initialize(params)
        if method == "server/discover":
            return self.discover()
        if method == "ping":
            result: dict[str, Any] = {}
        elif method == "tools/list":
            result = {"tools": self.tools}
            if modern:
                result |= {"ttlMs": TTL_MS, "cacheScope": "private"}
        elif method == "tools/call":
            result = self.call(params)
        else:
            raise McpError(METHOD_NOT_FOUND, f"Unknown method '{method}'. This server has tools only.")
        return {"resultType": "complete", **result} if modern else result

    @staticmethod
    def era(params: dict[str, Any]) -> bool:
        """Whether the request is 2026-07-28 style (its version in `_meta`). Refuses a version not served."""
        meta = params.get("_meta")
        if not isinstance(meta, dict) or META_VERSION not in meta:
            return False
        version = meta[META_VERSION]
        if version != LATEST:
            if version in HANDSHAKE_VERSIONS:
                hint = f"{version} opens with initialize"
            else:
                hint = f"this server speaks {', '.join(VERSIONS)}"
            raise McpError(
                UNSUPPORTED_VERSION,
                f"Unsupported protocol version {version!r}: {hint}.",
                {"supported": list(VERSIONS), "requested": version},
            )
        if not isinstance(meta.get(META_CAPABILITIES), dict):
            raise McpError(INVALID_PARAMS, f"_meta needs '{META_CAPABILITIES}'.")
        return True

    @staticmethod
    def initialize(params: dict[str, Any]) -> dict[str, Any]:
        requested = params.get("protocolVersion")
        version = requested if requested in HANDSHAKE_VERSIONS else HANDSHAKE_VERSIONS[0]
        return {
            "protocolVersion": version,
            "capabilities": {"tools": {"listChanged": False}},
            "serverInfo": SERVER_INFO,
            "instructions": INSTRUCTIONS,
        }

    @staticmethod
    def discover() -> dict[str, Any]:
        return {
            "resultType": "complete",
            "supportedVersions": list(VERSIONS),
            "capabilities": {"tools": {"listChanged": False}},
            "instructions": INSTRUCTIONS,
            "ttlMs": TTL_MS,
            "cacheScope": "private",
            "_meta": {META_SERVER: SERVER_INFO},
        }

    # --- tools ---------------------------------------------------------------------------------------------------
    def call(self, params: dict[str, Any]) -> dict[str, Any]:
        name = params.get("name")
        if not isinstance(name, str) or name not in self.commands:
            raise McpError(INVALID_PARAMS, f"Unknown tool {name!r}. Tools: {', '.join(self.commands)}.")
        arguments = params.get("arguments")
        if arguments is None:
            arguments = {}
        if not isinstance(arguments, dict):
            raise McpError(INVALID_PARAMS, "'arguments' must be an object.")
        text, failed = self.run(name, arguments)
        return {"content": [{"type": "text", "text": text}], "isError": failed}

    def run(self, name: str, arguments: dict[str, Any]) -> tuple[str, bool]:
        """Run the command behind tool `name`: (what it printed, whether it failed). A failure's text is the line
        the CLI prints on standard error, and its exit code ends it: `(exit 2)`."""
        from praetorium.cli import failure

        out, err = io.StringIO(), io.StringIO()
        try:
            args = self.parser.parse_args(to_argv(name, self.commands[name][1], arguments))
            args.opened_api, args.out, args.err = self.api(), out, err
            args.func(args)
        except Exception as exc:
            as_json = arguments.get("json") is True
            known = failure(exc, as_json)
            if known is None:  # a bug: the CLI would crash with a traceback
                self.log(f"mcp: unexpected error in tool {name}: {traceback.format_exc()}")
                line = "error: Praetorium hit an unexpected error; its log has the details."
            elif as_json and known[1].startswith("{"):  # details as JSON (a shared name): the code on its own line
                line = f"{known[1]}\n(exit {known[0]})"
            else:
                line = f"{known[1]} (exit {known[0]})"
            return (err.getvalue() + line).strip(), True
        return (err.getvalue() + out.getvalue()).rstrip(), False


def error(msg_id: Any, code: int, message: str, data: Any = None) -> dict[str, Any]:
    body: dict[str, Any] = {"code": code, "message": message}
    if data is not None:
        body["data"] = data
    return {"jsonrpc": "2.0", "id": msg_id, "error": body}


def answer(server: Server, raw: bytes) -> dict | None:
    """The answer to one raw message (a line on stdio, a body over HTTP)."""
    try:
        message = json.loads(raw)
    except (ValueError, RecursionError):  # not UTF-8, not JSON, or nested too deep to parse
        return error(None, PARSE_ERROR, "Not valid JSON.")
    return server.handle(message)


# --- streamable HTTP (the engine's /mcp) ----------------------------------------------------------------------
def http_checks(message: Any, header: Callable[[str], str | None]) -> tuple[bool, dict | None]:
    """For a message POSTed to /mcp: (whether it is 2026-07-28 style, an error answer if its HTTP headers don't
    fit it). 2026-07-28 requests repeat their version, method and tool name in `MCP-Protocol-Version`,
    `Mcp-Method` and `Mcp-Name`, which must match the body. Earlier clients send `MCP-Protocol-Version` after
    `initialize`; it must be a version this server speaks."""
    if not isinstance(message, dict):
        return False, None  # `Server.handle` answers it
    params = _dict(message.get("params"))
    in_header, in_body = header("MCP-Protocol-Version"), _dict(params.get("_meta")).get(META_VERSION)
    msg_id = message.get("id") if isinstance(message.get("id"), (str, int)) else None
    if in_body is None and in_header != LATEST:
        if in_header is not None and in_header not in VERSIONS:
            return False, error(
                msg_id,
                UNSUPPORTED_VERSION,
                f"Unsupported MCP-Protocol-Version {in_header!r}: this server speaks {', '.join(VERSIONS)}.",
                {"supported": list(VERSIONS), "requested": in_header},
            )
        return False, None
    if in_header != in_body:
        return True, error(msg_id, HEADER_MISMATCH, f"MCP-Protocol-Version ({in_header}) must match _meta ({in_body}).")
    method = message.get("method")
    if "id" in message and isinstance(method, str):  # a request (the headers of notifications aren't specified)
        if header("Mcp-Method") != method:
            return True, error(msg_id, HEADER_MISMATCH, f"The Mcp-Method header must be the method, {method}.")
        if method == "tools/call" and header("Mcp-Name") != params.get("name"):
            return True, error(msg_id, HEADER_MISMATCH, "The Mcp-Name header must be the tool's name.")
    return True, None


def _dict(value: Any) -> dict[str, Any]:
    return value if isinstance(value, dict) else {}


def describe(message: Any) -> str:
    """A message's method, and the tool for a call, for a log line: never its arguments (they may hold lease tokens)."""
    if not isinstance(message, dict) or not isinstance(method := message.get("method"), str):
        return ""
    name = _dict(message.get("params")).get("name") if method == "tools/call" else None
    return f"{method} {name}" if isinstance(name, str) else method


def http_status(reply: dict, modern: bool) -> int:
    """The HTTP status for an answer. A malformed or mismatched message is 400 in both eras. Other errors are 200
    for earlier clients (their transport reads 404 as "session gone"), and 404, 500 or 400 for 2026-07-28 ones."""
    if "error" not in reply:
        return 200
    code = reply["error"]["code"]
    if code in (PARSE_ERROR, INVALID_REQUEST, UNSUPPORTED_VERSION, HEADER_MISMATCH):
        return 400
    if not modern:
        return 200
    return {METHOD_NOT_FOUND: 404, INTERNAL_ERROR: 500}.get(code, 400)


def serve_stdio(api: Any, stdin: IO[bytes], stdout: IO[bytes], *, log: Callable[[str], None]) -> None:
    """The stdio transport: one JSON-RPC message per line in, one answer per line out, until stdin closes. Requests
    are answered in order, one at a time."""
    server = Server(lambda: api, log=log)
    for raw in iter(stdin.readline, b""):
        if not raw.strip():
            continue
        reply = answer(server, raw)
        if reply is not None:
            stdout.write(json.dumps(reply, ensure_ascii=False).encode("utf-8") + b"\n")
            stdout.flush()
