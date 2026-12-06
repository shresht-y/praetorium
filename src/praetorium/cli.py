"""The `praetorium` / `prae` command line (docs/cli.md).

Each command calls one operation and prints its payload: as JSON with `--json`, else as compact text rendered from
the payload alone, so the output is the same in both modes:

- **Direct mode** (no `PRAETORIUM_URL`): `api.Api` runs in-process on the vault's files, with the index cached at
  `<vault>/.praetorium/index.db`.
- **Client mode** (`PRAETORIUM_URL` and `PRAETORIUM_TOKEN` set): `client.Client` sends each operation to the
  engine. If the engine doesn't answer, reads fall back to direct mode (they need `PRAETORIUM_VAULT` or `--vault`)
  and writes fail with exit code 4, rather than going around the engine.

`praetorium mcp` serves the same commands as MCP tools over stdio (`mcp.py`): each tool call runs the command's
`cmd_*` function with its output captured (`args.out`, `args.err`), so a tool prints exactly what the command does.
"""

from __future__ import annotations

import argparse
import json
import os
import sqlite3
import sys
from pathlib import Path
from typing import Any

from praetorium import __version__
from praetorium.api import TIERS, Api
from praetorium.client import Client, EngineDown, EngineError
from praetorium.errors import LockTimeout, SharedName, UsageError, WaitCancelled, WriteRefused
from praetorium.frontmatter import Value
from praetorium.identity import checked, identity
from praetorium.leases import DEFAULT_TTL_S, MAX_HOLD_S
from praetorium.migrate import KINDS
from praetorium.parse import BOM, parse_value
from praetorium.search import UNITS

__all__ = ["UsageError", "build_parser", "main"]

EXIT_OK, EXIT_USAGE, EXIT_REFUSED, EXIT_LOCK, EXIT_ENGINE, EXIT_EVAL = 0, 1, 2, 3, 4, 5
# Operations that only read: in client mode they fall back to the vault's files when the engine is down.
READS = frozenset({"search", "read", "neighbors", "backlinks", "leases", "versions", "version_text", "events"})


def _vault(args) -> Path:
    raw = args.vault or os.environ.get("PRAETORIUM_VAULT")
    if not raw:
        raise UsageError("No vault given. Set PRAETORIUM_VAULT or pass --vault PATH.")
    path = Path(raw).expanduser()
    if not path.is_dir():
        raise UsageError(f"Vault folder not found: {path}")
    return path


class Remote:
    """Client mode: every operation goes to the engine; a read falls back to the vault's files when it is down."""

    def __init__(self, client: Client, args: argparse.Namespace):
        self.client = client
        self.args = args
        self.direct: Api | None = None

    def __getattr__(self, name: str) -> Any:
        remote = getattr(self.client, name)
        if name not in READS:
            return remote

        def call(*a: Any, **kw: Any) -> Any:
            try:
                return remote(*a, **kw)
            except EngineDown as exc:
                return getattr(self._fallback(exc), name)(*a, **kw)

        return call

    def _fallback(self, exc: EngineDown) -> Api:
        if self.direct is None:
            try:
                vault = _vault(self.args)
            except UsageError:
                message = f"{exc}, and no PRAETORIUM_VAULT is set to read from directly"
                raise EngineDown(message, sent=False, unresolved=exc.unresolved, read=True) from None
            _note(self.args, f"{exc}; reading {vault} directly (read-only).")
            self.direct = Api(vault)
        return self.direct

    def close(self) -> None:
        if self.direct is not None:
            self.direct.close()


def _api(args) -> Api | Remote:
    """The operations, opened once per command (main() closes them): the engine's when `PRAETORIUM_URL` is set,
    else the vault's, in-process."""
    if getattr(args, "opened_api", None) is None:
        url = os.environ.get("PRAETORIUM_URL", "").strip()
        if url:
            token = os.environ.get("PRAETORIUM_TOKEN", "").strip()
            if not token:
                raise UsageError("PRAETORIUM_URL is set but PRAETORIUM_TOKEN isn't: the engine needs its token.")
            args.opened_api = Remote(Client(url, token), args)
        else:
            args.opened_api = Api(_vault(args))
    api: Api | Remote = args.opened_api
    return api


def _out(args, payload: dict, text: str) -> None:
    """Print a command's result: its payload as JSON with `--json`, else its text. To `args.out` when set (an MCP
    tool call captures it), else standard output."""
    out = getattr(args, "out", None) or sys.stdout
    print(json.dumps(payload, ensure_ascii=False, indent=1) if args.json else text, file=out)


def _note(args, message: str) -> None:
    """A notice beside the result (standard error, or `args.err` when set)."""
    print(f"note: {message}", file=getattr(args, "err", None) or sys.stderr)


def _indent(text: str) -> str:
    return "\n".join("   " + line for line in text.rstrip().split("\n"))


# --- reading ---------------------------------------------------------------------------------------------------
def render_search(payload: dict) -> str:
    hits = payload["results"]
    if not hits:
        return "No results."
    blocks = []
    for n, h in enumerate(hits, 1):
        where = h["note"].removesuffix(".md") + (f" › {h['section']}" if h["section"] else "")
        score = f"score {h['score']:.1f}, " if h["score"] else ""
        blocks.append(f"{n}. {where}  ({score}~{h['tokens']} tok, line {h['line']})\n" + _indent(h["text"]))
    return "\n".join(blocks) + f"\n-- {len(hits)} results, ~{payload['tokens']} tokens"


def cmd_search(args) -> int:
    payload = _api(args).search(
        args.query, unit=args.unit, limit=args.limit, budget=args.budget, include_all=args.all, recall=args.recall
    )
    _out(args, payload, render_search(payload))
    return EXIT_OK


def describe_lease(lease: dict) -> str:
    who = lease["agent"] + (f" ({lease['session']})" if lease["session"] else "")
    return f"{who} since {lease['since']}, until {lease['expires']}"


def render_summary(p: dict) -> str:
    head = " · ".join(
        x
        for x in (
            p["type"],
            p["status"],
            p["updated"] and f"updated {p['updated']}",
            f"~{p['tokens']} tok",
            f"hash {p['hash']}",
        )
        if x
    )
    lines = [f"{p['note']}  [{head}]"]
    if p["summary"]:
        lines.append(f"summary: {p['summary']}")
    if p["aliases"]:
        lines.append("aliases: " + ", ".join(p["aliases"]))
    if p["links"]:
        lines.append("links: " + ", ".join(f"[[{t}]]" for t in p["links"]))
    if p["outline"]:
        lines.append("outline:")
        lines += [f"  {'#' * s['level']} {s['heading']}  (~{s['tokens']} tok, line {s['line']})" for s in p["outline"]]
    return "\n".join(lines)


def cmd_read(args) -> int:
    payload = _api(args).read(args.note, tier=args.tier, wait=args.wait)
    lease = payload.get("lease")
    if lease and not args.json:  # reads during an edit return the last saved version (PLAN.md, "Leases")
        _note(
            args,
            f"{lease['scope']} is being edited by {describe_lease(lease)}; "
            "this is the last saved version. Add --wait SECONDS to wait for the edit.",
        )
    text = render_summary(payload) if payload["tier"] == "summary" else payload["text"].rstrip()
    _out(args, payload, text)
    return EXIT_OK


def _note_line(item: dict) -> str:
    if item["path"] is None:
        return f"  [[{item['target']}]]  (unresolved)"
    arrow = {"out": "→", "in": "←", "both": "↔"}[item["direction"]]
    extra = " · ".join(x for x in (item.get("type"), item.get("status"), f"~{item['tokens']} tok") if x)
    hops = f" {item['hops']} hops" if item["hops"] > 1 else ""
    line = f"  {arrow}{hops} {item['path']}  [{extra}]"
    return line + (f"\n      {item['summary']}" if item.get("summary") else "")


def cmd_neighbors(args) -> int:
    payload = _api(args).neighbors(
        args.note, hops=args.hops, inbound=args.inbound, outbound=args.outbound, limit=args.limit
    )
    items = payload["neighbors"]
    text = f"{payload['note']}: {len(items)} neighbors" + ("\n" + "\n".join(map(_note_line, items)) if items else "")
    _out(args, payload, text)
    return EXIT_OK


def cmd_backlinks(args) -> int:
    payload = _api(args).backlinks(args.note, unlinked=args.unlinked)
    linked, unlinked = payload["linked"], payload["unlinked"]
    lines = [f"{payload['note']}: {len(linked)} backlinks"]
    lines += [f"  {x['note']}:{x['line']}\n" + _indent(str(x["text"])) for x in linked]
    if args.unlinked:
        lines.append(f"unlinked mentions: {len(unlinked)}")
        lines += [f"  {x['note']}:{x['line']}\n" + _indent(str(x["text"])) for x in unlinked]
    _out(args, payload, "\n".join(lines))
    return EXIT_OK


# --- writing ---------------------------------------------------------------------------------------------------
def _write_result(args, payload: dict, verb: str) -> int:
    where = payload["note"] + (f" › {payload['section']}" if payload["section"] else "")
    block = f", ^{payload['block']}" if payload.get("block") else ""
    _out(args, payload, f"{verb} {where} (line {payload['line']}{block}); hash {payload['hash']}")
    return EXIT_OK


def _stdin_text() -> str:
    """Standard input as UTF-8 text. Read as bytes: on Windows Python decodes a pipe with the console's code page,
    which garbles anything but ASCII (audit 2f M2)."""
    stream = getattr(sys.stdin, "buffer", None)
    if stream is None:  # already text, with no bytes underneath
        return str(sys.stdin.read())
    try:
        return bytes(stream.read()).decode("utf-8-sig")
    except UnicodeDecodeError:
        raise UsageError("Standard input isn't UTF-8 text.") from None


def _given_text(args, name: str, what: str) -> str:
    """A write's text: its argument, or the file `--file` names (`-` for standard input). The file is read here, so
    in client mode its text goes to the engine, never its path. A file keeps the text off the command line, which
    is how an agent passes text holding backticks or other shell syntax (docs/cli.md)."""
    text, path = getattr(args, name), getattr(args, "file", None)
    if (text is None) == (path is None):
        raise UsageError(f"Give the {what} as an argument or with --file, not {'both' if path else 'neither'}.")
    if path is None:
        return str(text)
    try:
        raw = _stdin_text() if path == "-" else Path(path).expanduser().read_text(encoding="utf-8-sig")
    except OSError as exc:
        raise UsageError(f"Can't read {path}: {exc.strerror or exc}.") from None
    except UnicodeDecodeError:
        raise UsageError(f"{path} isn't UTF-8 text.") from None
    text = raw.removeprefix(BOM).rstrip("\r\n")
    if not text.strip():
        raise UsageError(f"{'Standard input' if path == '-' else path} holds no {what}.")
    return text


def cmd_append(args) -> int:
    bullet = _given_text(args, "bullet", "bullet")
    payload = _api(args).append(args.note, args.section, bullet, if_match=args.if_match, wait=args.wait)
    return _write_result(args, payload, "Appended to")


def cmd_supersede(args) -> int:
    now_true = _given_text(args, "now_true", "text of what is true now")
    payload = _api(args).supersede(args.note, args.match, now_true, if_match=args.if_match, wait=args.wait)
    return _write_result(args, payload, "Superseded a bullet in")


def _props(pairs: list[str] | None) -> dict[str, Value]:
    """`key=value` pairs; a value in brackets is a list: `tags=[a, b]`."""
    props: dict[str, Value] = {}
    for pair in pairs or []:
        key, sep, raw = pair.partition("=")
        if not sep or not key.strip():
            raise UsageError(f"'{pair}' isn't key=value.")
        props[key.strip()] = parse_value(raw)
    return props


def _body(args) -> str | None:
    if getattr(args, "body", None) is not None:
        return str(args.body)
    if getattr(args, "stdin", False):
        return _stdin_text()
    return None


def cmd_set_props(args) -> int:
    changes: dict[str, Value | None] = dict(_props(args.pairs))
    for key in args.unset or []:
        changes[key] = None
    payload = _api(args).set_props(args.note, changes, if_match=args.if_match, wait=args.wait)
    return _write_result(args, payload, "Set properties on")


def cmd_create(args) -> int:
    payload = _api(args).create(
        args.type,
        args.title,
        props=_props(args.prop),
        body=_body(args),
        folder=args.folder,
        draft=args.draft,
        shared_name=args.shared_name,
    )
    if not payload.get("shared_with"):
        return _write_result(args, payload, "Drafted" if args.draft else "Created")
    own = f" and {payload['own_links']} in its own text" if payload.get("own_links") else ""
    text = (
        f"{'Drafted' if args.draft else 'Created'} {payload['note']}, sharing its name with "
        f"{', '.join(payload['shared_with'])}; qualified {payload['links']} links in {len(payload['rewritten'])} "
        f"other notes{own}; hash {payload['hash']}"
    )
    _out(args, payload, text)
    return EXIT_OK


def cmd_write(args) -> int:
    body = _body(args)
    if body is None:
        raise UsageError("Give the new section text with --body TEXT or --stdin.")
    payload = _api(args).write_section(args.note, body, if_match=args.if_match, lease=args.lease)
    return _write_result(args, payload, "Rewrote")


def _shared_name_arg(parser: argparse.ArgumentParser) -> None:
    parser.add_argument(
        "--shared-name",
        action="store_true",
        help="go ahead when another note already has this name, and qualify every link that would name both with "
        "its note's full path, as Obsidian does (refused without it)",
    )


def cmd_rename(args) -> int:
    r = _api(args).rename(args.note, args.new_path, wait=args.wait, shared_name=args.shared_name)
    shared = f", sharing its name with {', '.join(r['shared_with'])}" if r.get("shared_with") else ""
    text = (
        f"Renamed {r['old']} → {r['new']}{shared}; rewrote {r['links']} links in {len(r['rewritten'])} other notes; "
        f"hash {r['hash']}"
    )
    _out(args, r, text)
    return EXIT_OK


# --- leases ----------------------------------------------------------------------------------------------------
def cmd_lease(args) -> int:
    lease = _api(args).lease(args.note, ttl=args.ttl, wait=args.wait)
    _out(args, lease, f"Leased {lease['scope']} until {lease['expires']}; token {lease['token']}")
    return EXIT_OK


def cmd_renew(args) -> int:
    lease = _api(args).renew(args.token, ttl=args.ttl)
    limit = f" (its {MAX_HOLD_S / 60:g}-minute limit)" if lease["limit"] else ""
    _out(args, lease, f"Renewed {lease['scope']} until {lease['expires']}{limit}")
    return EXIT_OK


def cmd_release(args) -> int:
    lease = _api(args).release(args.token)
    _out(args, lease, f"Released {lease['scope']}")
    return EXIT_OK


def cmd_leases(args) -> int:
    payload = _api(args).leases(args.note)
    lines = [
        f"{x['scope']}  {describe_lease(x)}" + (f"  token {x['token']}" if "token" in x else "")
        for x in payload["leases"]
    ]
    lines += [
        f"{w['scope']}  waiting: {w['agent']}" + (f" ({w['session']})" if w["session"] else "")
        for w in payload["waiting"]
    ]
    _out(args, payload, "\n".join(lines) if lines else "No leases.")
    return EXIT_OK


# --- history ---------------------------------------------------------------------------------------------------
def cmd_versions(args) -> int:
    api = _api(args)
    if args.show:
        try:
            payload = api.version_text(args.note, args.show)
        except LookupError as exc:
            raise UsageError(str(exc)) from None
        _out(args, payload, payload["text"].rstrip())
        return EXIT_OK
    payload = api.versions(args.note, limit=args.limit)
    items = payload["versions"]
    lines = [f"{payload['note']}: {len(items)} versions, newest first"]
    lines += [
        f"  {v['ts']}  {v['op']:<10} {v['hash']}  {v['agent'] or '-'}"
        + (f" ({v['session']})" if v["session"] else "")
        + ("  [review]" if v["review"] else "")
        for v in items
    ]
    _out(args, payload, "\n".join(lines))
    return EXIT_OK


def cmd_events(args) -> int:
    payload = _api(args).events(agent=args.agent, note=args.note, kind=args.kind, since=args.since, limit=args.limit)
    lines = [
        f"{e['ts']}  {e['agent']:<10} {e['kind']:<10} {e['note'] or '-'}"
        + (f" › {e['section']}" if e["section"] else "")
        for e in payload["events"]
    ]
    _out(args, payload, "\n".join(lines) if lines else "No events.")
    return EXIT_OK


def _lease_args(parser: argparse.ArgumentParser) -> None:
    parser.add_argument(
        "--wait", type=float, default=0.0, metavar="SECONDS", help="queue this long if someone else is editing there"
    )


def cmd_eval(args) -> int:
    from praetorium import evaluation

    cases = evaluation.load(Path(args.cases))
    outcomes = evaluation.run(_api(args), cases)
    summary = evaluation.summarize(outcomes)
    failed = evaluation.gate_failures(summary, cases.gate)
    payload = {
        "summary": summary,
        "gate": {"checked": cases.gate, "failed": failed},
        "cases": [evaluation.to_json(o) for o in outcomes],
    }
    _out(args, payload, evaluation.render(cases, outcomes, summary, failed))
    return EXIT_EVAL if failed else EXIT_OK


def render_migration(p: dict) -> str:
    c = p["counts"]
    total = f"{c['changes']} changes in {c['notes']} notes; {c['done']} need nothing; {c['skipped']} skipped."
    if p["applied"]:
        return f"Migrated {p['kind']}: {total} Plan {p['plan']}. History and events record each note as a migration."
    out = [f"migrate {p['kind']}: dry run, nothing written.", ""]
    for n in p["notes"]:
        out.append(f"{n['note']} ({len(n['changes'])})")
        for ch in n["changes"]:
            before = "(new line)" if ch["before"] is None else ch["before"]
            after = ch["after"].replace("\n", "\n            ")
            out += [f"  line {ch['line']}", f"    before: {before}", f"    after:  {after}"]
    out += [f"Skipped {s['note']}: {s['why']}." for s in p["skipped"]]
    out += [f"Id {i} is on {len(ps)} notes ({', '.join(ps)}); left as it is." for i, ps in p["duplicates"].items()]
    out.append(total)
    if c["changes"]:
        out.append(f"Plan {p['plan']}. To apply it: prae migrate {p['kind']} --apply --plan {p['plan']}")
    else:
        out.append(f"Nothing to change. Plan {p['plan']}.")
    return "\n".join(out)


def cmd_migrate(args) -> int:
    if args.apply != bool(args.plan):
        raise UsageError("--apply needs --plan HASH from the dry run, and --plan goes with --apply.")
    if os.environ.get("PRAETORIUM_URL", "").strip():
        _note(args, "migrate works on the vault's files, under the vault lock the engine's writes take too.")
    args.opened_api = Api(_vault(args))  # never through the engine: a migration is the owner's, on the hub
    payload = args.opened_api.migrate(args.kind, plan=args.plan)
    _out(args, payload, render_migration(payload))
    return EXIT_OK


def cmd_mcp(args) -> int:
    from praetorium.mcp import serve_stdio

    api = _api(args)  # opened now, so a missing vault or token stops the bridge at once with its message
    serve_stdio(api, sys.stdin.buffer, sys.stdout.buffer, log=lambda line: print(line, file=sys.stderr, flush=True))
    return EXIT_OK


def build_parser(parser_class: type[argparse.ArgumentParser] = argparse.ArgumentParser) -> argparse.ArgumentParser:
    """The command line. `parser_class` is what MCP tool calls parse with: one that raises instead of exiting."""
    common = parser_class(add_help=False)
    common.add_argument("--vault", help="vault folder (default: $PRAETORIUM_VAULT)")
    common.add_argument("--json", action="store_true", help="print JSON")

    p = parser_class(prog="prae", description="Praetorium: search and write an agent knowledge vault.")
    p.add_argument("--version", action="version", version=f"praetorium {__version__}")
    sub = p.add_subparsers(dest="command", required=True)

    s = sub.add_parser("search", parents=[common], help="ranked search; returns bullets by default")
    s.add_argument("query", help="words to find; see docs/cli.md for the query grammar")
    s.add_argument("--unit", choices=UNITS, default="bullet", help="what each result is (default bullet)")
    s.add_argument("--limit", type=int, help="at most this many results (default 8; with --recall, the vault's)")
    s.add_argument("--budget", type=int, help="stop adding results past this many tokens")
    s.add_argument("--all", action="store_true", help="include non-active notes and superseded bullets")
    s.add_argument(
        "--recall",
        action="store_true",
        help="the query is a message: return the bullets worth attaching to it, or none (the vault's [recall] rule)",
    )
    s.set_defaults(func=cmd_search)

    r = sub.add_parser("read", parents=[common], help="read a note's summary, one section, or all of it")
    r.add_argument("note", help="id, path, title or alias; add #Heading for a section or #^id for a block")
    r.add_argument("--tier", choices=TIERS, help="summary (the default for a whole note), section or full")
    r.add_argument("--wait", type=float, default=0.0, metavar="SECONDS", help="wait for an edit to finish first")
    r.set_defaults(func=cmd_read)

    nb = sub.add_parser("neighbors", parents=[common], help="notes linked to or from a note")
    nb.add_argument("note", help="the note: id, path, title or alias")
    nb.add_argument("--hops", type=int, default=1, help="how many links away (default 1)")
    nb.add_argument("--in", dest="inbound", action="store_true", help="only notes linking here")
    nb.add_argument("--out", dest="outbound", action="store_true", help="only notes this one links to")
    nb.add_argument("--limit", type=int, default=50, help="at most this many notes (default 50)")
    nb.set_defaults(func=cmd_neighbors)

    bl = sub.add_parser("backlinks", parents=[common], help="links to a note, with their context")
    bl.add_argument("note", help="the note: id, path, title or alias")
    bl.add_argument("--unlinked", action="store_true", help="also list mentions of its title or aliases")
    bl.set_defaults(func=cmd_backlinks)

    a = sub.add_parser("append", parents=[common], help="add a dated bullet to a section")
    a.add_argument("note", help="the note: id, path, title or alias")
    a.add_argument("--section", required=True, help="the heading to add it under")
    a.add_argument("bullet", nargs="?", help="the bullet's text, starting with its date: 'YYYY-MM-DD: ...'")
    a.add_argument("--file", metavar="PATH", help="read the bullet from this file instead ('-': standard input)")
    a.add_argument("--if-match", help="refuse if the note's hash differs")
    _lease_args(a)
    a.set_defaults(func=cmd_append)

    x = sub.add_parser("supersede", parents=[common], help="mark one bullet superseded, saying what is true now")
    x.add_argument("note", help="the note: id, path, title or alias")
    x.add_argument("--match", required=True, help="text that appears in exactly one bullet")
    x.add_argument(
        "now_true", nargs="?", metavar="what-is-true-now", help="what is true now, added after **Superseded <date>:**"
    )
    x.add_argument("--file", metavar="PATH", help="read what is true now from this file instead ('-': standard input)")
    x.add_argument("--if-match", help="refuse if the note's hash differs")
    _lease_args(x)
    x.set_defaults(func=cmd_supersede)

    sp = sub.add_parser("set-props", parents=[common], help="change frontmatter keys, editing only their lines")
    sp.add_argument("note", help="the note: id, path, title or alias")
    sp.add_argument("pairs", nargs="*", metavar="key=value", help="a value in brackets is a list: tags=[a, b]")
    sp.add_argument("--unset", action="append", metavar="KEY", help="remove a key (repeatable)")
    sp.add_argument("--if-match", help="refuse if the note's hash differs")
    _lease_args(sp)
    sp.set_defaults(func=cmd_set_props)

    for name, is_draft, help_text in (
        ("create", False, "a new note from its type's template, with an id"),
        ("draft", True, "a new note in the drafts folder, promoted later by a person"),
    ):
        c = sub.add_parser(name, parents=[common], help=help_text)
        c.add_argument("--type", required=True, help="the note type, from the vault's schema")
        c.add_argument("--title", required=True, help="the note's title, which is also its file name")
        c.add_argument("--folder", help="where it goes, when its type allows more than one folder")
        c.add_argument("--prop", action="append", metavar="key=value", help="a frontmatter key (repeatable)")
        c.add_argument("--body", help="the note's body; default: the template's")
        c.add_argument("--stdin", action="store_true", help="read the body from standard input")
        _shared_name_arg(c)
        c.set_defaults(func=cmd_create, draft=is_draft)

    w = sub.add_parser("write", parents=[common], help="replace one section's text (body on stdin or --body)")
    w.add_argument("note", help="'Note#Heading'")
    w.add_argument(
        "--if-match", required=True, help="the section_hash (or the note's hash) from your last read of the section"
    )
    w.add_argument("--body", help="the section's new text")
    w.add_argument("--stdin", action="store_true", help="read the new text from standard input")
    w.add_argument("--lease", metavar="TOKEN", help="your lease on the section or the note (prae lease)")
    w.set_defaults(func=cmd_write)

    rn = sub.add_parser("rename", parents=[common], help="move a note and rewrite every link to it")
    rn.add_argument("note", help="the note: id, path, title or alias")
    rn.add_argument("new_path", metavar="new-path", help="vault path, e.g. Knowledge/New name (.md optional)")
    _lease_args(rn)
    _shared_name_arg(rn)
    rn.set_defaults(func=cmd_rename)

    ls = sub.add_parser("lease", parents=[common], help="take a write lease on a note, section or block")
    ls.add_argument("note", help="'Note', 'Note#Heading' or 'Note#^block'")
    ls.add_argument("--ttl", type=float, default=DEFAULT_TTL_S, help="seconds until it lapses (default 120, max 600)")
    ls.add_argument("--wait", type=float, default=0.0, metavar="SECONDS", help="queue this long if it's taken")
    ls.set_defaults(func=cmd_lease)

    rw = sub.add_parser("renew", parents=[common], help="extend a lease you hold")
    rw.add_argument("token", help="the lease token `lease` gave you")
    rw.add_argument("--ttl", type=float, default=DEFAULT_TTL_S, help="seconds from now (default 120, max 600)")
    rw.set_defaults(func=cmd_renew)

    rl = sub.add_parser("release", parents=[common], help="give a lease back")
    rl.add_argument("token", help="the lease token `lease` gave you")
    rl.set_defaults(func=cmd_release)

    lss = sub.add_parser("leases", parents=[common], help="who holds which leases, and who is waiting")
    lss.add_argument("--note", help="only leases on this note")
    lss.set_defaults(func=cmd_leases)

    v = sub.add_parser("versions", parents=[common], help="a note's version history")
    v.add_argument("note", help="the note: id, path, title or alias")
    v.add_argument("--limit", type=int, default=20, help="at most this many versions (default 20)")
    v.add_argument("--show", metavar="HASH", help="print the note's text at that version")
    v.set_defaults(func=cmd_versions)

    ev = sub.add_parser("events", parents=[common], help="recent reads and writes, newest first")
    ev.add_argument("--agent", help="only this agent's events")
    ev.add_argument("--note", help="only events on this note")
    ev.add_argument("--kind", help="only this kind, e.g. append (see docs/events.md)")
    ev.add_argument("--since", help="ISO time, e.g. 2026-11-25T09:00")
    ev.add_argument("--limit", type=int, default=50, help="at most this many events (default 50)")
    ev.set_defaults(func=cmd_events)

    e = sub.add_parser("eval", parents=[common], help="run a retrieval eval's cases through search and report")
    e.add_argument("cases", help="the case file (TOML); see docs/eval.md")
    e.set_defaults(func=cmd_eval)

    mg = sub.add_parser("migrate", parents=[common], help="add note ids or block IDs everywhere: a dry run first")
    mg.add_argument("kind", choices=KINDS, help="note-ids: an `id` on every note; block-ids: an ID on every bullet")
    mg.add_argument("--apply", action="store_true", help="write the plan (needs --plan)")
    mg.add_argument("--plan", metavar="HASH", help="the plan hash the dry run printed")
    mg.set_defaults(func=cmd_migrate)

    m = sub.add_parser("mcp", help="serve these commands as MCP tools over stdio, for an MCP client")
    m.add_argument("--vault", help="vault folder (default: $PRAETORIUM_VAULT)")
    m.set_defaults(func=cmd_mcp, json=False)
    return p


def failure(exc: BaseException, as_json: bool = False) -> tuple[int, str] | None:
    """The exit code and message line for an error a command may raise, or None for an unexpected one (a bug).
    With `as_json` (the command's `--json`), a refusal that carries details gives them as one JSON line instead,
    shaped as the engine's error body: a shared name (Task 2g) lists the notes with the name and the links."""
    if isinstance(exc, (UsageError, LookupError, ValueError)):
        return EXIT_USAGE, f"error: {exc}"
    if isinstance(exc, SharedName) and as_json:
        return EXIT_REFUSED, json.dumps({"error": "refused", "message": str(exc), **exc.to_json()}, ensure_ascii=False)
    if isinstance(exc, WriteRefused):
        return EXIT_REFUSED, f"refused: {exc}"
    if isinstance(exc, sqlite3.OperationalError):  # the index or history stayed locked past its busy timeout
        return EXIT_LOCK, f"busy: the vault's database is busy ({exc}). Try again shortly."
    if isinstance(exc, (LockTimeout, WaitCancelled)):  # cancelled: the engine is stopping (MCP over HTTP)
        return EXIT_LOCK, f"busy: {exc}"
    if isinstance(exc, EngineDown):
        if exc.sent:
            hint = "The write may or may not have landed: read the note to check before retrying."
        elif exc.unresolved:  # audit 2f M3: reads too, with a way out that fits the command
            way_out = (
                "a backtick anywhere in the command keeps it inside: leave it out of the query"
                if exc.read
                else "text holding backticks keeps a command inside it: pass that text with --file"
            )
            hint = (
                "Check the name in PRAETORIUM_URL. If it is right, this command most likely ran without a network, "
                f"as in an agent's sandbox: use the Praetorium MCP tools instead, or run prae outside the sandbox "
                f"({way_out})."
            )
        elif exc.read:
            hint = "Start the engine (praetoriumd serve), retry later, or set PRAETORIUM_VAULT to read the files."
        else:
            hint = "With PRAETORIUM_URL set, writes go through the engine: start it (praetoriumd serve) or retry later."
        return EXIT_ENGINE, f"error: {exc}. {hint}"
    if isinstance(exc, EngineError):
        return EXIT_ENGINE, f"error: {exc}"
    return None


# Each command's text positional, given as an argument or replaced by --file (so it is optional: nargs="?").
LATE_POSITIONALS = {"append": "bullet", "supersede": "now_true"}


def parse(parser: argparse.ArgumentParser, argv: list[str] | None) -> argparse.Namespace:
    """Parse the command line. Python 3.11's argparse gives an optional positional its empty match as soon as an
    option stands between it and the positional before it (`append Note --section S "text"`), then calls the text
    an unrecognized argument; 3.12 and later wait for it. So one leftover argument fills that positional when it is
    still empty, and anything else left over is the usual usage error."""
    args, extra = parser.parse_known_args(argv)
    dest = LATE_POSITIONALS.get(getattr(args, "command", ""))
    if dest is not None and len(extra) == 1 and getattr(args, dest) is None and not extra[0].startswith("-"):
        setattr(args, dest, extra.pop())
    if extra:
        parser.error(f"unrecognized arguments: {' '.join(extra)}")
    return args


def main(argv: list[str] | None = None) -> int:
    for stream in (sys.stdout, sys.stderr):  # notes are UTF-8; Windows consoles may default to a code page
        if hasattr(stream, "reconfigure"):
            stream.reconfigure(encoding="utf-8", errors="replace")
    args = parse(build_parser(), argv)
    try:
        checked(identity())  # the reserved agent is refused here as the engine refuses it
        code: int = args.func(args)
        return code
    except Exception as exc:
        known = failure(exc, bool(getattr(args, "json", False)))
        if known is None:
            raise
        print(known[1], file=sys.stderr)
        return known[0]
    finally:
        if getattr(args, "opened_api", None) is not None:
            args.opened_api.close()
