"""Task 3f parity: the hub's search screen and recall inspector show what an agent gets.

Every message of the retrieval eval (eval/recall.toml), as a search and as recall, gets the same results in the same
order from each of:
- the engine's `GET /search` as an agent asks it;
- `GET /search` as the hub's screen and inspector ask it (`why=1&printed=1`: only added keys, the same results);
- `prae search --json` (and `prae search` prints the engine's `printed` text);
- the answers the browser tests replay (ui/e2e/fixtures/search.json, which tests/test_ui_fixtures.py rebuilds).
The browser tests close the chain: the screen and the inspector list those answers in that order
(ui/e2e/smoke.spec.ts, "Task 3f: parity")."""

import importlib.util
import json
import shutil
import tomllib
from pathlib import Path
from urllib.parse import urlencode

import pytest

from conftest import Client

ROOT = Path(__file__).parent.parent
EVAL_VAULT = ROOT / "eval" / "vault"
MESSAGES = [case["q"] for case in tomllib.loads((ROOT / "eval" / "recall.toml").read_text(encoding="utf-8"))["case"]]
RECORDING = ROOT / "ui" / "e2e" / "fixtures" / "search.json"
HUB_ONLY = {"match", "words", "checks", "rule", "near_misses", "printed"}  # what the hub asks for on top


def _recorder():
    spec = importlib.util.spec_from_file_location("record_graph", ROOT / "tools" / "record_events" / "record_graph.py")
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def _agents_part(answer: dict) -> dict:
    """An answer as an agent gets it: the hub's added keys taken out, at the top and in each result."""
    return {
        k: [{f: v for f, v in r.items() if f not in HUB_ONLY} for r in v] if k == "results" else v
        for k, v in answer.items()
        if k not in HUB_ONLY
    }


@pytest.fixture
def engine(tmp_path, tokens, monkeypatch):
    """A running engine on a fresh copy of eval/vault, an agent's client to it, and the copy's path."""
    from praetorium.server import Daemon

    for var in ("AGENT", "ROLE", "SESSION", "VAULT", "URL", "TOKEN"):
        monkeypatch.delenv(f"PRAETORIUM_{var}", raising=False)
    vault = tmp_path / "vault"
    shutil.copytree(EVAL_VAULT, vault, ignore=shutil.ignore_patterns(".praetorium"))
    tokens.new("tests")
    daemon = Daemon(vault, tokens, [("127.0.0.1", 0)], quiet=True)
    daemon.start()
    try:
        token, _ = tokens.new("client")
        yield Client(daemon.urls[0], token, agent="Scout", role="research", session="parity/1"), vault
    finally:
        daemon.stop()


@pytest.mark.parametrize("recall", [False, True], ids=["search", "recall"])
def test_every_eval_message_gets_the_same_answer_everywhere(engine, capsys, recall):
    from praetorium.cli import main

    client, vault = engine
    module = _recorder()
    recorded = json.loads(RECORDING.read_text(encoding="utf-8"))
    extra = {"recall": "1"} if recall else {}
    attached = 0
    for message in MESSAGES:
        status, agents = client.get("/search?" + urlencode({"q": message, **extra}))
        assert status == 200, agents
        status, hubs = client.get(
            "/search?" + urlencode({"q": message, "unit": "bullet", **extra, "why": 1, "printed": 1})
        )
        assert status == 200, hubs
        assert _agents_part(hubs) == agents, message  # the hub's extras change nothing an agent gets
        assert all("match" in r for r in hubs["results"]) and "printed" in hubs
        assert recall == ("near_misses" in hubs)

        code = main(["search", message, "--vault", str(vault), "--json", *(["--recall"] if recall else [])])
        out = capsys.readouterr().out
        assert code == 0 and json.loads(out) == agents, message
        main(["search", message, "--vault", str(vault), *(["--recall"] if recall else [])])
        assert capsys.readouterr().out == hubs["printed"] + "\n", message  # what an agent reads, as the screen shows it

        key = module.search_key({"q": message, "unit": "bullet", "why": "1", "printed": "1", **extra})
        assert recorded[key] == {"status": 200, "body": hubs}, f"run tools/record_events/record_graph.py: {message}"
        attached += bool(agents["results"])
    # the eval holds messages that attach something and messages that attach nothing: both are compared
    assert attached == len(MESSAGES) if not recall else 0 < attached < len(MESSAGES)
