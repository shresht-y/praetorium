import http.client
import json
import shutil
from pathlib import Path

import pytest

FIXTURE = Path(__file__).parent / "fixtures" / "vault"


@pytest.fixture
def vault(tmp_path: Path, monkeypatch) -> Path:
    """A fresh copy of the fixture vault per test, with agent identity cleared."""
    dest = tmp_path / "vault"
    shutil.copytree(FIXTURE, dest)
    for var in (
        "PRAETORIUM_AGENT",
        "PRAETORIUM_ROLE",
        "PRAETORIUM_SESSION",
        "PRAETORIUM_VAULT",
        "PRAETORIUM_URL",
        "PRAETORIUM_TOKEN",
    ):
        monkeypatch.delenv(var, raising=False)
    return dest


def read(path: Path) -> str:
    with open(path, encoding="utf-8", newline="") as f:
        return f.read()


def events(vault: Path, limit: int = 50) -> list[dict]:
    """The vault's events, oldest first."""
    from praetorium.history import History

    with History(vault) as history:
        return list(reversed(history.events(limit=limit)))


# --- the engine (Task 2d) ------------------------------------------------------------------------------------
class Client:
    def __init__(self, url: str, token: str | None, **who: str):
        host, port = url.removeprefix("http://").rsplit(":", 1)
        self.host, self.port, self.token, self.who = host.strip("[]"), int(port), token, who

    def call(self, method: str, path: str, body=None, *, raw: bytes | None = None, headers=None):
        conn = http.client.HTTPConnection(self.host, self.port, timeout=30)
        try:
            h = {"Content-Type": "application/json"}
            if self.token is not None:
                h["Authorization"] = f"Bearer {self.token}"
            h.update({f"X-Praetorium-{k.capitalize()}": v for k, v in self.who.items()})
            h.update(headers or {})
            data = raw if raw is not None else (json.dumps(body).encode() if body is not None else None)
            conn.request(method, path, body=data, headers=h)
            resp = conn.getresponse()
            return resp.status, json.loads(resp.read() or b"{}")
        finally:
            conn.close()

    def get(self, path: str, **kw):
        return self.call("GET", path, **kw)

    def post(self, path: str, body=None, **kw):
        return self.call("POST", path, body, **kw)


@pytest.fixture
def tokens(tmp_path: Path):
    from praetorium.tokens import TokenStore

    return TokenStore(tmp_path / "config" / "tokens")


@pytest.fixture
def daemon(vault, tokens):
    from praetorium.server import Daemon

    tokens.new("tests")
    d = Daemon(vault, tokens, [("127.0.0.1", 0)], quiet=True)
    d.start()
    yield d
    d.stop()


@pytest.fixture
def token(daemon, tokens) -> str:
    value, _ = tokens.new("client")
    return value


@pytest.fixture
def client(daemon, token) -> "Client":
    return Client(daemon.urls[0], token, agent="Finch", role="vault", session="task-7/1")
