"""Schema checks for whole notes (docs/schema.md), and the rule that writes may not add violations.

A vault built up by hand before the engine existed will break some rules already. Refusing every write to such a
note would leave agents unable to add a single bullet to it, so a write is refused only for violations it
*introduces*: `new_violations(before, after)` compares the two sets by their keys.
"""

from __future__ import annotations

from dataclasses import dataclass

from praetorium.parse import BLOCK_ID, LIST_ITEM, Note
from praetorium.schema import Schema, folder_matches


@dataclass(frozen=True)
class Violation:
    code: str  # unknown-type, folder, missing-prop, prop-value, summary-length, heading-order, bullet-start, ...
    key: str  # what identifies this instance across edits (a bullet's text, a heading's name, ...)
    message: str  # how to fix it


def folder_of(path: str) -> str:
    return path.rsplit("/", 1)[0] if "/" in path else ""


def check_note(note: Note, schema: Schema, *, drafts_ok: bool = False) -> list[Violation]:
    found: list[Violation] = []
    note_type = note.prop("type")
    if note_type and schema.types and note_type not in schema.types:
        found.append(
            Violation(
                "unknown-type",
                note_type,
                f"Unknown type '{note_type}'. Known types: {', '.join(sorted(schema.types))}.",
            )
        )
    folders = schema.folders_for(note_type)
    folder = folder_of(note.path)
    in_drafts = drafts_ok and (folder == schema.drafts_folder or folder.startswith(schema.drafts_folder + "/"))
    if note_type and folders and not in_drafts and not any(folder_matches(folder, f) for f in folders):
        shown = ", ".join(f or "(vault root)" for f in folders)
        found.append(
            Violation("folder", folder, f"A '{note_type}' note belongs in {shown}, not '{folder or '(vault root)'}'.")
        )
    summary = note.prop("summary") or ""
    if len(summary) > schema.summary_max_chars:
        found.append(
            Violation(
                "summary-length",
                "summary",
                f"The summary has {len(summary)} characters; the limit is {schema.summary_max_chars}.",
            )
        )
    found += _props(note, schema, in_drafts)
    found += _heading_order(note, schema)
    found += _bullets(note, schema)
    return found


def _blank(value: object) -> bool:
    if isinstance(value, list):
        return not any(str(v).strip() for v in value)
    return not str(value or "").strip()


def _props(note: Note, schema: Schema, in_drafts: bool) -> list[Violation]:
    """The type's required properties (a draft of a type whose body isn't fixed may leave them out), then its rules
    for the values present."""
    note_type = note.prop("type")
    # a draft may be created without them, unless its type fixes its body: it could never get them (audit 3i M3)
    exempt = in_drafts and not schema.fixed_body(note_type)
    missing = [] if exempt else [k for k in schema.required_props(note_type) if _blank(note.fm.get(k))]
    found = [
        Violation("missing-prop", key, f"A '{note_type}' note needs a '{key}' property (--prop {key}=...).")
        for key in missing
    ]
    for key, rule in schema.prop_rules(note_type).items():
        value = note.fm.get(key)
        if _blank(value):
            continue
        accepted = rule.problem(value)
        if accepted is not None:
            found.append(
                Violation(
                    "prop-value",
                    f"{key}={value}",  # a different bad value is a new violation
                    f"Property '{key}' of a '{note_type}' note must be {accepted}, not {value!r}.",
                )
            )
    return found


def _heading_order(note: Note, schema: Schema) -> list[Violation]:
    fixed = [h.lower() for h in schema.headings_for(note.prop("type"))]
    present = [s.heading.lower() for s in note.sections if s.level == 2 and s.heading.lower() in fixed]
    expected = sorted(present, key=fixed.index)
    if present == expected:
        return []
    order = ", ".join(schema.headings_for(note.prop("type")))
    return [Violation("heading-order", "|".join(present), f"Fixed headings must keep their order: {order}.")]


def _bullets(note: Note, schema: Schema) -> list[Violation]:
    if not schema.dated_bullets(note.prop("type")):
        return []
    found = []
    for block in note.blocks:
        if block.kind != "bullet":
            continue
        first = block.text.split("\n")[0]
        text = BLOCK_ID.sub("", LIST_ITEM.sub("", first, count=1))  # an ID is no word: adding one breaks no rule
        if not schema.bullet_pattern.match(text):
            found.append(
                Violation(
                    "bullet-start",
                    text,
                    f"Bullet on line {block.start + 1} must start with a date or task ID: '{text[:60]}'.",
                )
            )
        words = len(text.split())
        if words > schema.max_words and schema.superseded_marker not in text:  # superseding lengthens a bullet
            found.append(
                Violation(
                    "bullet-length",
                    text,
                    f"Bullet on line {block.start + 1} has {words} words; the limit is {schema.max_words}.",
                )
            )
    return found


def new_violations(before: list[Violation], after: list[Violation]) -> list[Violation]:
    old = {(v.code, v.key) for v in before}
    return [v for v in after if (v.code, v.key) not in old]
