import pytest

from praetorium import frontmatter
from praetorium.errors import WriteRefused
from praetorium.parse import parse_note, parse_value

NOTE = (
    "---\ntype: knowledge\naliases: [a, b]\nrelated:\n  - x\n  - y\n# a comment stays\nupdated: 2026-01-01\n---\nbody\n"
)


def apply(text, changes):
    note = parse_note("n.md", text)
    lines, first = frontmatter.edit(note, changes)
    return "".join(lines), first


@pytest.mark.parametrize(
    "value",
    ["plain", "2026-11-25", "a: b", "#tag", "[[Link]]", "", " padded ", "it's", 'say "hi"', "x #y", "-5", "end:"],
)
def test_scalars_round_trip(value):
    assert parse_value(frontmatter.format_value(value)) == value


@pytest.mark.parametrize("value", [["a", "b c"], ["[[Note]]", "x, y"], [], ["it's", 'q"q']])
def test_lists_round_trip(value):
    assert parse_value(frontmatter.format_value(value)) == value


def test_dates_stay_unquoted():
    assert frontmatter.format_value("2026-11-25") == "2026-11-25"


def test_edit_changes_only_its_lines():
    text, first = apply(NOTE, {"type": "project"})
    assert text == NOTE.replace("type: knowledge", "type: project") and first == 1


def test_block_lists_stay_block_lists_and_comments_survive():
    text, _ = apply(NOTE, {"related": ["x", "z w"]})
    assert "related:\n  - x\n  - z w\n# a comment stays\n" in text


def test_remove_and_append_keys():
    text, _ = apply(NOTE, {"related": None, "summary": "New: thing", "tags": ["p"]})
    assert "related" not in text and "  - x" not in text
    assert text.endswith('updated: 2026-01-01\nsummary: "New: thing"\ntags: [p]\n---\nbody\n')


def test_note_without_frontmatter_gets_one():
    text, first = apply("# Title\n", {"type": "moc"})
    assert text == "---\ntype: moc\n---\n# Title\n" and first == 1


def test_crlf_is_kept():
    text, _ = apply("---\r\ntype: a\r\n---\r\nx\r\n", {"type": "b", "new": "v"})
    assert text == "---\r\ntype: b\r\nnew: v\r\n---\r\nx\r\n"


@pytest.mark.parametrize(
    "key, value, message",
    [
        ("bad key", "x", "valid property name"),
        ("k", "two\nlines", "one line"),
    ],
)
def test_refusals(key, value, message):
    with pytest.raises(WriteRefused, match=message):
        apply(NOTE, {key: value})
