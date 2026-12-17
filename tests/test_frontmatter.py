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


# Values written over several lines, which the parser reads only up to the first line's end (live check, Task 3e):
# editing or removing one would rewrite its first line and leave the rest behind, so the frontmatter stops being YAML.
MULTI = {
    "a quoted string": 'summary: "Praetorium - an agent-first knowledge app\n  used by agents and people."\n',
    "a flow list": "aliases: [one, two,\n  three]\n",
    "a plain string": "summary: a plain value\n  that goes on\n",
    "a folded block": "summary: >\n  folded text\n  over lines\n",
    "a literal block": "summary: |\n  kept as written\n",
}


@pytest.mark.parametrize("form", MULTI)
def test_live_check_a_value_over_several_lines_is_refused_not_corrupted(form):
    text = f"---\ntype: knowledge\n{MULTI[form]}updated: 2026-01-01\n---\nbody\n"
    key = MULTI[form].split(":")[0]
    for value in ("One line now.", None):
        with pytest.raises(WriteRefused, match=f"'{key}' is written over several lines"):
            apply(text, {key: value})
    edited, _ = apply(text, {"type": "project", "updated": "2026-02-02"})  # other keys are still edited in place
    assert edited == text.replace("type: knowledge", "type: project").replace("2026-01-01", "2026-02-02")


def test_live_check_lines_after_a_value_that_are_not_part_of_it_are_no_refusal():
    text = "---\ntype: knowledge\nsummary: one line\n# a comment\n\nrelated:\n  - x\nupdated: 2026-01-01\n---\nbody\n"
    edited, _ = apply(text, {"summary": "Another line.", "related": ["y"]})
    assert edited == text.replace("summary: one line", "summary: Another line.").replace("  - x", "  - y")
