"""Load the vault schema: the packaged default, with a vault's `.praetorium/schema.toml` overriding whole tables."""

from __future__ import annotations

import re
import tomllib
from dataclasses import dataclass
from functools import cached_property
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

    @cached_property  # compiled once; the frozen dataclass still has an instance __dict__ for the cache
    def bullet_pattern(self) -> re.Pattern[str]:
        return re.compile(self.raw.get("bullets", {}).get("start_pattern", r"^\S"))

    @property
    def max_words(self) -> int:
        return int(self.raw.get("bullets", {}).get("max_words", 60))

    @property
    def superseded_marker(self) -> str:
        return str(self.raw.get("bullets", {}).get("superseded_marker", "**Superseded"))

    @property
    def summary_max_chars(self) -> int:
        return int(self.raw.get("summary", {}).get("max_chars", 200))

    @property
    def types(self) -> dict[str, dict]:
        return dict(self.raw.get("types", {}))

    def _type(self, note_type: str | None) -> dict:
        return dict(self.types.get(note_type or "", {}))

    def headings_for(self, note_type: str | None) -> list[str]:
        return list(self._type(note_type).get("headings", []))

    def folders_for(self, note_type: str | None) -> list[str]:
        return list(self._type(note_type).get("folders", []))

    def dated_bullets(self, note_type: str | None) -> bool:
        """Whether this type's bullets must start with a date or task ID (catalog notes opt out)."""
        return bool(self._type(note_type).get("dated_bullets", True))

    def template_for(self, note_type: str) -> str | None:
        value = self._type(note_type).get("template")
        return str(value) if value else None

    @property
    def drafts_folder(self) -> str:
        return str(self.raw.get("vault", {}).get("drafts_folder", "Inbox/drafts"))


def folder_matches(folder: str, pattern: str) -> bool:
    """`pattern` is a folder (`""` is the vault root) or `parent/*`, one folder directly inside `parent`."""
    if pattern.endswith("/*"):
        parent = pattern[:-2]
        return folder.startswith(parent + "/") and "/" not in folder[len(parent) + 1 :]
    return folder == pattern


def schema_stamp(vault: Path) -> tuple[int, int] | None:
    """The vault's schema file's modification time and size (None without one): a long-lived process re-reads the
    schema when this changes, so it enforces what a direct-mode command would."""
    try:
        st = (vault / ".praetorium" / "schema.toml").stat()
    except OSError:
        return None
    return (st.st_mtime_ns, st.st_size)


def load_schema(vault: Path) -> Schema:
    raw = tomllib.loads(resources.files("praetorium").joinpath("default_schema.toml").read_text(encoding="utf-8"))
    override = vault / ".praetorium" / "schema.toml"
    if override.is_file():
        raw.update(tomllib.loads(override.read_text(encoding="utf-8")))
    return Schema(raw)
