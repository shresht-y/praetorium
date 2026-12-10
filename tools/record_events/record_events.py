"""Record a real engine's event stream for the UI's browser tests (dev tool).

    uv run python tools/record_events/record_events.py [--out ui/e2e/fixtures/events.json]

Starts an engine on a temporary copy of `eval/vault`, opens `GET /events` as an event stream, and plays a short
scene with three agents: searches and reads (one along a link: Home, then SQLite), a lease, an append that waits
behind it while the holder reads elsewhere, the release, and more writes. Each event the stream carries is
written with `at_ms`, its time after the first. The fake engine (`ui/e2e/fake-engine.ts`) replays them, stamped
with the time of replay, so the UI's tests see the real engine's event shapes without live agents. Run it again when
the event shape changes.
"""

from __future__ import annotations

import argparse
import http.client
import json
import shutil
import sys
import tempfile
import threading
import time
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "src"))

from praetorium.client import Client  # noqa: E402  (after the path above: runs from a checkout, uninstalled)
from praetorium.identity import acting_as  # noqa: E402
from praetorium.server import Daemon  # noqa: E402
from praetorium.tokens import TokenStore  # noqa: E402

EVAL_VAULT = ROOT / "eval" / "vault"
DEFAULT_OUT = ROOT / "ui" / "e2e" / "fixtures" / "events.json"
DAY = "2026-12-06"  # the date the scene's bullets carry, so a new recording differs only where the engine does

SCOUT = {"agent": "scout", "role": "research", "session": "scout-1"}
SCRIBE = {"agent": "scribe", "role": "dev", "session": "scribe-1"}
KEEPER = {"agent": "keeper", "role": "ops", "session": "keeper-1"}


class StreamReader(threading.Thread):
    """Reads server-sent events from an open response until the engine ends the stream."""

    def __init__(self, response: http.client.HTTPResponse):
        super().__init__(daemon=True)
        self.response = response
        self.events: list[tuple[float, int, dict[str, Any]]] = []  # (arrival, id, event)

    def run(self) -> None:
        seq, data = None, []
        while line := self.response.readline():
            text = line.decode("utf-8").rstrip("\r\n")
            if text.startswith("id: "):
                seq = int(text[4:])
            elif text.startswith("data: "):
                data.append(text[6:])
            elif text == "" and data:
                event = json.loads("\n".join(data))
                if event["seq"] != seq:
                    raise AssertionError(f"the stream's id {seq} isn't the event's seq {event['seq']}")
                self.events.append((time.monotonic(), seq, event))
                seq, data = None, []


def scene(client: Client) -> None:
    """Three agents at work, at a human pace: about 12 seconds."""

    def as_(who: dict[str, str], call: Any) -> Any:
        with acting_as(who):
            return call()

    as_(SCOUT, lambda: client.search("database is locked when two workers write"))
    time.sleep(0.8)
    as_(SCOUT, lambda: client.read("Home", tier="summary"))
    time.sleep(0.8)
    as_(SCOUT, lambda: client.read("SQLite", tier="summary"))  # Home links to it: a walk the live graph pulses
    time.sleep(1.0)
    as_(SCRIBE, lambda: client.search("git says every line changed after cloning on windows"))
    time.sleep(0.6)
    lease = as_(SCRIBE, lambda: client.lease("Git#Gotchas", ttl=60))
    time.sleep(0.5)

    bullet = f"{DAY}: rebase onto the default branch first."
    keeper = threading.Thread(target=as_, args=(KEEPER, lambda: client.append("Git", "Gotchas", bullet, wait=30)))
    keeper.start()  # waits behind scribe's lease
    time.sleep(0.8)
    as_(SCRIBE, lambda: client.read("Windows", tier="summary"))  # holding the lease: Git is left to keeper, waiting
    time.sleep(1.7)
    as_(SCOUT, lambda: client.neighbors("SQLite"))
    time.sleep(1.0)
    as_(SCRIBE, lambda: client.release(lease["token"]))  # keeper's append goes in
    keeper.join(30)
    time.sleep(1.0)
    as_(SCOUT, lambda: client.append("SQLite", "Gotchas", f"{DAY}: set busy_timeout before the first write."))
    time.sleep(1.2)
    as_(SCRIBE, lambda: client.read("weather-app", tier="summary"))
    time.sleep(0.8)
    as_(KEEPER, lambda: client.search("github actions cache"))


def record(out: Path) -> int:
    with tempfile.TemporaryDirectory(prefix="praetorium-record-") as tmp:
        vault = Path(tmp) / "vault"
        shutil.copytree(EVAL_VAULT, vault, ignore=shutil.ignore_patterns(".praetorium"))  # a fresh engine
        tokens = TokenStore(Path(tmp) / "config" / "tokens")
        token, _ = tokens.new("recorder")
        daemon = Daemon(vault, tokens, [("127.0.0.1", 0)], quiet=True)
        daemon.start()
        try:
            client = Client(daemon.urls[0], token)
            host, port = daemon.urls[0].removeprefix("http://").rsplit(":", 1)
            conn = http.client.HTTPConnection(host, int(port), timeout=60)
            conn.request("GET", "/events", headers={"Authorization": f"Bearer {token}", "Accept": "text/event-stream"})
            response = conn.getresponse()
            if response.status != 200:
                print(f"record_events: the stream answered {response.status}", file=sys.stderr)
                return 1
            reader = StreamReader(response)
            reader.start()
            scene(client)
            time.sleep(1.0)  # the broadcaster hands events on about four times a second
        finally:
            daemon.stop()  # ends the stream
        reader.join(10)
        conn.close()
        # an event naming the temporary folder would put this machine's paths in the repository; its name is unique,
        # and unlike the whole path it reads the same in JSON on Windows (no backslashes to escape)
        if any(Path(tmp).name in json.dumps(e) for *_, e in reader.events):
            print("record_events: an event names the temporary folder", file=sys.stderr)
            return 1

    if not reader.events:
        print("record_events: the stream carried no events", file=sys.stderr)
        return 1
    first = reader.events[0][0]
    payload = {
        "about": (
            "The event stream of a real engine on a copy of eval/vault while three agents work, for the fake engine "
            "the UI's browser tests run against (ui/e2e/fake-engine.ts). Made by tools/record_events/"
            "record_events.py; `at_ms` is each event's time after the first. Replayed with new seq and ts."
        ),
        "events": [{"at_ms": round((at - first) * 1000), "event": event} for at, _, event in reader.events],
    }
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps(payload, indent=2, ensure_ascii=False) + "\n", encoding="utf-8", newline="\n")
    kinds = ", ".join(sorted({e["kind"] for *_, e in reader.events}))
    print(f"record_events: {len(reader.events)} events ({kinds}) written to {out}")
    return 0


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("--out", type=Path, default=DEFAULT_OUT, help="where to write the recording")
    return record(parser.parse_args(argv).out)


if __name__ == "__main__":
    sys.exit(main())
