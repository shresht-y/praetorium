"""The `praetorium` / `prae` command line (docs/cli.md). Direct mode: the library runs in-process on the vault's
files, with the index cached at `<vault>/.praetorium/index.db`."""

from __future__ import annotations

import argparse
import json
import os
import sqlite3
import sys
from pathlib import Path

from praetorium import __version__, events
from praetorium.frontmatter import Value
from praetorium.history import History, identity
from praetorium.index import VaultIndex, open_index
from praetorium.leases import DEFAULT_TTL_S, MAX_HOLD_S, Lease, Leases, Scope, is_holder, scope_for
from praetorium.parse import Note, estimate_tokens, parse_value
from praetorium.query import parse_query
from praetorium.schema import load_schema
from praetorium.search import UNITS, Hit, search
from praetorium.store import LockTimeout, Store, WriteRefused
from praetorium.vault import split_ref

EXIT_OK, EXIT_USAGE, EXIT_REFUSED, EXIT_LOCK = 0, 1, 2, 3


class UsageError(Exception):
    pass


def _vault(args) -> Path:
    raw = args.vault or os.environ.get("PRAETORIUM_VAULT")
    if not raw:
        raise UsageError("No vault given. Set PRAETORIUM_VAULT or pass --vault PATH.")
    path = Path(raw).expanduser()
    if not path.is_dir():
        raise UsageError(f"Vault folder not found: {path}")
    return path


def _index(args) -> VaultIndex:
    """The vault's index, opened once per command; main() closes it."""
    if getattr(args, "opened_index", None) is None:
        vault = _vault(args)
        args.opened_index = open_index(vault, load_schema(vault))
    index: VaultIndex = args.opened_index
    return index


def _out(args, payload: dict, text: str) -> None:
    print(json.dumps(payload, ensure_ascii=False, indent=1) if args.json else text)


def _hit_json(h: Hit) -> dict:
    return {
        "unit": h.unit,
        "note": h.note.path,
        "section": h.section,
        "line": h.line,
        "block": h.block_id,
        "score": round(h.score, 2),
        "tokens": h.tokens,
        "text": h.text,
    }


def cmd_search(args) -> int:
    query = parse_query(args.query)
    if query.is_empty:
        raise UsageError("The query has no words or filters.")
    index = _index(args)
    hits = search(index, query, unit=args.unit, limit=args.limit, budget=args.budget, include_all=args.all)
    events.record(
        index.vault,
        "search",
        None,
        None,
        query=args.query,
        unit=args.unit,
        results=list(dict.fromkeys(h.note.path for h in hits)),
        hits=[[h.note.path, h.line, h.block_id] for h in hits],
    )
    if not hits:
        _out(args, {"results": []}, "No results.")
        return EXIT_OK
    blocks = []
    for n, h in enumerate(hits, 1):
        where = h.note.path.removesuffix(".md") + (f" › {h.section}" if h.section else "")
        score = f"score {h.score:.1f}, " if h.score else ""
        blocks.append(f"{n}. {where}  ({score}~{h.tokens} tok, line {h.line})\n" + _indent(h.text))
    total = sum(h.tokens for h in hits)
    _out(
        args,
        {"results": [_hit_json(h) for h in hits], "tokens": total},
        "\n".join(blocks) + f"\n-- {len(hits)} results, ~{total} tokens",
    )
    return EXIT_OK


def _indent(text: str) -> str:
    return "\n".join("   " + line for line in text.rstrip().split("\n"))


def _summary(note: Note) -> tuple[dict, str]:
    sections = [s for s in note.sections if s.level]
    outline = [
        {
            "heading": s.heading,
            "level": s.level,
            "line": s.start + 1,
            "tokens": estimate_tokens(note.slice(s.start, s.end)),
        }
        for s in sections
    ]
    meta = {k: note.prop(k) for k in ("type", "status", "updated", "summary")}
    aliases = note.prop_list("aliases")
    payload = {
        "note": note.path,
        "hash": note.hash,
        "tokens": note.tokens,
        **meta,
        "aliases": aliases,
        "links": note.links,
        "outline": outline,
    }
    head = " · ".join(
        x
        for x in (
            meta["type"],
            meta["status"],
            meta["updated"] and f"updated {meta['updated']}",
            f"~{note.tokens} tok",
            f"hash {note.hash}",
        )
        if x
    )
    lines = [f"{note.path}  [{head}]"]
    if meta["summary"]:
        lines.append(f"summary: {meta['summary']}")
    if aliases:
        lines.append("aliases: " + ", ".join(aliases))
    if note.links:
        lines.append("links: " + ", ".join(f"[[{t}]]" for t in note.links))
    if sections:
        lines.append("outline:")
        lines += [
            f"  {'#' * s.level} {s.heading}  (~{estimate_tokens(note.slice(s.start, s.end))} tok, line {s.start + 1})"
            for s in sections
        ]
    return payload, "\n".join(lines)


def _read_scope(note: Note, heading: str | None, block_id: str | None, tier: str) -> Scope:
    """What a read covers: the block, the section, or (summary and full reads) the whole note."""
    try:
        if block_id:
            return scope_for(note, block=block_id)
        if heading and tier == "section":
            return scope_for(note, heading)
    except WriteRefused:
        pass  # a missing block or section is reported by the read itself
    return scope_for(note)


def _being_edited(args, holders: list[Lease]) -> None:
    """Reads during an edit return the last saved version, with a notice (PLAN.md, "Leases")."""
    args.lease_holders = holders
    if holders and not args.json:
        print(
            f"note: {holders[0].scope.label} is being edited by {holders[0].describe()}; "
            "this is the last saved version. Add --wait SECONDS to wait for the edit.",
            file=sys.stderr,
        )


def _with_lease(args, payload: dict) -> dict:
    holders = getattr(args, "lease_holders", [])
    return {**payload, "lease": holders[0].to_json() if holders else None}


def cmd_read(args) -> int:
    index = _index(args)
    vault = index.vault
    ref, heading, block_id = split_ref(args.note)
    path = index.resolve(ref)
    note = index.note(path)
    tier = args.tier or ("section" if heading else "summary")
    leases = Leases(vault)
    scope = _read_scope(note, heading, block_id, "block" if block_id else tier)
    if args.wait:
        leases.wait_clear(scope, args.wait)
        index.refresh()
        note = index.note(path)
    _being_edited(args, leases.held(scope))
    if block_id:
        block = note.block(block_id)
        if block is None:
            have = ", ".join("^" + b.block_id for b in note.blocks if b.block_id) or "none"
            raise UsageError(f"{note.path} has no block ^{block_id}. Its block IDs: {have}.")
        events.record(vault, "read", note.path, block.section, tier="block", block=block.block_id)
        _out(
            args,
            _with_lease(
                args,
                {
                    "note": note.path,
                    "hash": note.hash,
                    "section": block.section,
                    "block": block.block_id,
                    "line": block.start + 1,
                    "tokens": estimate_tokens(block.text),
                    "text": block.text,
                },
            ),
            block.text,
        )
        return EXIT_OK
    if tier == "section":
        if not heading:
            raise UsageError("--tier section needs a heading: read 'Note#Heading'.")
        sec = note.section(heading)
        if sec is None:
            have = ", ".join(s.heading for s in note.sections if s.level) or "none"
            raise UsageError(f"{note.path} has no section '{heading}'. Its sections: {have}.")
        text = note.slice(sec.start, sec.end).rstrip()
        payload = {
            "note": note.path,
            "hash": note.hash,
            "section": sec.heading,
            "section_hash": note.section_hash(sec),
            "line": sec.start + 1,
            "tokens": estimate_tokens(text),
            "text": text,
        }
        events.record(vault, "read", note.path, sec.heading, tier=tier)
        _out(args, _with_lease(args, payload), text)
        return EXIT_OK
    if tier == "full":
        events.record(vault, "read", note.path, None, tier=tier)
        full = {"note": note.path, "hash": note.hash, "tokens": note.tokens, "text": note.text}
        _out(args, _with_lease(args, full), note.text.rstrip())
        return EXIT_OK
    payload, text = _summary(note)
    events.record(vault, "read", note.path, None, tier="summary")
    _out(args, _with_lease(args, payload), text)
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
    index = _index(args)
    path = index.resolve(split_ref(args.note)[0])
    both = not (args.inbound or args.outbound)
    items = index.neighbors(
        path, args.hops, inbound=both or args.inbound, outbound=both or args.outbound, limit=args.limit
    )
    events.record(index.vault, "neighbors", path, None, hops=args.hops, results=[i["path"] for i in items if i["path"]])
    text = f"{path}: {len(items)} neighbors" + ("\n" + "\n".join(_note_line(i) for i in items) if items else "")
    _out(args, {"note": path, "neighbors": items}, text)
    return EXIT_OK


def cmd_backlinks(args) -> int:
    index = _index(args)
    path = index.resolve(split_ref(args.note)[0])
    linked = []
    for ln in index.backlinks(path):
        src = index.note(ln.src)
        block = src.block_at(ln.line - 1)
        context = block.text if block else src.lines[ln.line - 1].rstrip("\r\n")
        linked.append(
            {
                "note": ln.src,
                "line": ln.line,
                "kind": ln.kind,
                "embed": ln.embed,
                "heading": ln.heading,
                "block": ln.block,
                "text": context,
            }
        )
    unlinked = [{"note": p, "line": n, "text": t} for p, n, t in index.unlinked_mentions(path)] if args.unlinked else []
    events.record(
        index.vault,
        "backlinks",
        path,
        None,
        results=list(dict.fromkeys(x["note"] for x in linked)),
        unlinked=args.unlinked,
    )
    lines = [f"{path}: {len(linked)} backlinks"]
    lines += [f"  {x['note']}:{x['line']}\n" + _indent(str(x["text"])) for x in linked]
    if args.unlinked:
        lines.append(f"unlinked mentions: {len(unlinked)}")
        lines += [f"  {x['note']}:{x['line']}\n" + _indent(str(x["text"])) for x in unlinked]
    _out(args, {"note": path, "linked": linked, "unlinked": unlinked}, "\n".join(lines))
    return EXIT_OK


def _write_result(args, result, verb: str) -> int:
    where = result.path + (f" › {result.section}" if result.section else "")
    _out(
        args,
        {"note": result.path, "section": result.section, "line": result.line, "hash": result.hash},
        f"{verb} {where} (line {result.line}); hash {result.hash}",
    )
    return EXIT_OK


def _store(args) -> Store:
    index = _index(args)
    return Store(index.vault, index.schema, index)


def cmd_append(args) -> int:
    result = _store(args).append(args.note, args.section, args.bullet, args.if_match, wait=args.wait)
    return _write_result(args, result, "Appended to")


def cmd_supersede(args) -> int:
    result = _store(args).supersede(args.note, args.match, args.now_true, args.if_match, wait=args.wait)
    return _write_result(args, result, "Superseded a bullet in")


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
        return sys.stdin.read()
    return None


def cmd_set_props(args) -> int:
    changes: dict[str, Value | None] = dict(_props(args.pairs))
    for key in args.unset or []:
        changes[key] = None
    result = _store(args).set_props(args.note, changes, args.if_match, wait=args.wait)
    return _write_result(args, result, "Set properties on")


def cmd_create(args) -> int:
    result = _store(args).create(
        args.type, args.title, props=_props(args.prop), body=_body(args), folder=args.folder, draft=args.draft
    )
    return _write_result(args, result, "Drafted" if args.draft else "Created")


def cmd_write(args) -> int:
    ref, heading, _ = split_ref(args.note)
    if not heading:
        raise UsageError("write needs a section: 'Note#Heading'.")
    body = _body(args)
    if body is None:
        raise UsageError("Give the new section text with --body TEXT or --stdin.")
    result = _store(args).write_section(ref, heading, body, args.if_match, lease=args.lease)
    return _write_result(args, result, "Rewrote")


def cmd_rename(args) -> int:
    r = _store(args).rename(args.note, args.new_path, wait=args.wait)
    text = f"Renamed {r.old} → {r.new}; rewrote {r.links} links in {len(r.rewritten)} other notes; hash {r.hash}"
    _out(args, {"old": r.old, "new": r.new, "hash": r.hash, "rewritten": r.rewritten, "links": r.links}, text)
    return EXIT_OK


def cmd_lease(args) -> int:
    index = _index(args)
    ref, heading, block_id = split_ref(args.note)
    note = index.note(index.resolve(ref))
    lease = Leases(index.vault).acquire(scope_for(note, heading, block_id), ttl=args.ttl, wait=args.wait)
    text = f"Leased {lease.scope.label} until {lease.to_json()['expires']}; token {lease.token}"
    _out(args, lease.to_json(token=True), text)  # the holder sees its token; nobody else ever does
    return EXIT_OK


def cmd_renew(args) -> int:
    lease = Leases(_vault(args)).renew(args.token, args.ttl)
    limit = f" (its {MAX_HOLD_S / 60:g}-minute limit)" if lease.expires >= lease.since + MAX_HOLD_S else ""
    _out(args, lease.to_json(), f"Renewed {lease.scope.label} until {lease.to_json()['expires']}{limit}")
    return EXIT_OK


def cmd_release(args) -> int:
    lease = Leases(_vault(args)).release(args.token)
    _out(args, lease.to_json(), f"Released {lease.scope.label}")
    return EXIT_OK


def cmd_leases(args) -> int:
    vault = _vault(args)
    note = _index(args).resolve(split_ref(args.note)[0]) if args.note else None
    held, waiting = Leases(vault).current(note)
    me = identity()
    lines = [f"{x.scope.label}  {x.describe()}" + (f"  token {x.token}" if is_holder(x, me) else "") for x in held]
    lines += [f"{w.scope.label}  waiting: {w.agent}" + (f" ({w.session})" if w.session else "") for w in waiting]
    _out(
        args,
        {"leases": [x.to_json(token=is_holder(x, me)) for x in held], "waiting": [w.to_json() for w in waiting]},
        "\n".join(lines) if lines else "No leases.",
    )
    return EXIT_OK


def cmd_versions(args) -> int:
    index = _index(args)
    path = index.resolve(split_ref(args.note)[0])
    with History(index.vault) as history:
        if args.show:
            text = history.text(args.show)
            if text is None:
                raise UsageError(f"No stored version with hash {args.show}.")
            _out(args, {"note": path, "hash": args.show, "text": text}, text.rstrip())
            return EXIT_OK
        rows = history.versions(path, index.meta[path].id, args.limit)
    items = [
        {
            "seq": v.seq,
            "ts": v.ts,
            "op": v.op,
            "hash": v.hash,
            "parent": v.parent,
            "agent": v.agent,
            "session": v.session,
            "review": v.review,
            "path": v.path,
        }
        for v in rows
    ]
    lines = [f"{path}: {len(items)} versions, newest first"]
    lines += [
        f"  {v['ts']}  {v['op']:<10} {v['hash']}  {v['agent'] or '-'}"
        + (f" ({v['session']})" if v["session"] else "")
        + ("  [review]" if v["review"] else "")
        for v in items
    ]
    _out(args, {"note": path, "versions": items}, "\n".join(lines))
    return EXIT_OK


def cmd_events(args) -> int:
    vault = _vault(args)
    note = None
    if args.note:
        index = _index(args)
        note = index.resolve(split_ref(args.note)[0])
    with History(vault) as history:
        rows = history.events(agent=args.agent, note=note, kind=args.kind, since=args.since, limit=args.limit)
    lines = [
        f"{e['ts']}  {e['agent']:<10} {e['kind']:<10} {e['note'] or '-'}"
        + (f" › {e['section']}" if e["section"] else "")
        for e in rows
    ]
    _out(args, {"events": rows}, "\n".join(lines) if lines else "No events.")
    return EXIT_OK


def _lease_args(parser: argparse.ArgumentParser) -> None:
    parser.add_argument(
        "--wait", type=float, default=0.0, metavar="SECONDS", help="queue this long if someone else is editing there"
    )


def build_parser() -> argparse.ArgumentParser:
    common = argparse.ArgumentParser(add_help=False)
    common.add_argument("--vault", help="vault folder (default: $PRAETORIUM_VAULT)")
    common.add_argument("--json", action="store_true", help="print JSON")

    p = argparse.ArgumentParser(prog="prae", description="Praetorium: search and write an agent knowledge vault.")
    p.add_argument("--version", action="version", version=f"praetorium {__version__}")
    sub = p.add_subparsers(dest="command", required=True)

    s = sub.add_parser("search", parents=[common], help="ranked search; returns bullets by default")
    s.add_argument("query")
    s.add_argument("--unit", choices=UNITS, default="bullet")
    s.add_argument("--limit", type=int, default=8)
    s.add_argument("--budget", type=int, help="stop adding results past this many tokens")
    s.add_argument("--all", action="store_true", help="include non-active notes and superseded bullets")
    s.set_defaults(func=cmd_search)

    r = sub.add_parser("read", parents=[common], help="read a note's summary, one section, or all of it")
    r.add_argument("note", help="id, path, title or alias; add #Heading for a section or #^id for a block")
    r.add_argument("--tier", choices=("summary", "section", "full"))
    r.add_argument("--wait", type=float, default=0.0, metavar="SECONDS", help="wait for an edit to finish first")
    r.set_defaults(func=cmd_read)

    nb = sub.add_parser("neighbors", parents=[common], help="notes linked to or from a note")
    nb.add_argument("note")
    nb.add_argument("--hops", type=int, default=1)
    nb.add_argument("--in", dest="inbound", action="store_true", help="only notes linking here")
    nb.add_argument("--out", dest="outbound", action="store_true", help="only notes this one links to")
    nb.add_argument("--limit", type=int, default=50, help="at most this many notes (default 50)")
    nb.set_defaults(func=cmd_neighbors)

    bl = sub.add_parser("backlinks", parents=[common], help="links to a note, with their context")
    bl.add_argument("note")
    bl.add_argument("--unlinked", action="store_true", help="also list mentions of its title or aliases")
    bl.set_defaults(func=cmd_backlinks)

    a = sub.add_parser("append", parents=[common], help="add a dated bullet to a section")
    a.add_argument("note")
    a.add_argument("--section", required=True)
    a.add_argument("bullet")
    a.add_argument("--if-match", help="refuse if the note's hash differs")
    _lease_args(a)
    a.set_defaults(func=cmd_append)

    x = sub.add_parser("supersede", parents=[common], help="mark one bullet superseded, saying what is true now")
    x.add_argument("note")
    x.add_argument("--match", required=True, help="text that appears in exactly one bullet")
    x.add_argument("now_true", metavar="what-is-true-now")
    x.add_argument("--if-match", help="refuse if the note's hash differs")
    _lease_args(x)
    x.set_defaults(func=cmd_supersede)

    sp = sub.add_parser("set-props", parents=[common], help="change frontmatter keys, editing only their lines")
    sp.add_argument("note")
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
        c.add_argument("--type", required=True)
        c.add_argument("--title", required=True)
        c.add_argument("--folder", help="where it goes, when its type allows more than one folder")
        c.add_argument("--prop", action="append", metavar="key=value", help="a frontmatter key (repeatable)")
        c.add_argument("--body", help="the note's body; default: the template's")
        c.add_argument("--stdin", action="store_true", help="read the body from standard input")
        c.set_defaults(func=cmd_create, draft=is_draft)

    w = sub.add_parser("write", parents=[common], help="replace one section's text (body on stdin or --body)")
    w.add_argument("note", help="'Note#Heading'")
    w.add_argument(
        "--if-match", required=True, help="the section_hash (or the note's hash) from your last read of the section"
    )
    w.add_argument("--body")
    w.add_argument("--stdin", action="store_true")
    w.add_argument("--lease", metavar="TOKEN", help="your lease on the section or the note (prae lease)")
    w.set_defaults(func=cmd_write)

    rn = sub.add_parser("rename", parents=[common], help="move a note and rewrite every link to it")
    rn.add_argument("note")
    rn.add_argument("new_path", metavar="new-path", help="vault path, e.g. Knowledge/New name (.md optional)")
    _lease_args(rn)
    rn.set_defaults(func=cmd_rename)

    ls = sub.add_parser("lease", parents=[common], help="take a write lease on a note, section or block")
    ls.add_argument("note", help="'Note', 'Note#Heading' or 'Note#^block'")
    ls.add_argument("--ttl", type=float, default=DEFAULT_TTL_S, help="seconds until it lapses (default 120, max 600)")
    ls.add_argument("--wait", type=float, default=0.0, metavar="SECONDS", help="queue this long if it's taken")
    ls.set_defaults(func=cmd_lease)

    rw = sub.add_parser("renew", parents=[common], help="extend a lease you hold")
    rw.add_argument("token")
    rw.add_argument("--ttl", type=float, default=DEFAULT_TTL_S, help="seconds from now (default 120, max 600)")
    rw.set_defaults(func=cmd_renew)

    rl = sub.add_parser("release", parents=[common], help="give a lease back")
    rl.add_argument("token")
    rl.set_defaults(func=cmd_release)

    lss = sub.add_parser("leases", parents=[common], help="who holds which leases, and who is waiting")
    lss.add_argument("--note")
    lss.set_defaults(func=cmd_leases)

    v = sub.add_parser("versions", parents=[common], help="a note's version history")
    v.add_argument("note")
    v.add_argument("--limit", type=int, default=20)
    v.add_argument("--show", metavar="HASH", help="print the note's text at that version")
    v.set_defaults(func=cmd_versions)

    ev = sub.add_parser("events", parents=[common], help="recent reads and writes, newest first")
    ev.add_argument("--agent")
    ev.add_argument("--note")
    ev.add_argument("--kind")
    ev.add_argument("--since", help="ISO time, e.g. 2026-11-25T09:00")
    ev.add_argument("--limit", type=int, default=50)
    ev.set_defaults(func=cmd_events)
    return p


def main(argv: list[str] | None = None) -> int:
    for stream in (sys.stdout, sys.stderr):  # notes are UTF-8; Windows consoles may default to a code page
        if hasattr(stream, "reconfigure"):
            stream.reconfigure(encoding="utf-8", errors="replace")
    args = build_parser().parse_args(argv)
    try:
        code: int = args.func(args)
        return code
    except (UsageError, LookupError, ValueError) as exc:
        print(f"error: {exc}", file=sys.stderr)
        return EXIT_USAGE
    except WriteRefused as exc:
        print(f"refused: {exc}", file=sys.stderr)
        return EXIT_REFUSED
    except sqlite3.OperationalError as exc:  # the index or history stayed locked past its busy timeout
        print(f"busy: the vault's database is busy ({exc}). Try again shortly.", file=sys.stderr)
        return EXIT_LOCK
    except LockTimeout as exc:
        print(f"busy: {exc}", file=sys.stderr)
        return EXIT_LOCK
    finally:
        if getattr(args, "opened_index", None) is not None:
            args.opened_index.close()
