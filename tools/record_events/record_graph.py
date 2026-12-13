"""Record a real engine's `GET /graph` answer, and each note's reads, for the UI's browser tests (dev tool).

    uv run python tools/record_events/record_graph.py [--out ui/e2e/fixtures/graph.json]

Builds the graph of a temporary copy of `eval/vault`, the vault the event recording (record_events.py) plays out on,
so the fake engine (`ui/e2e/fake-engine.ts`) serves the graph those events walk, and writes `summaries.json` beside
it: `GET /notes?path=…&tier=summary` for every note, what the live graph's side panel shows, and `notes.json`:
`GET /notes?path=…&tier=full&render=1`, what the Notes screen's reading view shows (Task 3e).
It also reads every note of `tests/fixtures/render` (the vault the reading view's rendering is pinned on, Task 3e)
into `ui/src/notes/fixtures/render.json`. `tests/test_ui_fixtures.py` fails when the engine's answers no longer
match the files: run this again then.
"""

from __future__ import annotations

import argparse
import json
import shutil
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "src"))

from praetorium.api import Api  # noqa: E402  (after the path above: runs from a checkout, uninstalled)

EVAL_VAULT = ROOT / "eval" / "vault"
RENDER_VAULT = ROOT / "tests" / "fixtures" / "render"
DEFAULT_OUT = ROOT / "ui" / "e2e" / "fixtures" / "graph.json"
RENDER_OUT = ROOT / "ui" / "src" / "notes" / "fixtures" / "render.json"


def graph_of_eval_vault() -> dict:
    """`GET /graph` on a fresh copy of eval/vault."""
    with tempfile.TemporaryDirectory(prefix="praetorium-graph-") as tmp:
        vault = Path(tmp) / "vault"
        shutil.copytree(EVAL_VAULT, vault, ignore=shutil.ignore_patterns(".praetorium"))
        with Api(vault) as api:
            return api.graph()


def summaries_of_eval_vault() -> dict[str, dict]:
    """The summary tier of each note in a fresh copy of eval/vault, by path."""
    return _reads_of_eval_vault(tier="summary")


def notes_of_eval_vault() -> dict[str, dict]:
    """Each note of a fresh copy of eval/vault as the reading view reads it (full, with `render`), by path."""
    return _reads_of_eval_vault(tier="full", render=True)


def notes_of_render_vault() -> dict[str, dict]:
    """Each note of a fresh copy of tests/fixtures/render as the reading view reads it, by path."""
    return _reads_of_eval_vault(tier="full", render=True, source=RENDER_VAULT)


def backlinks_of_eval_vault() -> dict[str, dict]:
    """Each note's backlinks in a fresh copy of eval/vault, linked and unlinked, by path (the reading view's right
    column, Task 3e)."""
    with tempfile.TemporaryDirectory(prefix="praetorium-graph-") as tmp:
        vault = Path(tmp) / "vault"
        shutil.copytree(EVAL_VAULT, vault, ignore=shutil.ignore_patterns(".praetorium"))
        with Api(vault) as api:
            paths = sorted(node["path"] for node in api.graph()["nodes"] if node["path"] is not None)
            return {path: api.backlinks(path, unlinked=True) for path in paths}


def _reads_of_eval_vault(*, tier: str, render: bool = False, source: Path = EVAL_VAULT) -> dict[str, dict]:
    with tempfile.TemporaryDirectory(prefix="praetorium-graph-") as tmp:
        vault = Path(tmp) / "vault"
        shutil.copytree(source, vault, ignore=shutil.ignore_patterns(".praetorium"))
        with Api(vault) as api:
            paths = sorted(node["path"] for node in api.graph()["nodes"] if node["path"] is not None)
            return {path: api.read(path, tier=tier, render=render) for path in paths}


def write(out: Path, data: object) -> None:
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps(data, indent=2, ensure_ascii=False) + "\n", encoding="utf-8", newline="\n")


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("--out", type=Path, default=DEFAULT_OUT, help="where to write the graph")
    out = parser.parse_args(argv).out
    graph = graph_of_eval_vault()
    write(out, graph)
    print(f"record_graph: {len(graph['nodes'])} nodes, {len(graph['edges'])} edges written to {out}")
    summaries = summaries_of_eval_vault()
    write(out.with_name("summaries.json"), summaries)
    print(f"record_graph: {len(summaries)} summaries written to {out.with_name('summaries.json')}")
    notes = notes_of_eval_vault()
    write(out.with_name("notes.json"), notes)
    print(f"record_graph: {len(notes)} notes written to {out.with_name('notes.json')}")
    backlinks = backlinks_of_eval_vault()
    write(out.with_name("backlinks.json"), backlinks)
    print(f"record_graph: {len(backlinks)} notes' backlinks written to {out.with_name('backlinks.json')}")
    rendered = notes_of_render_vault()
    write(RENDER_OUT, rendered)
    print(f"record_graph: {len(rendered)} render fixtures written to {RENDER_OUT}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
