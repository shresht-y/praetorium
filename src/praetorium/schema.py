"""Load the vault schema: the packaged default, with a vault's `.praetorium/schema.toml` overriding whole tables."""

from __future__ import annotations

import re
import tomllib
from dataclasses import dataclass
from functools import cached_property
from importlib import resources
from pathlib import Path

TYPE_NAME = re.compile(r"[A-Za-z0-9_-]+")


@dataclass(frozen=True)
class RecallRule:
    """When `search --recall` attaches bullets to a message, and when it attaches nothing (docs/schema.md)."""

    limit: int = 2  # bullets attached at most
    min_words: int = 2  # distinct message words the bullet's own text must contain
    min_strength: float = 1.6  # the IDF of those words, summed, over ln(1 + bullets): about 1 per rare word
    relative: float = 0.75  # a runner-up must score at least this share of the best
    skip_types: tuple[str, ...] = ("moc",)  # note types never attached (catalogs repeat their notes' summaries)


@dataclass(frozen=True)
class Schema:
    raw: dict

    @property
    def skip_dirs(self) -> set[str]:
        return set(self.raw.get("vault", {}).get("skip_dirs", []))

    @property
    def active_statuses(self) -> set[str]:
        return set(self.raw.get("vault", {}).get("active_statuses", ["active"]))

    def is_active(self, status: object) -> bool:
        """Whether a note whose `status` property is `status` is active: searched by default, drawn at full strength
        on the graph, a profile in use. A note with no status (missing, blank or not text) counts as status `active`,
        so in a vault whose `active_statuses` leave `active` out, it isn't. One rule for search, `/graph` and
        `/agents` (audit 3h L4)."""
        text = status.strip() if isinstance(status, str) else ""
        return (text or "active") in self.active_statuses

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

    @cached_property
    def recall(self) -> RecallRule:
        raw = dict(self.raw.get("recall", {}))
        default = RecallRule()
        rule = RecallRule(
            limit=int(raw.get("limit", default.limit)),
            min_words=int(raw.get("min_words", default.min_words)),
            min_strength=float(raw.get("min_strength", default.min_strength)),
            relative=float(raw.get("relative", default.relative)),
            skip_types=tuple(str(t) for t in raw.get("skip_types", default.skip_types)),
        )
        if rule.limit < 1 or rule.min_words < 1 or rule.min_strength < 0 or not 0 <= rule.relative <= 1:
            raise ValueError(
                "schema [recall]: limit and min_words must be at least 1, min_strength at least 0, "
                "relative from 0 to 1."
            )
        if bad := [t for t in rule.skip_types if not TYPE_NAME.fullmatch(t)]:
            raise ValueError(f"schema [recall]: skip_types must be note type names, not {bad}.")
        return rule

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
