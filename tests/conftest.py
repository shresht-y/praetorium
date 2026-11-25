import shutil
from pathlib import Path

import pytest

FIXTURE = Path(__file__).parent / "fixtures" / "vault"


@pytest.fixture
def vault(tmp_path: Path, monkeypatch) -> Path:
    """A fresh copy of the fixture vault per test, with agent identity cleared."""
    dest = tmp_path / "vault"
    shutil.copytree(FIXTURE, dest)
    for var in ("PRAETORIUM_AGENT", "PRAETORIUM_ROLE", "PRAETORIUM_SESSION", "PRAETORIUM_VAULT"):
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
