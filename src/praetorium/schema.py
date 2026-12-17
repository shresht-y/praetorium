"""Load the vault schema: the packaged default, with a vault's `.praetorium/schema.toml` overriding whole tables."""

from __future__ import annotations

import re
import tomllib
from dataclasses import dataclass
from datetime import date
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


PROP_FORMATS = ("text", "date")  # what a property's value must look like; Task 3k adds more rules
DATE = re.compile(r"\d{4}-\d{2}-\d{2}")


@dataclass(frozen=True)
class PropRule:
    """What one property of a type accepts (docs/schema.md, "Property rules"): a value of a `format`, and/or one
    of a set (`one_of`). Both take a single line of text, not a list."""

    format: str | None = None
    one_of: tuple[str, ...] = ()

    @classmethod
    def of(cls, where: str, raw: object) -> PropRule:
        if not isinstance(raw, dict):
            raise ValueError(f"schema [{where}] must be a table, such as {{ one_of = [...] }}.")
        unknown = sorted(set(raw) - {"format", "one_of"})
        if unknown:
            raise ValueError(f"schema [{where}]: unknown rule {', '.join(unknown)}; known: format, one_of.")
        fmt = raw.get("format")
        if fmt is not None and fmt not in PROP_FORMATS:
            raise ValueError(f"schema [{where}]: format must be one of {', '.join(PROP_FORMATS)}, not {fmt!r}.")
        one_of = raw.get("one_of", [])
        if (
            not isinstance(one_of, list)
            or ("one_of" in raw and not one_of)
            or not all(isinstance(v, str) for v in one_of)
        ):
            raise ValueError(f"schema [{where}]: one_of must be a non-empty list of text values.")
        if fmt is None and not one_of:
            raise ValueError(f"schema [{where}]: give a rule: format or one_of.")
        return cls(format=fmt, one_of=tuple(one_of))

    def problem(self, value: object) -> str | None:
        """Why `value` breaks this rule, said as what is accepted, or None when it doesn't."""
        if not isinstance(value, str):
            return "a single value, not a list"
        if self.one_of and value not in self.one_of:
            return f"one of {', '.join(self.one_of)}"
        if self.format == "date" and not _is_date(value):
            return "a date, YYYY-MM-DD"
        return None


def _is_date(text: str) -> bool:
    if not DATE.fullmatch(text):
        return False
    try:
        date.fromisoformat(text)
    except ValueError:
        return False
    return True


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
        return bool(self._flag(note_type, "dated_bullets", True))

    def template_for(self, note_type: str) -> str | None:
        value = self._type(note_type).get("template")
        return str(value) if value else None

    def fixed_body(self, note_type: str | None) -> bool:
        """Whether a note of this type keeps the body it was created with: writes that change it are refused (a
        source's summary, Task 3i). The engine's own link rewrites and block IDs still reach it."""
        return bool(self._flag(note_type, "fixed_body", False))

    def editable_props(self, note_type: str | None) -> list[str] | None:
        """The properties `set-props` may change on a note of this type, or None for any."""
        return self._names(note_type, "editable_props")

    def required_props(self, note_type: str | None) -> list[str]:
        """Properties a note of this type must have, with a value. A draft may be created without them, unless its
        type fixes its body; it can't leave the drafts folder until it has them (audit 3i M3)."""
        return self._names(note_type, "required") or []

    def _flag(self, note_type: str | None, key: str, default: bool) -> bool:
        value = self._type(note_type).get(key, default)
        if not isinstance(value, bool):  # "false" in quotes would read as true (audit 3i L2)
            raise ValueError(f"schema [types.{note_type}] {key} must be true or false, not {value!r}.")
        return value

    def _names(self, note_type: str | None, key: str) -> list[str] | None:
        value = self._type(note_type).get(key)
        if value is None:
            return None
        if not isinstance(value, list) or not all(isinstance(v, str) for v in value):  # a bare string would split
            raise ValueError(f"schema [types.{note_type}] {key} must be a list of property names, not {value!r}.")
        return list(value)

    def prop_rules(self, note_type: str | None) -> dict[str, PropRule]:
        """The type's rules for property values, by property (`[types.<type>.props]`)."""
        return self._prop_rules.get(note_type or "", {})

    @cached_property
    def _prop_rules(self) -> dict[str, dict[str, PropRule]]:
        rules: dict[str, dict[str, PropRule]] = {}
        for name, table in self.types.items():
            props = dict(table).get("props", {})
            if not isinstance(props, dict):
                raise ValueError(f"schema [types.{name}.props] must be a table of property rules.")
            rules[name] = {key: PropRule.of(f"types.{name}.props.{key}", raw) for key, raw in props.items()}
        return rules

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
