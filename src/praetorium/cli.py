"""The `praetorium` / `prae` command line (docs/cli.md). Phase 1: direct mode on the vault's files."""

from __future__ import annotations

import argparse
import json
import os
import sys
from pathlib import Path

from praetorium import __version__, events
from praetorium.parse import Note, estimate_tokens
from praetorium.query import parse_query
from praetorium.schema import load_schema
from praetorium.search import UNITS, Hit, Index
from praetorium.store import LockTimeout, Store, WriteRefused
from praetorium.vault import load_all, resolve, split_ref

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


def _out(args, payload: dict, text: str) -> None:
    print(json.dumps(payload, ensure_ascii=False, indent=1) if args.json else text)


def _hit_json(h: Hit) -> dict:
    return {"unit": h.unit, "note": h.note.path, "section": h.section, "line": h.line, "block": h.block_id,
            "score": round(h.score, 2), "tokens": h.tokens, "text": h.text}


def cmd_search(args) -> int:
    vault = _vault(args)
    schema = load_schema(vault)
    query = parse_query(args.query)
    if not query.has_terms and not query.filters:
        raise UsageError("The query has no words or filters.")
    hits = Index(load_all(vault, schema), schema).search(query, args.unit, args.limit, args.budget, args.all)
    events.record(vault, "search", None, None, query=args.query, unit=args.unit,
                  results=list(dict.fromkeys(h.note.path for h in hits)))
    if not hits:
        _out(args, {"results": []}, "No results.")
        return EXIT_OK
    blocks = []
    for n, h in enumerate(hits, 1):
        where = h.note.path.removesuffix(".md") + (f" › {h.section}" if h.section else "")
        score = f"score {h.score:.1f}, " if h.score else ""
        blocks.append(f"{n}. {where}  ({score}~{h.tokens} tok, line {h.line})\n" + _indent(h.text))
    total = sum(h.tokens for h in hits)
    _out(args, {"results": [_hit_json(h) for h in hits], "tokens": total},
         "\n".join(blocks) + f"\n-- {len(hits)} results, ~{total} tokens")
    return EXIT_OK


def _indent(text: str) -> str:
    return "\n".join("   " + line for line in text.rstrip().split("\n"))


def _summary(note: Note) -> tuple[dict, str]:
    outline = []
    for s in note.sections:
        if s.level:
            outline.append({"heading": s.heading, "level": s.level, "line": s.start + 1,
                            "tokens": estimate_tokens(note.slice(s.start, s.end))})
    meta = {k: note.prop(k) for k in ("type", "status", "updated", "summary")}
    payload = {"note": note.path, "hash": note.hash, "tokens": note.tokens, **meta,
               "aliases": note.prop_list("aliases"), "links": note.links, "outline": outline}
    head = " · ".join(x for x in (meta["type"], meta["status"], meta["updated"] and f"updated {meta['updated']}",
                                  f"~{note.tokens} tok", f"hash {note.hash}") if x)
    lines = [f"{note.path}  [{head}]"]
    if meta["summary"]:
        lines.append(f"summary: {meta['summary']}")
    if payload["aliases"]:
        lines.append("aliases: " + ", ".join(payload["aliases"]))
    if note.links:
        lines.append("links: " + ", ".join(f"[[{t}]]" for t in note.links))
    if outline:
        lines.append("outline:")
        lines += [f"  {'#' * o['level']} {o['heading']}  (~{o['tokens']} tok, line {o['line']})" for o in outline]
    return payload, "\n".join(lines)


def cmd_read(args) -> int:
    vault = _vault(args)
    ref, heading = split_ref(args.note)
    note = resolve(load_all(vault, load_schema(vault)), ref)
    tier = args.tier or ("section" if heading else "summary")
    if tier == "section":
        if not heading:
            raise UsageError("--tier section needs a heading: read 'Note#Heading'.")
        sec = note.section(heading)
        if sec is None:
            have = ", ".join(s.heading for s in note.sections if s.level) or "none"
            raise UsageError(f"{note.path} has no section '{heading}'. Its sections: {have}.")
        text = note.slice(sec.start, sec.end).rstrip()
        payload = {"note": note.path, "hash": note.hash, "section": sec.heading, "line": sec.start + 1,
                   "tokens": estimate_tokens(text), "text": text}
        events.record(vault, "read", note.path, sec.heading, tier=tier)
        _out(args, payload, text)
        return EXIT_OK
    if tier == "full":
        events.record(vault, "read", note.path, None, tier=tier)
        _out(args, {"note": note.path, "hash": note.hash, "tokens": note.tokens, "text": note.text},
             note.text.rstrip())
        return EXIT_OK
    payload, text = _summary(note)
    events.record(vault, "read", note.path, None, tier="summary")
    _out(args, payload, text)
    return EXIT_OK


def _write_result(args, result, verb: str) -> int:
    where = result.path + (f" › {result.section}" if result.section else "")
    _out(args, {"note": result.path, "section": result.section, "line": result.line, "hash": result.hash},
         f"{verb} {where} (line {result.line}); hash {result.hash}")
    return EXIT_OK


def cmd_append(args) -> int:
    vault = _vault(args)
    result = Store(vault, load_schema(vault)).append(args.note, args.section, args.bullet, args.if_match)
    return _write_result(args, result, "Appended to")


def cmd_supersede(args) -> int:
    vault = _vault(args)
    result = Store(vault, load_schema(vault)).supersede(args.note, args.match, args.now_true, args.if_match)
    return _write_result(args, result, "Superseded a bullet in")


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
    r.add_argument("note", help="path, title or alias; add #Heading for a section")
    r.add_argument("--tier", choices=("summary", "section", "full"))
    r.set_defaults(func=cmd_read)

    a = sub.add_parser("append", parents=[common], help="add a dated bullet to a section")
    a.add_argument("note")
    a.add_argument("--section", required=True)
    a.add_argument("bullet")
    a.add_argument("--if-match", help="refuse if the note's hash differs")
    a.set_defaults(func=cmd_append)

    x = sub.add_parser("supersede", parents=[common], help="mark one bullet superseded, saying what is true now")
    x.add_argument("note")
    x.add_argument("--match", required=True, help="text that appears in exactly one bullet")
    x.add_argument("now_true", metavar="what-is-true-now")
    x.add_argument("--if-match", help="refuse if the note's hash differs")
    x.set_defaults(func=cmd_supersede)
    return p


def main(argv: list[str] | None = None) -> int:
    for stream in (sys.stdout, sys.stderr):  # notes are UTF-8; Windows consoles may default to a code page
        if hasattr(stream, "reconfigure"):
            stream.reconfigure(encoding="utf-8", errors="replace")
    args = build_parser().parse_args(argv)
    try:
        return args.func(args)
    except (UsageError, LookupError, ValueError) as exc:
        print(f"error: {exc}", file=sys.stderr)
        return EXIT_USAGE
    except WriteRefused as exc:
        print(f"refused: {exc}", file=sys.stderr)
        return EXIT_REFUSED
    except LockTimeout as exc:
        print(f"busy: {exc}", file=sys.stderr)
        return EXIT_LOCK
