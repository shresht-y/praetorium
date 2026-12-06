# Praetorium

A knowledge hub for agent fleets. Praetorium sits on an Obsidian-compatible markdown vault and gives agents a cheap,
safe way to search and write it, and gives you one place to watch them do it.

- **For agents:** ranked search that returns the smallest useful piece (a bullet or a section) with its token cost,
  tiered reads, and writes that are checked against the vault's schema and never clobber each other.
- **For you (planned):** a live graph showing which agent is on which note, agent profiles, logs, a manager inbox,
  a review queue, and an editor.
- **For the vault:** plain markdown stays the source of truth. Obsidian keeps working on the same folder.

Status: early. The `praetorium` CLI (alias `prae`) works on the vault files directly (**direct mode**), or talks to
the engine `praetoriumd` over HTTP (**client mode**). `prae mcp` serves the same commands as MCP tools over stdio,
and the engine serves them at `/mcp`. With `--git-sync` the engine is the only thing that commits, pushes and pulls
the vault. The UI comes next. See
[PLAN.md](PLAN.md).

## Install

```
uv tool install git+<this repository's URL>
```

## Use

```
export PRAETORIUM_VAULT=/path/to/vault
prae search "lease timeout windows"            # best-matching bullets, with token costs
prae search "type:knowledge sqlite" --unit note
prae read "Vault recall"                      # summary + outline with token cost per section
prae read "Vault recall#Gotchas"              # one section
prae append "Vault recall" --section Gotchas "2026-11-24: <symptom> → <cause> → <fix>. Source: <where>"
prae supersede "Vault recall" --match "thresholds drift" "<what is true now>"
prae set-props "Vault recall" status=archived
prae create --type knowledge --title "Windows locks" --prop "summary=File locking on Windows."
prae rename "Windows locks" "Knowledge/Windows file locks"   # rewrites every link to it
prae versions "Vault recall"                  # who changed it, and how
prae lease "Vault recall#Gotchas"             # a write lease: others wait or are refused until you release
prae write "Vault recall#Gotchas" --if-match <hash> --lease <token> --stdin
prae append "Vault recall" --section Gotchas "…" --wait 30   # queue behind whoever is editing there
prae search "agent:Finch type:knowledge"      # notes an agent touched lately
```

Agents identify themselves with `PRAETORIUM_AGENT`, `PRAETORIUM_ROLE` and `PRAETORIUM_SESSION`.

### The engine
```
praetoriumd token new --label hub                     # prints a token once
praetoriumd serve --vault /path/to/vault --listen 127.0.0.1 --listen <tailscale ip> --git-sync
export PRAETORIUM_URL=http://127.0.0.1:7341 PRAETORIUM_TOKEN=<token>
prae search "lease timeout windows"                   # same commands, now through the engine
```
The engine serves the [HTTP API](docs/http-api.md), remote [MCP](docs/mcp.md) at `/mcp` and a live event stream,
picks up edits made in Obsidian, commits, pushes and pulls the vault with `--git-sync` ([git sync](docs/sync.md)),
and listens only on loopback and Tailscale addresses. With the engine down, reads fall back to the files and writes fail
rather than going around it. `praetoriumd stop` stops it cleanly. On Windows, `praetoriumd autostart install`
starts it at boot: see [the hub on Windows](docs/windows-hub.md).

Interfaces: [CLI](docs/cli.md) · [events](docs/events.md) · [vault schema](docs/schema.md) · [HTTP API](docs/http-api.md) ·
[MCP](docs/mcp.md) · [git sync](docs/sync.md) ·
[the hub on Windows](docs/windows-hub.md).

## Develop

```
uv run --group dev pytest
```

MIT licensed.
