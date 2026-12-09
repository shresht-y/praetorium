"""Agent profiles in `/agents`, and which vault files the engine may serve (Task 3b)."""

import json
import os
from pathlib import Path

import pytest

from praetorium.api import Api, profile_for
from praetorium.errors import WriteRefused
from praetorium.files import content_type, servable, version
from praetorium.identity import acting_as

SKIP = ["Templates", ".obsidian", ".praetorium", ".git", ".trash"]


def profile(vault: Path, name: str, folder: str = "Agents", **props: str) -> None:
    lines = ["---", "type: agent", *(f"{k}: {v}" for k, v in props.items()), "---", "## Summary", "", ""]
    (vault / folder).mkdir(parents=True, exist_ok=True)
    (vault / folder / f"{name}.md").write_text("\n".join(lines), encoding="utf-8")


def image(vault: Path, path: str) -> None:
    (vault / path).parent.mkdir(parents=True, exist_ok=True)
    (vault / path).write_bytes(b"\x89PNG\r\n\x1a\n")


def seen(api: Api, agent: str, role: str = "") -> None:
    with acting_as({"agent": agent, "role": role, "session": "s1"}):
        api.read("SQLite")


def by_name(payload: dict) -> dict[str, dict]:
    return {p["name"]: p for p in payload["profiles"]}


def test_profiles_give_checked_values(vault):
    image(vault, "Agents/avatars/finch.png")
    image(vault, "Agents/avatars/moss.webp")
    profile(
        vault,
        "Finch",
        role="vault",
        title="Vault maintainer",
        color="'#f5a623'",
        avatar="Agents/avatars/finch.png",
        reports_to='"[[Iris]]"',
        summary="Keeps notes current.",
        status="active",
    )
    profile(vault, "Iris", role="foreman", title="Fleet manager", color="#A0F", avatar='"[[nobody.png]]"')
    profile(vault, "Moss", role="research", avatar='"![[moss.webp|64]]"', reports_to="Knowledge/SQLite")
    with Api(vault) as api:
        got = by_name(api.agents())
    assert got["Finch"] == {
        "name": "Finch",
        "path": "Agents/Finch.md",
        "role": "vault",
        "title": "Vault maintainer",
        "summary": "Keeps notes current.",
        "status": "active",
        "active": True,
        "color": "#f5a623",
        "avatar": "Agents/avatars/finch.png",
        "avatar_version": version((vault / "Agents/avatars/finch.png").stat()),
        "reports_to": "Iris",
    }
    assert got["Iris"]["avatar_version"] is None
    assert got["Iris"]["color"] == "#A0F" and got["Iris"]["avatar"] is None  # no such file
    assert got["Iris"]["reports_to"] is None and got["Iris"]["summary"] is None
    assert got["Moss"]["avatar"] == "Agents/avatars/moss.webp"  # a wikilink found by name, size alias dropped
    assert got["Moss"]["reports_to"] is None  # a note, not a profile
    assert got["Moss"]["title"] is None and got["Moss"]["color"] is None


@pytest.mark.parametrize("color", ["red", "#12345", "#1234567", "#ggg", "url(x)", "#fff; x", "[[x]]"])
def test_a_color_that_isnt_hex_is_left_out(vault, color):
    profile(vault, "Finch", color=f'"{color}"')
    with Api(vault) as api:
        assert by_name(api.agents())["Finch"]["color"] is None


@pytest.mark.parametrize(
    ("avatar", "made"),
    [
        ("Agents/notes.pdf", "Agents/notes.pdf"),  # not an image type
        ("Templates/finch.png", "Templates/finch.png"),  # a skipped folder: the index doesn't list it
        (".praetorium/finch.png", ".praetorium/finch.png"),  # hidden
        ("Agents/Finch.md", None),  # a note
        ("https://example.com/finch.png", None),  # not a vault file
        ("../finch.png", None),  # outside the vault
    ],
)
def test_an_avatar_the_engine_wont_serve_is_left_out(vault, avatar, made):
    if made:
        image(vault, made)
    profile(vault, "Finch", avatar=f'"{avatar}"')
    with Api(vault) as api:
        assert by_name(api.agents())["Finch"]["avatar"] is None


def test_profiles_list_agents_not_seen_and_seen_agents_name_theirs(vault):
    profile(vault, "Finch", role="vault")
    profile(vault, "Luna", role="test")
    profile(vault, "George", role="test")
    with Api(vault) as api:
        seen(api, "finch", "build")  # the name wins over the role, in any letter case
        seen(api, "vault", "vault")  # today's legion: agents named after their roles
        seen(api, "test", "test")  # two testers: the role alone can't tell which
        seen(api, "Wren", "")
        payload = api.agents()
    profiles = {a["agent"]: (a["profile"], a["profile_by"]) for a in payload["agents"]}
    assert profiles == {
        "finch": ("Finch", "name"),
        "vault": ("Finch", "role"),
        "test": (None, None),
        "Wren": (None, None),
    }
    assert [p["name"] for p in payload["profiles"]] == ["Finch", "George", "Luna"]  # unseen ones too, by name


def test_no_profiles(vault):
    with Api(vault) as api:
        seen(api, "Finch", "vault")
        payload = api.agents()
    assert payload["profiles"] == [] and payload["agents"][0]["profile"] is None


def test_a_shared_name_finds_the_profile_in_the_agents_folder(vault):
    profile(vault, "Finch", folder="Archive", role="old")
    profile(vault, "finch", role="vault")
    with Api(vault) as api:
        payload = api.agents()
    assert [p["path"] for p in payload["profiles"]] == ["Agents/finch.md", "Archive/Finch.md"]
    assert profile_for(payload["profiles"], "FINCH", None) == ("finch", "name")


def test_profile_for_by_role_needs_one_profile():
    profiles = [
        {"name": "Finch", "role": "vault"},
        {"name": "Luna", "role": "Test"},
        {"name": "George", "role": "test"},
        {"name": "Iris", "role": None},
    ]
    assert profile_for(profiles, "x", "VAULT") == ("Finch", "role")
    assert profile_for(profiles, "x", "test") is None
    assert profile_for(profiles, "x", "") is None
    assert profile_for(profiles, "x", None) is None
    assert profile_for(profiles, "luna", "vault") == ("Luna", "name")


def test_a_profile_takes_plain_bullets_and_knowledge_still_needs_dated_ones(vault):
    """A profile's Responsibilities are standing duties, not dated lessons: the `agent` type sets
    `dated_bullets = false` (owner decision, 2026-12-08)."""
    duties = ["- Runs the vault loop.", "- Writes only through Praetorium."]
    body = "\n".join(["## Summary", "", "## Responsibilities", *duties, "", "## Notes", ""])
    with Api(vault) as api, acting_as({"agent": "builder", "role": "build", "session": "s1"}):
        api.create("agent", "Finch", props={"role": "vault", "summary": "Keeps the vault current."}, body=body)
        api.append("Finch", "Notes", "Escalates to the foreman.")
        with pytest.raises(WriteRefused, match="start"):
            api.append("SQLite", "Gotchas", "An undated gotcha.")
    text = (vault / "Agents" / "Finch.md").read_text(encoding="utf-8")
    assert "- Runs the vault loop." in text and "Escalates to the foreman." in text


def test_l1_letter_case_is_folded_as_javascript_folds_it():
    """`casefold()` matched `Straße` with `STRASSE` and `ﬁnch` with `finch`, which the UI's `toLowerCase()`
    doesn't, so the engine and the hub disagreed (audit 3b L1)."""
    profiles = [{"name": "Straße", "role": None}, {"name": "Finch", "role": None}]
    assert profile_for(profiles, "STRAßE", None) == ("Straße", "name")
    assert profile_for(profiles, "STRASSE", None) is None
    assert profile_for(profiles, "\ufb01nch", None) is None


def test_l3_a_replaced_avatar_gets_a_new_version(vault):
    """The UI puts `avatar_version` in the image's URL, so a picture replaced on disk is fetched again (audit 3b
    L3)."""
    image(vault, "Agents/avatars/finch.png")
    profile(vault, "Finch", avatar="Agents/avatars/finch.png")
    with Api(vault) as api:
        before = by_name(api.agents())["Finch"]["avatar_version"]
        (vault / "Agents/avatars/finch.png").write_bytes(b"\x89PNG\r\n\x1a\n a new picture")
        st = (vault / "Agents/avatars/finch.png").stat()
        os.utime(vault / "Agents/avatars/finch.png", ns=(st.st_atime_ns, st.st_mtime_ns + 1_000_000_000))
        after = by_name(api.agents())["Finch"]["avatar_version"]
    assert before and after and before != after
    assert after == version((vault / "Agents/avatars/finch.png").stat())


def test_l5_agents_says_how_each_profile_was_found(vault):
    """A role match lends a profile to an agent of another name; the UI marks it (audit 3b L5)."""
    profile(vault, "Finch", role="vault")
    with Api(vault) as api:
        seen(api, "Finch", "vault")
        seen(api, "vault", "vault")
        seen(api, "guest", "")
        got = {a["agent"]: (a["profile"], a["profile_by"]) for a in api.agents()["agents"]}
    assert got == {"Finch": ("Finch", "name"), "vault": ("Finch", "role"), "guest": (None, None)}


def test_l6_a_retired_profile_doesnt_count_for_a_role(vault):
    """A profile kept with a `status` that isn't active no longer makes its role ambiguous (audit 3b L6)."""
    profile(vault, "Forge", role="build", status="active")
    profile(vault, "Rook", folder="Archive", role="build", status="retired")
    profile(vault, "Wren", role="research")  # no status: active
    with Api(vault) as api:
        seen(api, "build", "build")
        seen(api, "rook", "build")
        payload = api.agents()
    assert {p["name"]: p["active"] for p in payload["profiles"]} == {"Forge": True, "Rook": False, "Wren": True}
    got = {a["agent"]: (a["profile"], a["profile_by"]) for a in payload["agents"]}
    assert got == {"build": ("Forge", "role"), "rook": ("Rook", "name")}


@pytest.mark.parametrize(
    "path",
    [
        "Agents/avatars/finch.png",
        "finch.PNG",
        "a/b/c.jpeg",
        "x.jpg",
        "x.gif",
        "x.webp",
        "x.avif",
        "Diagrams/flow.svg",
        "Agents/Templates.png",  # a file named like a skipped folder is fine
    ],
)
def test_servable_paths(path):
    assert servable(path, SKIP)


@pytest.mark.parametrize(
    "path",
    [
        "",
        "finch",
        ".png",
        "finch.png.",
        "finch.png ",
        "finch.md",
        "finch.pdf",
        "finch.html",
        "../finch.png",
        "Agents/../finch.png",
        "./finch.png",
        "Agents//finch.png",
        "/finch.png",
        "C:/finch.png",
        "C:finch.png",
        "Agents\\finch.png",
        "finch.png:stream",
        "finch.png\x00.png",
        "Agents/.hidden/finch.png",
        ".praetorium/finch.png",
        ".PRAETORIUM/finch.png",
        ".git/finch.png",
        "Templates/finch.png",
        "templates/finch.png",
        "Projects/Templates/finch.png",
    ],
)
def test_unservable_paths(path):
    assert not servable(path, SKIP)


def test_content_types():
    assert content_type("a/B.JPG") == "image/jpeg"
    assert content_type("x.svg") == "image/svg+xml"


PROFILE_CASES = json.loads((Path(__file__).parent / "fixtures" / "profiles" / "cases.json").read_text(encoding="utf-8"))


@pytest.mark.parametrize("case", PROFILE_CASES["cases"], ids=lambda c: f"{c['agent']}-{c['role']}")
def test_profile_matching_cases(case):
    """The cases the UI runs too (ui/src/profiles.test.ts): one matching rule on both sides."""
    want = (case["profile"], case["by"]) if case["profile"] else None
    assert profile_for(PROFILE_CASES["profiles"], case["agent"], case["role"]) == want
