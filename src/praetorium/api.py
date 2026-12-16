"""The operations behind every interface: the CLI in direct mode and the engine's HTTP API call these, and both
return their payloads unchanged (the CLI's `--json` output is the HTTP response body). Text rendering lives in the
CLI and works from these payloads alone, so it is the same in direct and client mode.

An `Api` serves one vault through one index. It is not thread-safe: the engine keeps one per worker thread. The
caller's identity is the acting identity (`identity.py`), so the engine wraps each request in `acting_as`.
"""

from __future__ import annotations

import re
from dataclasses import asdict
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

from praetorium import events, migrate
from praetorium.errors import UsageError, WriteRefused
from praetorium.files import servable, version
from praetorium.frontmatter import Value
from praetorium.history import History, kinds_of
from praetorium.identity import identity
from praetorium.index import NoteMeta, VaultIndex, open_index
from praetorium.leases import DEFAULT_TTL_S, MAX_HOLD_S, Lease, Leases, Scope, is_holder, scope_for
from praetorium.links import Resolver
from praetorium.parse import Note, Props, estimate_tokens
from praetorium.query import parse_query
from praetorium.schema import Schema, folder_matches, load_schema
from praetorium.search import NEAR_MISSES, UNITS, Hit, by_rank, fit, message_words, recall_query, render, search, why
from praetorium.search import recall as recall_bullets
from praetorium.store import Store, WriteResult
from praetorium.vault import split_ref

TIERS = ("summary", "section", "full")
PRESENCE_S = 20.0  # an agent's latest event decides its state for this long; after that it is idle
AGENTS_WINDOW_S = 3600.0  # the Agents list shows agents seen this recently
# Events after which an agent counts as editing. The presence rule in docs/events.md names lease, append and
# supersede; the writes added since then count too.
EDITING = frozenset({"lease", "append", "supersede", "set-props", "write", "create", "draft", "rename"})
COLOR = re.compile(r"#(?:[0-9A-Fa-f]{3}|[0-9A-Fa-f]{6})")  # a profile's identity color
PROPERTY_LINK = re.compile(r"!?\[\[([^\[\]\n]*)\]\]")  # a property that is one wikilink (or embed), as Obsidian writes


def _folder(path: str) -> str:
    return path.rsplit("/", 1)[0] if "/" in path else ""


def _text(m: Props, key: str) -> str | None:
    """A text property, trimmed; None when it is missing, empty or not text."""
    value = (m.prop(key) or "").strip()
    return value or None


def _link_target(value: str | None) -> str | None:
    """What a property points at: a wikilink's target (without its heading, block or alias), else the text as a
    path."""
    if not value:
        return None
    if m := PROPERTY_LINK.fullmatch(value):
        value = m.group(1).split("|", 1)[0].split("#", 1)[0]
    return value.strip() or None


def profile_for(profiles: list[dict], agent: str, role: str | None) -> tuple[str, str] | None:
    """The profile an agent seen with this name and role has, and how it was found: `(name, "name")` for the profile
    whose name is the agent's (any letter case), else `(name, "role")` for the one active profile whose `role` is the
    agent's role. When several active profiles share that role (two testers, say), a role alone can't tell which
    agent this is: None. A profile that isn't active (`active` false: a retired one) is still found by its name.

    Letter case is folded with `str.lower()`, which is JavaScript's `toLowerCase()`, so the UI (`profileFor`) finds
    the same profile; `casefold()` would also match `Straße` with `STRASSE` (audit 3b L1)."""
    want = agent.lower()
    for p in profiles:  # in name order; a name shared by two profiles finds the one listed first by `profiles`
        if p["name"].lower() == want:
            return str(p["name"]), "name"
    if role:
        same = [p for p in profiles if p.get("active", True) and (p["role"] or "").lower() == role.lower()]
        if len(same) == 1:
            return str(same[0]["name"]), "role"
    return None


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
        **({"strength": round(h.strength, 2)} if h.strength is not None else {}),
    }


def _outline(note: Note) -> list[dict]:
    """The note's headings in order, each with its section's token cost (subsections included)."""
    return [
        {
            "heading": s.heading,
            "level": s.level,
            "line": s.start + 1,
            "tokens": estimate_tokens(note.slice(s.start, s.end)),
        }
        for s in note.sections
        if s.level
    ]


def _summary(note: Note) -> dict:
    outline = _outline(note)
    return {
        "note": note.path,
        "hash": note.hash,
        "tokens": note.tokens,
        **{k: note.prop(k) for k in ("type", "status", "updated", "summary")},
        "aliases": note.prop_list("aliases"),
        "links": note.links,
        "outline": outline,
    }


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


def _write_json(result: WriteResult) -> dict:
    payload: dict = {"note": result.path, "section": result.section, "line": result.line, "hash": result.hash}
    if result.block:
        payload["block"] = result.block
    if result.shared_with:  # create --shared-name (Task 2g)
        payload.update(shared_with=result.shared_with, rewritten=result.rewritten, links=result.links)
        if result.own_links:
            payload["own_links"] = result.own_links
    return payload


def _plan_json(plan: migrate.Plan, *, applied: bool) -> dict:
    return {
        "kind": plan.kind,
        "plan": plan.hash,
        "applied": applied,
        "counts": {"notes": len(plan.notes), "changes": plan.changes, "done": plan.done, "skipped": len(plan.skipped)},
        "notes": [
            {
                "note": n.path,
                "hash": n.hash,
                "changes": [{"line": c.line, "before": c.before, "after": c.after} for c in n.changes],
            }
            for n in plan.notes
        ],
        "skipped": [{"note": path, "why": why} for path, why in plan.skipped],
        "duplicates": plan.duplicates,
    }


class Api:
    def __init__(self, vault: Path, index: VaultIndex | None = None):
        self.vault = vault
        self._index = index
        self._owns_index = index is None

    @property
    def index(self) -> VaultIndex:
        if self._index is None:
            self._index = open_index(self.vault, load_schema(self.vault))
        return self._index

    def close(self) -> None:
        if self._owns_index and self._index is not None:
            self._index.close()
            self._index = None

    def __enter__(self) -> Api:
        return self

    def __exit__(self, *exc: object) -> None:
        self.close()

    def _store(self) -> Store:
        return Store(self.vault, self.index.schema, self.index)

    def _path(self, ref: str) -> str:
        return self.index.resolve(split_ref(ref)[0])

    # --- reading -----------------------------------------------------------------------------------------------
    def search(
        self,
        query: str,
        *,
        unit: str = "bullet",
        limit: int | None = None,
        budget: int | None = None,
        include_all: bool = False,
        recall: bool = False,
        explain: bool = False,
        printed: bool = False,
    ) -> dict:
        """Ranked search (`limit` 8 by default), or with `recall` the bullets to attach to a message, if any: the
        query is then plain words, and the vault's `[recall]` rule decides (its `limit` is the default).

        For the hub's search screen and recall inspector (Task 3f): `explain` adds `match` to each result, why it
        matched (`search.why`); with `recall` also each result's `words`, and the answer's `words` (the message's
        search words), `rule` (the vault's `[recall]` table) and `near_misses` (what recall looked at and didn't
        attach, each with its `verdict`). `printed` adds the answer as `prae search` prints it. Agents' answers carry
        none of these."""
        if unit not in UNITS:
            raise UsageError(f"unit must be one of {', '.join(UNITS)}.")
        misses: list[tuple[Hit, str]] | None = [] if recall and explain else None
        if recall and (unit != "bullet" or include_all):
            raise UsageError("--recall attaches bullets of active notes: it takes no --unit or --all.")
        parsed = recall_query(query, self.index.schema.recall) if recall else parse_query(query)
        if not recall and parsed is not None and parsed.is_empty:
            raise UsageError("The query has no words or filters.")
        matches: list[list[dict]] | None = None
        # one snapshot for the search and its explanation: a write between them would renumber the hits' rows
        with self.index.snapshot():
            if recall:
                index = self.index
                attached = recall_bullets(index, query, index.schema.recall, limit=limit, misses=misses)
                hits = fit(attached, len(attached), budget)
                if misses is not None and len(hits) < len(attached):  # attached by the rule, cut by the budget
                    misses = by_rank(misses + [(h, "over_budget") for h in attached[len(hits) :]])[:NEAR_MISSES]
            else:
                assert parsed is not None
                hits = search(self.index, parsed, unit=unit, limit=limit or 8, budget=budget, include_all=include_all)
            if explain and parsed is not None:
                matches = why(self.index, parsed, hits)
        events.record(
            self.vault,
            "search",
            None,
            None,
            query=query,
            unit=unit,
            **({"recall": True} if recall else {}),
            results=list(dict.fromkeys(h.note.path for h in hits)),
            hits=[[h.note.path, h.line, h.block_id] for h in hits],
        )
        answer: dict[str, Any] = {"results": [_hit_json(h) for h in hits]}
        if hits:
            answer["tokens"] = sum(h.tokens for h in hits)
        if matches is not None:
            for result, match in zip(answer["results"], matches, strict=True):
                result["match"] = match
        if misses is not None:
            for result, h in zip(answer["results"], hits, strict=True):
                result["words"] = h.words
                result["checks"] = h.checks
            rule = self.index.schema.recall
            answer["words"] = message_words(query)
            answer["rule"] = {**asdict(rule), "skip_types": list(rule.skip_types)}
            answer["near_misses"] = [
                {**_hit_json(h), "words": h.words, "checks": h.checks, "verdict": v} for h, v in misses
            ]
        if printed:
            answer["printed"] = render(answer)
        return answer

    def read(self, ref: str, *, tier: str | None = None, wait: float = 0.0, render: bool = False) -> dict:
        """`ref` is `Note`, `Note#Heading` or `Note#^block`. The payload's `tier` says which read it was (`summary`,
        `section`, `full` or `block`), and `lease` is someone else's lease on what was read, if any.

        `render` (the hub's reading view, Task 3e) adds what a browser needs to show the note as Obsidian does:
        `properties` (the frontmatter, in file order), `outline` (as the summary tier gives it) and `resolved`, each
        distinct target written in the note mapped to the vault path it resolves to, or None. A target resolves the
        same way wherever it is written in one note, so the map is enough to resolve every link in the text."""
        if tier is not None and tier not in TIERS:
            raise UsageError(f"tier must be one of {', '.join(TIERS)}.")
        index = self.index
        name, heading, block_id = split_ref(ref)
        path = index.resolve(name)
        note = index.note(path)
        tier = "block" if block_id else tier or ("section" if heading else "summary")
        leases = Leases(self.vault)
        scope = _read_scope(note, heading, block_id, tier)
        if wait:
            leases.wait_clear(scope, wait)
            index.refresh()
            note = index.note(path)
        holders = leases.held(scope)
        payload = self._read_payload(note, tier, heading, block_id)
        if render:
            payload |= {
                "properties": dict(note.fm),
                "outline": _outline(note),
                "resolved": {ln.target: ln.dest for ln in index.outlinks(path)},
            }
        return {**payload, "tier": tier, "lease": holders[0].to_json() if holders else None}

    def _read_payload(self, note: Note, tier: str, heading: str | None, block_id: str | None) -> dict:
        if block_id:
            block = note.block(block_id)
            if block is None:
                have = ", ".join("^" + b.block_id for b in note.blocks if b.block_id) or "none"
                raise UsageError(f"{note.path} has no block ^{block_id}. Its block IDs: {have}.")
            events.record(self.vault, "read", note.path, block.section, tier="block", block=block.block_id)
            return {
                "note": note.path,
                "hash": note.hash,
                "section": block.section,
                "block": block.block_id,
                "line": block.start + 1,
                "tokens": estimate_tokens(block.text),
                "text": block.text,
            }
        if tier == "section":
            if not heading:
                raise UsageError("--tier section needs a heading: read 'Note#Heading'.")
            sec = note.section(heading)
            if sec is None:
                have = ", ".join(s.heading for s in note.sections if s.level) or "none"
                raise UsageError(f"{note.path} has no section '{heading}'. Its sections: {have}.")
            text = note.slice(sec.start, sec.end).rstrip()
            events.record(self.vault, "read", note.path, sec.heading, tier=tier)
            return {
                "note": note.path,
                "hash": note.hash,
                "section": sec.heading,
                "section_hash": note.section_hash(sec),
                "line": sec.start + 1,
                "tokens": estimate_tokens(text),
                "text": text,
            }
        if tier == "full":
            events.record(self.vault, "read", note.path, None, tier=tier)
            return {"note": note.path, "hash": note.hash, "tokens": note.tokens, "text": note.text}
        events.record(self.vault, "read", note.path, None, tier="summary")
        return _summary(note)

    def neighbors(
        self, ref: str, *, hops: int = 1, inbound: bool = False, outbound: bool = False, limit: int = 50
    ) -> dict:
        path = self._path(ref)
        both = not (inbound or outbound)
        items = self.index.neighbors(path, hops, inbound=both or inbound, outbound=both or outbound, limit=limit)
        events.record(self.vault, "neighbors", path, None, hops=hops, results=[i["path"] for i in items if i["path"]])
        return {"note": path, "neighbors": items}

    def backlinks(self, ref: str, *, unlinked: bool = False) -> dict:
        index = self.index
        path = self._path(ref)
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
        mentions = [{"note": p, "line": n, "text": t} for p, n, t in index.unlinked_mentions(path)] if unlinked else []
        events.record(
            self.vault,
            "backlinks",
            path,
            None,
            results=list(dict.fromkeys(x["note"] for x in linked)),
            unlinked=unlinked,
        )
        return {"note": path, "linked": linked, "unlinked": mentions}

    def graph(self, *, local: str | None = None, hops: int = 1) -> dict:
        """Nodes and edges for the UI's graph: the whole vault, or (`local`) one note and everything within `hops`
        links of it. Links between the same two notes are one edge, with `links` counting them. Unresolved link
        targets are nodes with `path` None, as in Obsidian."""
        index = self.index
        index.sync()
        if local is not None:
            center = self._path(local)
            near = index.neighbors(center, hops, limit=None)
            paths = {center, *(i["path"] for i in near if i["path"])}
            rows = [ln for p in sorted(paths) for ln in index.outlinks(p) if ln.dest in paths or ln.src == center]
        else:
            paths = set(index.meta)
            rows = index.all_links()
        nodes = [_node(index.meta[p], index.schema) for p in sorted(paths)]
        edges: dict[tuple[str, str], dict] = {}
        unresolved: set[str] = set()
        for ln in rows:
            if ln.dest is not None and ln.dest not in index.meta:
                continue  # an attachment
            if ln.dest is None:
                unresolved.add(ln.target)
            key = (ln.src, ln.dest or "?" + ln.target)
            edge = edges.setdefault(key, {"src": ln.src, "dest": ln.dest, "target": ln.target, "links": 0})
            edge["links"] += 1
        nodes += [{"path": None, "target": t} for t in sorted(unresolved)]
        return {"nodes": nodes, "edges": list(edges.values())}

    def agents(self, *, window: float = AGENTS_WINDOW_S) -> dict:
        """Agents seen in the last `window` seconds, newest first, each with its live state worked out from its
        latest event (docs/events.md, "Presence") and the name of its profile (`profile_for`); and every profile in
        the vault (`profiles`), seen lately or not."""
        now = datetime.now(UTC)
        since = (now - timedelta(seconds=window)).isoformat(timespec="milliseconds").replace("+00:00", "Z")
        with History(self.vault) as history:
            latest = history.latest_by_agent(since)
        profiles = self.profiles()
        items = []
        for e in latest:
            age = (now - datetime.fromisoformat(e["ts"].replace("Z", "+00:00"))).total_seconds()
            match = profile_for(profiles, e["agent"], e["role"])
            items.append(
                {
                    "agent": e["agent"],
                    "role": e["role"],
                    "session": e["session"],
                    "state": presence(e["kind"], e["detail"], age),
                    "kind": e["kind"],
                    "note": e["note"],
                    "section": e["section"],
                    "ts": e["ts"],
                    "profile": match[0] if match else None,
                    "profile_by": match[1] if match else None,
                }
            )
        return {"agents": items, "profiles": profiles}

    def profiles(self) -> list[dict]:
        """Every agent profile (a note with `type: agent`), by name. A profile's name is its file's name, and only
        checked values are given: `color` as `#rgb` or `#rrggbb`, `avatar` as the vault path of an image the engine
        serves (files.py) with its `avatar_version` (the file's `/files` ETag, so a replaced image gets a new URL in the
        UI), `reports_to` as the name of the profile its link reaches. Anything else is None. `active` is false for a
        profile whose `status` is set and isn't one of the schema's active statuses (a retired one): it doesn't count
        for a role. Two profiles with one name (any letter case) both appear; the one in the type's folder, then the
        first path, is the one an agent's name finds."""
        index = self.index
        index.sync()
        schema = index.schema
        folders = schema.folders_for("agent")
        metas = sorted(
            (m for m in index.meta.values() if m.prop("type") == "agent"),
            key=lambda m: (not any(folder_matches(_folder(m.path), f) for f in folders), m.path),
        )
        if not metas:
            return []
        resolver = Resolver(index.file_paths())
        names = {m.path: m.title for m in metas}
        found = []
        for m in metas:
            color = _text(m, "color")
            avatar = resolver.resolve(t, m.path) if (t := _link_target(_text(m, "avatar"))) else None
            if avatar and not servable(avatar, schema.skip_dirs):
                avatar = None
            try:
                avatar_version = version((self.vault / avatar).stat()) if avatar else None
            except OSError:  # gone since the index listed it
                avatar = avatar_version = None
            status = _text(m, "status")
            boss = resolver.resolve(t, m.path) if (t := _link_target(_text(m, "reports_to"))) else None
            found.append(
                {
                    "name": m.title,
                    "path": m.path,
                    "role": _text(m, "role"),
                    "title": _text(m, "title"),
                    "summary": _text(m, "summary"),
                    "status": status,
                    "active": schema.is_active(status),
                    "color": color if color and COLOR.fullmatch(color) else None,
                    "avatar": avatar,
                    "avatar_version": avatar_version,
                    "reports_to": names.get(boss) if boss else None,
                }
            )
        rank = {m.path: i for i, m in enumerate(metas)}  # the type's folder first, then by path
        return sorted(found, key=lambda p: (p["name"].lower(), rank[p["path"]]))

    # --- writing -----------------------------------------------------------------------------------------------
    def append(self, ref: str, section: str, text: str, *, if_match: str | None = None, wait: float = 0.0) -> dict:
        return _write_json(self._store().append(ref, section, text, if_match, wait=wait))

    def supersede(self, ref: str, match: str, text: str, *, if_match: str | None = None, wait: float = 0.0) -> dict:
        return _write_json(self._store().supersede(ref, match, text, if_match, wait=wait))

    def set_props(
        self, ref: str, props: dict[str, Value | None], *, if_match: str | None = None, wait: float = 0.0
    ) -> dict:
        return _write_json(self._store().set_props(ref, props, if_match, wait=wait))

    def create(
        self,
        note_type: str,
        title: str,
        *,
        props: dict[str, Value] | None = None,
        body: str | None = None,
        folder: str | None = None,
        draft: bool = False,
        shared_name: bool = False,
    ) -> dict:
        result = self._store().create(
            note_type, title, props=props, body=body, folder=folder, draft=draft, shared_name=shared_name
        )
        return _write_json(result)

    def write_section(self, ref: str, body: str, *, if_match: str, lease: str | None = None) -> dict:
        """`ref` is `Note#Heading`."""
        name, heading, _ = split_ref(ref)
        if not heading:
            raise UsageError("write needs a section: 'Note#Heading'.")
        return _write_json(self._store().write_section(name, heading, body, if_match, lease=lease))

    def migrate(self, kind: str, *, plan: str | None = None) -> dict:
        """A migration's dry run (nothing written), or with `plan`, the hash a dry run gave, the migration itself.
        Each note's `hash` is its hash before the migration."""
        if plan is None:
            self.index.refresh()
            return _plan_json(migrate.plan(kind, self.vault, self.index.meta), applied=False)
        return _plan_json(self._store().migrate(kind, plan), applied=True)

    def rename(self, ref: str, new_path: str, *, wait: float = 0.0, shared_name: bool = False) -> dict:
        r = self._store().rename(ref, new_path, wait=wait, shared_name=shared_name)
        payload = {"old": r.old, "new": r.new, "hash": r.hash, "rewritten": r.rewritten, "links": r.links}
        return {**payload, "shared_with": r.shared_with} if r.shared_with else payload

    # --- leases ------------------------------------------------------------------------------------------------
    def lease(self, ref: str, *, ttl: float = DEFAULT_TTL_S, wait: float = 0.0) -> dict:
        """`ref` is `Note`, `Note#Heading` or `Note#^block`. The payload carries the token: only its holder sees it."""
        name, heading, block_id = split_ref(ref)
        note = self.index.note(self.index.resolve(name))
        lease = Leases(self.vault).acquire(scope_for(note, heading, block_id), ttl=ttl, wait=wait)
        return lease.to_json(token=True)

    def renew(self, token: str, *, ttl: float = DEFAULT_TTL_S) -> dict:
        lease = Leases(self.vault).renew(token, ttl)
        return {**lease.to_json(), "limit": lease.expires >= lease.since + MAX_HOLD_S}

    def release(self, token: str) -> dict:
        return Leases(self.vault).release(token).to_json()

    def leases(self, ref: str | None = None) -> dict:
        note = self._path(ref) if ref else None
        held, waiting = Leases(self.vault).current(note)
        me = identity()
        return {
            "leases": [_lease_json(x, me) for x in held],
            "waiting": [w.to_json() for w in waiting],
        }

    # --- history -----------------------------------------------------------------------------------------------
    def versions(self, ref: str, *, limit: int = 20) -> dict:
        path = self._path(ref)
        with History(self.vault) as history:
            rows = history.versions(path, self.index.meta[path].id, limit)
        items = [
            {
                "seq": v.seq,
                "ts": v.ts,
                "op": v.op,
                "hash": v.hash,
                "parent": v.parent,
                "agent": v.agent,
                "role": v.role,
                "session": v.session,
                "review": v.review,
                "path": v.path,
                "revision": v.revision,
            }
            for v in rows
        ]
        return {"note": path, "versions": items}

    def version_text(self, ref: str, digest: str) -> dict:
        path = self._path(ref)
        with History(self.vault) as history:
            text = history.text(digest)
        if text is None:
            raise LookupError(f"No stored version with hash {digest}.")
        return {"note": path, "hash": digest, "text": text}

    def events(
        self,
        *,
        agent: str | None = None,
        note: str | None = None,
        kind: str | None = None,
        since: str | None = None,
        limit: int = 50,
        until: str | None = None,
        before: int | None = None,
    ) -> dict:
        """The event log, newest first. `kind` is one kind or several, comma-separated (`append,supersede`); `since`
        (included) and `until` (not) are ISO times; `before` is a `seq`, for the page older than one already shown.
        Both numbers are held to the bounds HTTP and MCP hold them to, so the CLI's direct mode agrees (audit L7)."""
        from praetorium.mcp import BOUNDS  # mcp.py's top level needs nothing of this module

        for name, value in (("limit", limit), ("before", before)):
            lo, hi = BOUNDS["events"][name]
            if value is not None and not lo <= value <= hi:
                raise UsageError(f"'{name}' must be {lo} to {hi}, not {value}.")
        path = self._path(note) if note else None
        with History(self.vault) as history:
            rows = history.events(
                agent=agent,
                note=path,
                kinds=kinds_of(kind),
                since=since,
                until=until,
                before=before,
                limit=limit,
            )
        return {"events": rows}


def _lease_json(lease: Lease, me: dict[str, Any]) -> dict:
    return lease.to_json(token=is_holder(lease, me))


def _node(m: NoteMeta, schema: Schema) -> dict:
    return {
        "path": m.path,
        "id": m.id,
        "title": m.title,
        "type": m.prop("type"),
        "status": m.prop("status"),
        # false for a superseded or archived note (Schema.is_active, the rule search and /agents use too): the graph
        # draws it dimmer (Task 3h)
        "active": schema.is_active(m.prop("status")),
        "tokens": m.tokens,
        "updated": m.prop("updated"),  # for the graph's freshness tint; None when the note has no `updated`
        "tags": m.tags,  # frontmatter tags first, then inline, unique, without "#"
        "aliases": m.prop_list("aliases"),  # for the quick switcher (Task 3e)
    }


def presence(kind: str, detail: dict, age: float) -> str:
    """An agent's state from its latest event, `age` seconds old (docs/events.md, "Presence")."""
    if age > PRESENCE_S:
        return "idle"
    if kind == "wait" and "outcome" not in detail:  # a wait that has ended logs its outcome
        return "waiting"
    return "editing" if kind in EDITING else "reading"
