# Praetorium

A knowledge hub for agent fleets. Praetorium sits on an Obsidian-compatible markdown vault and gives agents a cheap,
safe way to search and write it, and gives you one place to watch them do it.

- **For agents:** ranked search that returns the smallest useful piece (a bullet or a section) with its token cost,
  tiered reads, and writes that are checked against the vault's schema and never clobber each other.
- **For you (planned):** a live graph showing which agent is on which note, agent profiles, logs, a manager inbox,
  a review queue, and an editor.
- **For the vault:** plain markdown stays the source of truth. Obsidian keeps working on the same folder.

Status: early. Phase 1 ships the `praetorium` CLI (alias `prae`) in **direct mode**: it works on the vault files
directly, with a file lock around writes. The engine daemon, HTTP API and UI come next. See [PLAN.md](PLAN.md).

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

Interfaces: [CLI](docs/cli.md) · [events](docs/events.md) · [vault schema](docs/schema.md) · [HTTP API](docs/http-api.md).

## Develop

```
uv run --group dev pytest
```

MIT licensed.
