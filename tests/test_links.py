import pytest

from praetorium.links import Resolver
from praetorium.parse import parse_note

NOTE = """---
related: ["[[Alpha]]", "[[Beta|b]]"]
tags: [x]
---
# Title #inline-tag

See [[Alpha#Setup|the setup]] and ![[diagram.png]] and [[Gamma#^b-12]].
A [markdown link](Folder/Delta%20Note.md#Usage) and [web](https://example.com/#nope) and [[#Local heading]].
Code `[[NotALink]] #not-a-tag` stays out. A table cell [[Epsilon\\|alias]] and #nested/tag and #2024 (not a tag).

```python
x = "[[AlsoNotALink]]"  # #nor-this
```

> [!warning]- Careful
> body
"""


def test_link_kinds_positions_and_subpaths():
    note = parse_note("Notes/Source.md", NOTE)
    got = [(ln.kind, ln.target, ln.heading, ln.block, ln.alias, ln.embed) for ln in note.link_refs]
    assert got == [
        ("fm", "Alpha", None, None, None, False),
        ("fm", "Beta", None, None, "b", False),
        ("wiki", "Alpha", "Setup", None, "the setup", False),
        ("wiki", "diagram.png", None, None, None, True),
        ("wiki", "Gamma", None, "b-12", None, False),
        ("md", "Folder/Delta Note.md", "Usage", None, "markdown link", False),
        ("wiki", "", "Local heading", None, None, False),
        ("wiki", "Epsilon", None, None, "alias", False),
    ]
    first_body = note.link_refs[2]
    line = note.lines[first_body.line]
    assert line[first_body.start : first_body.end] == "[[Alpha#Setup|the setup]]"
    assert note.links == ["Alpha", "Beta", "diagram.png", "Gamma", "Folder/Delta Note.md", "Epsilon"]


def test_tags_callouts_fences():
    note = parse_note("Notes/Source.md", NOTE)
    assert note.tags == ["x", "inline-tag", "nested/tag"]
    assert [(c.type, c.fold) for c in note.callouts] == [("warning", "-")]
    assert [(f.lang, note.lines[f.start].startswith("```")) for f in note.fences] == [("python", True)]
    assert note.fences[0].end - note.fences[0].start == 3


@pytest.fixture
def resolver():
    return Resolver(
        [
            "Home.md",
            "Knowledge/SQLite.md",
            "Projects/SQLite.md",
            "Projects/app/SQLite.md",
            "Projects/app/Notes.md",
            "Projects/app/sub/Deep.md",
            "Archive/Deep.md",
            "Attachments/diagram.png",
            "Folder/Delta Note.md",
        ]
    )


# Expected results are what Obsidian 1.15.1 answered for the same files (tests/test_obsidian.py, audit 2a M9).
@pytest.mark.parametrize(
    "target, source, expected",
    [
        ("Home", "Projects/app/Notes.md", "Home.md"),  # unique basename
        ("home", "Knowledge/SQLite.md", "Home.md"),  # case-insensitive
        ("Knowledge/SQLite", "Home.md", "Knowledge/SQLite.md"),  # path from the vault root
        ("Knowledge/SQLite.md", "Home.md", "Knowledge/SQLite.md"),  # with the extension
        ("SQLite", "Projects/app/Notes.md", "Projects/app/SQLite.md"),  # same folder wins
        ("SQLite", "Projects/Other.md", "Projects/SQLite.md"),  # same folder wins
        ("SQLite", "Home.md", "Projects/SQLite.md"),  # then the shortest path, then a-z
        ("app/SQLite", "Home.md", "Projects/app/SQLite.md"),  # a path suffix
        ("./Notes", "Projects/app/SQLite.md", "Projects/app/Notes.md"),  # relative to the source
        ("../SQLite", "Projects/app/Notes.md", "Projects/SQLite.md"),
        ("sub/Deep", "Projects/app/Notes.md", "Projects/app/sub/Deep.md"),  # relative without ./
        ("Deep", "Home.md", "Archive/Deep.md"),  # shortest path
        ("diagram.png", "Home.md", "Attachments/diagram.png"),  # attachments resolve too
        ("Folder/Delta Note.md", "Home.md", "Folder/Delta Note.md"),
        ("", "Projects/app/Notes.md", "Projects/app/Notes.md"),  # [[#heading]] is the note itself
        ("Missing", "Home.md", None),
        ("./Missing", "Home.md", None),
        ("../../Outside", "Projects/app/Notes.md", None),
    ],
)
def test_resolution(resolver, target, source, expected):
    assert resolver.resolve(target, source) == expected
