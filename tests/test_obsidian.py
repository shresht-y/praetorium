"""Praetorium against what Obsidian itself does (audit 2a, M9). Obsidian's answers were recorded by
tools/obsidian_probe/probe.py in tests/fixtures/obsidian/m9-obsidian.json, for the inputs in m9-cases.json:
`getFirstLinkpathDest` for each link case, and the files and resolved links after `fileManager.renameFile` in each
rename scenario."""

import json
from pathlib import Path

import pytest

from praetorium.links import Resolver
from praetorium.names import SharedName, same_name
from praetorium.schema import load_schema
from praetorium.store import Store

FIXTURES = Path(__file__).parent / "fixtures" / "obsidian"
CASES = json.loads((FIXTURES / "m9-cases.json").read_text(encoding="utf-8"))
OBSIDIAN = json.loads((FIXTURES / "m9-obsidian.json").read_text(encoding="utf-8"))

# Where a rename writes a different link than Obsidian does, on purpose. Each link still reaches the same note.
DIFFERENCES = {
    ("every kind of link", "Knowledge/Links.md"): (
        "Obsidian rewrites the frontmatter list `related: [...]` as a block list and shortens a markdown link "
        "written from the vault root to `Web%20app.md`; Praetorium changes only the link target and keeps its form"
    ),
    ("every kind of link", "Knowledge/SQLite.md"): (
        "Obsidian doesn't see this note's frontmatter links at all (the list holds an alias, `[[Home|the "
        'catalog]]`), so it leaves `related: ["[[demo-app]]", ...]` pointing at the old name; Praetorium fixes it'
    ),
    ("relative links inside the moved note", "Knowledge/Sub/Deep.md"): (
        "Obsidian rewrites `[up](../Home.md)` as `[up](Home.md)`; Praetorium keeps the link relative: `../../Home.md`"
    ),
    ("a link by path to a note moved to another folder", "Ref.md"): (
        "Obsidian shortens `[p](Projects/demo-app.md)` to `[p](demo-app.md)`; Praetorium keeps the vault-root form"
    ),
}


def test_the_recorded_answers_cover_every_case():
    assert [c[:2] for c in OBSIDIAN["resolution"]] == CASES["cases"]
    assert [s["name"] for s in OBSIDIAN["scenarios"]] == [s["name"] for s in CASES["scenarios"]]


@pytest.mark.parametrize(("target", "source", "expected"), OBSIDIAN["resolution"])
def test_links_resolve_as_in_obsidian(target, source, expected):
    assert Resolver(CASES["files"]).resolve(target, source) == expected


def rename(tmp_path: Path, scenario: dict) -> tuple[dict[str, str], set[tuple[str, str]], set[tuple[str, str]]]:
    """Play a scenario through Praetorium: the notes' texts after, and the (source, destination) pairs of every
    resolved link, and of those in frontmatter."""
    vault = tmp_path / "vault"
    for path, text in scenario["files"].items():
        (vault / path).parent.mkdir(parents=True, exist_ok=True)
        (vault / path).write_text(text, encoding="utf-8", newline="")
    (vault / ".praetorium").mkdir()
    (vault / ".praetorium" / "schema.toml").write_text("[types]\n", encoding="utf-8")  # links only, no folder rules
    store = Store(vault, load_schema(vault))
    try:
        old, new = scenario["rename"]
        try:
            store.rename(old, new)  # the default path, for the scenarios that share no name (audit 2g, L5)
        except SharedName:
            new_path = new if new.lower().endswith(".md") else f"{new}.md"
            assert same_name(store.index.file_paths(), new_path, moving=store.index.resolve(old))
            store.rename(old, new, shared_name=True)  # the ones that share a name on purpose
        store.index.refresh()
        links = [ln for ln in store.index.all_links() if ln.dest is not None and ln.dest != ln.src]
    finally:
        store.index.close()
    texts = {p.relative_to(vault).as_posix(): p.read_text(encoding="utf-8") for p in vault.rglob("*.md")}
    texts = {p: t for p, t in texts.items() if not p.startswith(".praetorium/")}
    return texts, {(ln.src, ln.dest) for ln in links}, {(ln.src, ln.dest) for ln in links if ln.kind == "fm"}


@pytest.mark.parametrize("index", range(len(CASES["scenarios"])), ids=[s["name"] for s in CASES["scenarios"]])
def test_renames_reach_the_same_notes_as_in_obsidian(tmp_path, index):
    scenario, recorded = CASES["scenarios"][index], OBSIDIAN["scenarios"][index]
    texts, pairs, frontmatter = rename(tmp_path, scenario)
    assert set(texts) == set(recorded["texts"])
    theirs = {(src, dest) for src, dests in recorded["after"].items() for dest in dests if dest != src}
    assert theirs <= pairs  # every link Obsidian resolves, Praetorium resolves to the same note
    assert pairs - theirs <= frontmatter  # beyond those, only frontmatter links Obsidian didn't parse
    differ = {(scenario["name"], p) for p in texts if texts[p] != recorded["texts"][p]}
    assert differ == {key for key in DIFFERENCES if key[0] == scenario["name"]}
