"""Record a real engine's `GET /graph` answer, and each note's summary tier, for the UI's browser tests (dev tool).

    uv run python tools/record_events/record_graph.py [--out ui/e2e/fixtures/graph.json]

Builds the graph of a temporary copy of `eval/vault`, the vault the event recording (record_events.py) plays out on,
so the fake engine (`ui/e2e/fake-engine.ts`) serves the graph those events walk, and writes `summaries.json` beside
it: `GET /notes?path=…&tier=summary` for every note, what the live graph's Open note shows. `tests/test_ui_fixtures.py`
fails when the engine's answers no longer match the files: run this again then.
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
DEFAULT_OUT = ROOT / "ui" / "e2e" / "fixtures" / "graph.json"


def graph_of_eval_vault() -> dict:
    """`GET /graph` on a fresh copy of eval/vault."""
    with tempfile.TemporaryDirectory(prefix="praetorium-graph-") as tmp:
        vault = Path(tmp) / "vault"
        shutil.copytree(EVAL_VAULT, vault, ignore=shutil.ignore_patterns(".praetorium"))
        with Api(vault) as api:
            return api.graph()


def summaries_of_eval_vault() -> dict[str, dict]:
    """The summary tier of each note in a fresh copy of eval/vault, by path."""
    with tempfile.TemporaryDirectory(prefix="praetorium-graph-") as tmp:
        vault = Path(tmp) / "vault"
        shutil.copytree(EVAL_VAULT, vault, ignore=shutil.ignore_patterns(".praetorium"))
        with Api(vault) as api:
            paths = sorted(node["path"] for node in api.graph()["nodes"] if node["path"] is not None)
            return {path: api.read(path, tier="summary") for path in paths}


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
    return 0


if __name__ == "__main__":
    sys.exit(main())
