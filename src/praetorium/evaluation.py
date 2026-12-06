"""The retrieval eval: messages run through search the way an agent's call or the recall hook runs them, each
labelled with the bullet that should come first, or with nothing expected. It reports hits, false attaches, tokens
per answer and latency, and checks them against the case file's gate. Format and metrics: docs/eval.md.

Labels name a note and a piece of text only one of its bullets contains (or a block ID), so they survive edits
elsewhere in the note. Every label is checked against the vault before any case runs: a label that names no bullet,
or more than one, would otherwise read as a miss forever.
"""

from __future__ import annotations

import re
import statistics
import time
import tomllib
from dataclasses import dataclass, field
from pathlib import Path
from typing import Protocol

from praetorium.errors import UsageError

SEARCH_KEYS = {"unit": "unit", "limit": "limit", "budget": "budget", "all": "include_all", "recall": "recall"}
GATE_KEYS = ("hits", "found", "false_attaches", "median_tokens")
CASE_KEYS = {"q", "note", "match", "block", "nothing"}
RESULT_KEYS = ("note", "section", "line", "block", "score", "text")
LIST_ITEM = re.compile(r"^\s*(?:[-*+]|\d+[.)])\s")


class Searcher(Protocol):
    """What the eval needs from the operations: `Api` in direct mode, `Remote` in client mode."""

    def search(
        self,
        query: str,
        *,
        unit: str = "bullet",
        limit: int | None = None,
        budget: int | None = None,
        include_all: bool = False,
        recall: bool = False,
    ) -> dict: ...

    def read(self, ref: str, *, tier: str | None = None, wait: float = 0.0) -> dict: ...


@dataclass
class Case:
    number: int  # 1-based position in the file, for messages
    q: str
    note: str | None = None
    match: str | None = None
    block: str | None = None
    nothing: bool = False
    path: str | None = None  # the note's vault path, once the label is checked

    def expects(self, hit: dict) -> bool:
        if hit["note"] != self.path:
            return False
        if self.block:
            return bool(hit.get("block")) and str(hit["block"]).lower() == self.block.lower()
        return self.match is not None and self.match.casefold() in hit["text"].casefold()


@dataclass
class Outcome:
    case: Case
    results: list[dict]
    tokens: int
    ms: float
    rank: int | None = None  # 1-based position of the expected bullet among the results

    @property
    def verdict(self) -> str:
        """`hit` (expected bullet first), `late` (returned, not first), `miss`, `empty` (correctly nothing) or
        `false attach` (something returned where nothing should be)."""
        if self.case.nothing:
            return "false attach" if self.results else "empty"
        if self.rank == 1:
            return "hit"
        return "late" if self.rank else "miss"


@dataclass
class CaseFile:
    path: Path
    search: dict[str, object]
    gate: dict[str, int]
    cases: list[Case] = field(default_factory=list)


def load(path: Path) -> CaseFile:
    try:
        data = tomllib.loads(path.read_text(encoding="utf-8"))
    except (OSError, tomllib.TOMLDecodeError) as exc:
        raise UsageError(f"Can't read the case file {path}: {exc}") from exc
    unknown = set(data) - {"search", "gate", "case"}
    if unknown:
        raise UsageError(f"{path}: unknown tables {', '.join(sorted(unknown))}; expected search, gate and case.")
    search = dict(data.get("search", {}))
    if bad := set(search) - set(SEARCH_KEYS):
        raise UsageError(f"{path}: unknown [search] keys {', '.join(sorted(bad))}; known: {', '.join(SEARCH_KEYS)}.")
    gate = dict(data.get("gate", {}))
    if bad := set(gate) - set(GATE_KEYS):
        raise UsageError(f"{path}: unknown [gate] keys {', '.join(sorted(bad))}; known: {', '.join(GATE_KEYS)}.")
    if any(not isinstance(v, int) or isinstance(v, bool) for v in gate.values()):
        raise UsageError(f"{path}: [gate] values must be whole numbers.")
    cases = [_case(path, n, raw) for n, raw in enumerate(data.get("case", []), 1)]
    if not cases:
        raise UsageError(f"{path} has no [[case]] entries.")
    return CaseFile(path, search, gate, cases)


def _case(path: Path, number: int, raw: dict) -> Case:
    where = f"{path}, case {number}"
    if bad := set(raw) - CASE_KEYS:
        raise UsageError(f"{where}: unknown keys {', '.join(sorted(bad))}.")
    q = raw.get("q")
    if not isinstance(q, str) or not q.strip():
        raise UsageError(f"{where}: `q` (the message) is missing.")
    if raw.get("nothing") is True:
        if {"note", "match", "block"} & set(raw):
            raise UsageError(f"{where}: a `nothing` case names no bullet.")
        return Case(number, q, nothing=True)
    note, match, block = raw.get("note"), raw.get("match"), raw.get("block")
    if not isinstance(note, str) or not (isinstance(match, str) or isinstance(block, str)):
        raise UsageError(f"{where}: name the expected bullet with `note` and `match` (or `block`), or set `nothing`.")
    return Case(number, q, note=note, match=match, block=block.lstrip("^") if isinstance(block, str) else None)


def check_labels(api: Searcher, cases: list[Case]) -> None:
    """Resolve each label's note and confirm it names exactly one bullet. Reports every bad label at once."""
    problems = []
    for case in cases:
        if case.nothing:
            continue
        try:
            if case.block:
                case.path = api.read(f"{case.note}#^{case.block}")["note"]
                continue
            payload = api.read(str(case.note), tier="full")
        except (LookupError, UsageError) as exc:
            problems.append(f"case {case.number}: {exc}")
            continue
        case.path = payload["note"]
        needle = str(case.match).casefold()
        found = [ln for ln in payload["text"].split("\n") if LIST_ITEM.match(ln) and needle in ln.casefold()]
        if len(found) != 1:
            problems.append(f"case {case.number}: {len(found)} bullets in {case.path} contain {case.match!r}")
    if problems:
        raise UsageError("Labels that don't name exactly one bullet:\n  " + "\n  ".join(problems))


def run(api: Searcher, cases: CaseFile) -> list[Outcome]:
    check_labels(api, cases.cases)
    options = {SEARCH_KEYS[k]: v for k, v in cases.search.items()}
    outcomes = []
    for case in cases.cases:
        start = time.perf_counter()
        payload = api.search(case.q, **options)  # type: ignore[arg-type]
        ms = (time.perf_counter() - start) * 1000
        results = payload["results"]
        rank = next((n for n, h in enumerate(results, 1) if case.expects(h)), None) if not case.nothing else None
        outcomes.append(Outcome(case, results, int(payload.get("tokens", 0)), ms, rank))
    return outcomes


def summarize(outcomes: list[Outcome]) -> dict:
    verdicts = [o.verdict for o in outcomes]
    answered = [o.tokens for o in outcomes if o.results]
    times = sorted(o.ms for o in outcomes)
    return {
        "cases": len(outcomes),
        "should_hit": sum(not o.case.nothing for o in outcomes),
        "hits": verdicts.count("hit"),
        "found": verdicts.count("hit") + verdicts.count("late"),
        "late": verdicts.count("late"),
        "misses": verdicts.count("miss"),
        "should_be_empty": sum(o.case.nothing for o in outcomes),
        "false_attaches": verdicts.count("false attach"),
        "median_tokens": statistics.median(answered) if answered else 0,
        "p50_ms": round(times[len(times) // 2], 1),
        "p95_ms": round(times[min(len(times) - 1, int(len(times) * 0.95))], 1),
    }


def gate_failures(summary: dict, gate: dict[str, int]) -> list[str]:
    """What the run missed, against the gate: at least `hits` and `found`, at most `false_attaches`, a median answer
    under `median_tokens`."""
    failed = []
    if "hits" in gate and summary["hits"] < gate["hits"]:
        failed.append(f"hits {summary['hits']} < {gate['hits']}")
    if "found" in gate and summary["found"] < gate["found"]:
        failed.append(f"found {summary['found']} < {gate['found']}")
    if "false_attaches" in gate and summary["false_attaches"] > gate["false_attaches"]:
        failed.append(f"false attaches {summary['false_attaches']} > {gate['false_attaches']}")
    if "median_tokens" in gate and summary["median_tokens"] >= gate["median_tokens"]:
        failed.append(f"median answer {summary['median_tokens']} tokens >= {gate['median_tokens']}")
    return failed


def to_json(outcome: Outcome) -> dict:
    c = outcome.case
    return {
        "case": c.number,
        "q": c.q,
        "expected": None if c.nothing else {"note": c.path, "match": c.match, "block": c.block},
        "verdict": outcome.verdict,
        "rank": outcome.rank,
        "tokens": outcome.tokens,
        "ms": round(outcome.ms, 1),
        "results": [{k: h.get(k) for k in RESULT_KEYS} for h in outcome.results],
    }


def render(cases: CaseFile, outcomes: list[Outcome], summary: dict, failed: list[str]) -> str:
    settings = ", ".join(f"{k} {str(v).lower() if isinstance(v, bool) else v}" for k, v in cases.search.items())
    settings = settings or "search defaults"
    lines = [f"eval: {cases.path.name} ({summary['cases']} cases; {settings})"]
    for o in outcomes:
        top = o.results[0] if o.results else None
        score = f"{top['score']:5.1f}" if top else "    -"
        mark = {"hit": "hit  ", "empty": "empty", "late": "LATE ", "miss": "MISS ", "false attach": "FALSE"}[o.verdict]
        lines.append(f"{mark} {score} ~{o.tokens:>4} tok {o.ms:6.1f} ms  {o.case.q[:70]}")
        if o.verdict not in {"hit", "empty"} and top:
            where = top["note"].removesuffix(".md") + (f" › {top['section']}" if top["section"] else "")
            lines.append(f"      first: {where}: {top['text'][:80]}")
    lines.append(
        f"-- hits {summary['hits']}/{summary['should_hit']} (found {summary['found']}, missed {summary['misses']}), "
        f"false attaches {summary['false_attaches']}/{summary['should_be_empty']}, "
        f"median answer {summary['median_tokens']} tokens, p50 {summary['p50_ms']} ms, p95 {summary['p95_ms']} ms"
    )
    if cases.gate:
        lines.append("gate: pass" if not failed else "gate: FAILED: " + "; ".join(failed))
    return "\n".join(lines)
