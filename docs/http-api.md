# HTTP API (Phase 2 contract)

The engine `praetoriumd` serves JSON over HTTP on localhost and the tailnet address. The CLI, the MCP server and
the UI all use this API. Nothing here is implemented yet. It is fixed now so the legion and the UI can be written
against it.

- **Auth:** `Authorization: Bearer <PRAETORIUM_TOKEN>` on every request. The UI exchanges the token for a cookie once.
- **Identity:**
  - `X-Praetorium-Agent`, `X-Praetorium-Role` and `X-Praetorium-Session` headers;
  - the CLI fills them from the environment;
  - requests without them are recorded as `guest`.
- **Errors:**
  - body `{"error": "<code>", "message": "<how to fix it>"}`;
  - status `400` for usage errors, `404` when not found, `409` when a write is refused or the hash doesn't match,
    `423` while a lease is held by someone else, and `504` when a wait times out.
- **Notes are addressed** by `id`, or by path with `path=`.
- **Remote MCP:** `/mcp` speaks MCP's streamable HTTP transport, with the same auth and identity headers. Its tools
  mirror the CLI (`search`, `read`, `neighbors`, `backlinks`, `append`, `supersede`, …) and call the operations
  below. Agents on other machines connect with just this URL and a token.

## Reading
| Method and path | Query or body | Returns |
|---|---|---|
| `GET /search` | `q`, `unit`, `limit`, `budget`, `all` | `{results: [{note, section, block, text, score, tokens}]}` |
| `GET /notes/{id}` | `tier` (`summary`, `section`, `full`), `section`, `block`, `wait` | the note slice plus `hash` (and `section_hash` for a section) and the current `lease`, if any |
| `GET /notes/{id}/neighbors` | `hops`, `in`, `out` | summaries of linked notes |
| `GET /notes/{id}/backlinks` | `unlinked` | `{linked: [...], unlinked: [...]}` |
| `GET /graph` | `local`, `hops` | nodes and edges for the UI |
| `GET /agents` | | profiles plus live state |
| `GET /versions/{id}` | `limit` | history entries with agent, op, hash, parent and review flag |
| `GET /versions/{id}/{hash}` | | the note's text at that version |
| `GET /events` | `agent`, `note`, `since` | a server-sent event stream; see [events](events.md) |

## Writing
Every write accepts `if_match` (a note hash) and returns the new `hash`.

| Method and path | Body | Notes |
|---|---|---|
| `POST /ops/append` | `note`, `section`, `text` | takes and drops its own lease |
| `POST /ops/supersede` | `note`, `match` or `block`, `text` | same |
| `POST /ops/set-props` | `note`, `props` | edits only the changed frontmatter lines |
| `POST /ops/replace-section` | `note`, `section`, `body`, `lease` | needs a lease covering the section and `if_match`: the `section_hash` (or the note's hash); flagged for review |
| `POST /ops/create` | `type`, `title`, `props`, `body` | schema-checked; adds an `id` |
| `POST /ops/rename` | `note`, `path` | rewrites every link; leases all affected notes |
| `POST /ops/draft` | `title`, `type`, `body` | written under `Inbox/drafts/` |
| `POST /leases` | `note`, `section` or `block`, `ttl`, `wait` (seconds) | `{token, lease, scope, expires, …}`; `423` if held (its body names the holders, never their tokens), `504` if `wait` ran out |
| `POST /leases/{token}/renew` | `ttl` | only the lease's holder (same agent and session); never past 30 minutes after the lease was taken |
| `DELETE /leases/{token}` | | only the lease's holder |
