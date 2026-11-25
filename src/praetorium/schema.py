"""Load the vault schema: the packaged default, with a vault's `.praetorium/schema.toml` overriding whole tables."""

from __future__ import annotations

import re
import tomllib
from dataclasses import dataclass
from importlib import resources
from pathlib import Path


@dataclass(frozen=True)
class Schema:
    raw: dict

    @property
    def skip_dirs(self) -> set[str]:
        return set(self.raw.get("vault", {}).get("skip_dirs", []))

    @property
    def active_statuses(self) -> set[str]:
        return set(self.raw.get("vault", {}).get("active_statuses", ["active"]))

    @property
    def bullet_pattern(self) -> re.Pattern[str]:
        return re.compile(self.raw.get("bullets", {}).get("start_pattern", r"^\S"))

    @property
    def max_words(self) -> int:
        return int(self.raw.get("bullets", {}).get("max_words", 60))

    @property
    def superseded_marker(self) -> str:
        return str(self.raw.get("bullets", {}).get("superseded_marker", "**Superseded"))

    def headings_for(self, note_type: str | None) -> list[str]:
        return list(self.raw.get("types", {}).get(note_type or "", {}).get("headings", []))


def load_schema(vault: Path) -> Schema:
    raw = tomllib.loads(resources.files("praetorium").joinpath("default_schema.toml").read_text(encoding="utf-8"))
    override = vault / ".praetorium" / "schema.toml"
    if override.is_file():
        raw.update(tomllib.loads(override.read_text(encoding="utf-8")))
    return Schema(raw)
