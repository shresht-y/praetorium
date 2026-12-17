# MCP

Praetorium serves the CLI's commands as [Model Context Protocol](https://modelcontextprotocol.io) tools, for agents
whose harness speaks MCP. Implemented in slice 2e (`src/praetorium/mcp.py`).

- **Local bridge** `praetorium mcp` (`prae mcp`): MCP over stdio. It runs the tools the way the CLI would: through
  the engine when `PRAETORIUM_URL` is set (client mode), else on the vault's files (direct mode). The identity
  variables (`PRAETORIUM_AGENT`, `PRAETORIUM_ROLE`, `PRAETORIUM_SESSION`) name the agent, as for the CLI.
- **Remote MCP** at the engine's `/mcp` (streamable HTTP): the default for agents on other machines, needing only
  the engine's URL and a token. See "Remote MCP" below.

## Tools
Every CLI command is a tool of the same name, so `prae <command> --help` documents its tool too
([CLI](cli.md)). The tools are `search`, `read`, `neighbors`, `backlinks`, `append`, `supersede`, `set-props`,
`create`, `draft`, `write`, `rename`, `lease`, `renew`, `release`, `leases`, `versions` and `events`.

- **Arguments** are the command's arguments, named as the CLI names them internally: `query`, `note`, `section`,
  `bullet`, `if_match`, `now_true` (supersede's what-is-true-now), `new_path`, `inbound` and `outbound`
  (neighbors' `--in` and `--out`), and so on. Flags are booleans, repeatable options and `set-props`' `key=value`
  pairs are lists of strings. `vault`, `stdin` and `file` aren't tool arguments: the server fixes the vault,
  `write` takes its text in `body`, and `append` and `supersede` always take theirs in `bullet` and `now_true` (a
  tool's text is never shell syntax, so it needs no file). Unknown arguments, missing required ones and values of the wrong type fail the call
  with a message saying which. Numbers have the HTTP API's bounds, given in the tool's schema as `minimum` and
  `maximum` (`search` `limit` 1–200, `neighbors` `hops` 1–5, `events` `limit` 1–5000 and `before` from 1, …); a value outside them
  fails the call (exit 1), as the route answers `400`.
- **Results** are the text the command prints, or its JSON payload with `json: true` (the CLI's `--json`). A
  notice the command prints on stderr, such as "being edited by Finch" on a read during an edit, comes first.
- **Failures** are tool results with `isError: true`. Their text is the line the CLI prints on stderr, then the
  command's exit code ([exit codes](cli.md#exit-codes)), for example
  `refused: A bullet must start with a date … (exit 2)`. An agent fixes the call and retries as it would with the
  CLI. Writes to a source's fixed body, and property values a schema rule refuses, fail this way too
  ([schema](schema.md#fixed-bodies)). With `json: true`, a refusal that carries details (a shared name on `create`, `draft` or `rename`,
  [CLI](cli.md#shared-names)) is its JSON line instead, then the exit code on a line of its own (`(exit 2)`). The
  `shared_name` argument (the CLI's `--shared-name`) goes ahead.
- **Annotations:** the reading tools (`search`, `read`, `neighbors`, `backlinks`, `leases`, `versions`, `events`)
  are marked `readOnlyHint`. `write` (it replaces a section's text) and `rename` (it moves a note and rewrites links
  to it) are marked `destructiveHint`; the other writes only add.
- The tool list changes only with an upgrade (`listChanged: false`).

## Protocol versions
Two eras are served, told apart per request:

| Version | How a client uses it |
|---|---|
| `2026-07-28` | Stateless: every request carries `_meta` with `io.modelcontextprotocol/protocolVersion` and `io.modelcontextprotocol/clientCapabilities`. `server/discover` describes the server (versions, capabilities, `io.modelcontextprotocol/serverInfo`, instructions). Results carry `resultType: "complete"`; `tools/list` also gives `ttlMs` (300000) and `cacheScope` (`private`) |
| `2025-11-25`, `2025-06-18` | The client opens with `initialize` and the server answers with the version asked for (`2025-11-25` for any version it doesn't serve). No session state is kept, so requests don't depend on the handshake having happened on this connection |

- A request whose `_meta` names another version is refused with error `-32022` and
  `data: {supported, requested}`; one without `clientCapabilities` with `-32602`.
- Methods: `initialize`, `server/discover`, `ping`, `tools/list`, `tools/call`. Any other method is `-32601`. An
  unknown tool, or `arguments` that isn't an object, is `-32602`.
- Notifications (`notifications/initialized`, `notifications/cancelled`, …) are accepted and not answered.
  JSON-RPC batches (arrays) are refused with `-32600`; invalid JSON is `-32700`.
- A bug answers `-32603` (or, inside a tool, a failed call) and is logged; the server keeps serving.

## Remote MCP
`POST /mcp` on `praetoriumd` ([HTTP API](http-api.md)) serves the same tools to MCP clients over streamable HTTP.

- **Access** is the API's: `Authorization: Bearer <token>` (else `401`, as a plain API error), the identity headers
  `X-Praetorium-Agent`, `X-Praetorium-Role` and `X-Praetorium-Session` (without them the caller is `guest`), the
  1 MB body limit and the request deadlines. Tool calls run as that identity, as the CLI's would.
- **Origin:** a request with an `Origin` header is refused with `403` unless the page is on this machine or the
  tailnet (`localhost`, a loopback address, or a Tailscale address). Host names are never trusted, so a page on
  another site can't reach the engine by pointing a name of its own at it (DNS rebinding). Clients that aren't
  browsers send no `Origin` and aren't affected.
- **Answers:** a request gets one `application/json` body; a notification or a response gets `202` with none.
  The engine never streams an answer, keeps no session and never sends `Mcp-Session-Id`; one a client sends is
  ignored. `GET` and `DELETE` on `/mcp` are `405`: there is no stream to open and no session to end.
- **Headers (2026-07-28):** a request carries `MCP-Protocol-Version` (equal to its `_meta` version), `Mcp-Method`
  (its method) and, for `tools/call`, `Mcp-Name` (the tool). A missing or different one is `400` with error
  `-32020`. An earlier client's `MCP-Protocol-Version`, if it sends one, must be a version served, else `400` with
  `-32022`.
- **HTTP status of an error answer:**

  | Error | 2026-07-28 | earlier versions |
  |---|---|---|
  | invalid JSON `-32700`, invalid request `-32600`, header mismatch `-32020`, unsupported version `-32022` | 400 | 400 |
  | unknown method `-32601` | 404 | 200 (their transport reads 404 as "session expired") |
  | internal error `-32603` | 500 | 200 |
  | any other (unknown tool, bad params) | 400 | 200 |

  A failed tool call is not an error answer: it is `200` with `isError: true`.
- **Waits:** a tool's `wait` holds its request as an API call's would. If the client disconnects, the wait stops
  within a poll and gives up its place in the queue. If the engine stops, the call fails with
  `busy: The wait was abandoned … (exit 3)`.
- **Log:** one line per request, with the JSON-RPC method and, for `tools/call`, the tool:
  `POST /mcp 200 Finch (tools/call append)`. Arguments and results are never logged (they may hold lease tokens).

A client configuration for Claude Code (`.mcp.json`; it expands `${VAR}` from the environment, and `${VAR:-}` to empty when unset):
```json
{
  "mcpServers": {
    "praetorium": {
      "type": "http",
      "url": "http://<engine address>:7341/mcp",
      "headers": {
        "Authorization": "Bearer ${PRAETORIUM_TOKEN}",
        "X-Praetorium-Agent": "${PRAETORIUM_AGENT}",
        "X-Praetorium-Role": "${PRAETORIUM_ROLE:-}",
        "X-Praetorium-Session": "${PRAETORIUM_SESSION:-}"
      }
    }
  }
}
```

## The stdio bridge
```
prae mcp [--vault PATH]
```
- One JSON-RPC message per line on stdin, one answer per line on stdout (UTF-8); it ends when stdin closes.
  stdout carries only the protocol; notices and errors go to stderr.
- Requests are answered one at a time, in order. A tool's `wait` holds the bridge for up to that long.
- It opens the vault (or checks the engine's settings) at start, so a missing `PRAETORIUM_VAULT`, a
  `PRAETORIUM_URL` without its token, a reserved agent (`external`, `praetorium`, `hub`), or an agent, role or session
  that isn't printable or is longer than 128 characters stops it at once with exit code 1.

A client configuration, here for Claude Code (`.mcp.json`):
```json
{
  "mcpServers": {
    "praetorium": {
      "command": "prae",
      "args": ["mcp"],
      "env": {
        "PRAETORIUM_URL": "http://127.0.0.1:7341",
        "PRAETORIUM_TOKEN": "<token>",
        "PRAETORIUM_AGENT": "Finch",
        "PRAETORIUM_ROLE": "vault"
      }
    }
  }
}
```
