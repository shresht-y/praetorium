import { describe, expect, test } from "vitest";
import shared from "../../tests/fixtures/profiles/cases.json";
import {
  BADGE_COLORS,
  badgeColor,
  fileUrl,
  initials,
  isLight,
  type Named,
  profileFor,
  safeColor,
  touchesProfiles,
} from "./profiles.ts";
import { vaultEvent } from "./test/fakeEventSource.ts";

interface Case {
  agent: string;
  role: string;
  profile: string | null;
  by: "name" | "role" | null;
}

describe("which profile an agent has, as the engine says", () => {
  const profiles = shared.profiles as Named[];
  test.each(shared.cases as Case[])("$agent ($role): $profile by $by", ({ agent, role, profile, by }) => {
    const match = profileFor(profiles, agent, role);
    expect(match === null ? null : { profile: match.profile.name, by: match.by }).toEqual(
      profile === null ? null : { profile, by },
    );
  });

  test("L1: letter case is folded as the engine folds it (str.lower), not as casefold would", () => {
    const named: Named[] = [
      { name: "Straße", role: null },
      { name: "Finch", role: null },
    ];
    expect(profileFor(named, "STRAßE", null)?.profile.name).toBe("Straße");
    expect(profileFor(named, "STRASSE", null)).toBeNull();
    expect(profileFor(named, "ﬁnch", null)).toBeNull();
  });

  test("L6: a retired profile is found by its name but doesn't count for a role", () => {
    const named: Named[] = [
      { name: "Forge", role: "build" },
      { name: "Rook", role: "build", active: false },
    ];
    expect(profileFor(named, "build", "build")).toEqual({ profile: named[0], by: "role" });
    expect(profileFor(named, "rook", "build")).toEqual({ profile: named[1], by: "name" });
  });

  test("no profiles, no match", () => {
    expect(profileFor([], "Finch", "vault")).toBeNull();
  });
});

describe("badges", () => {
  test("initials: one word gives a letter, several the first and last", () => {
    expect(initials("Finch")).toBe("F");
    expect(initials("Moss Green")).toBe("MG");
    expect(initials("test_runner")).toBe("TR");
    expect(initials("a-b-c")).toBe("AC");
    expect(initials("  ")).toBe("?");
    expect(initials("élan vital")).toBe("ÉV");
  });

  test("a name's color is the same every time, in any letter case, and one of the badge tokens", () => {
    expect(badgeColor("Finch")).toBe(badgeColor("finch"));
    expect(badgeColor("Finch")).toMatch(/^var\(--color-badge-[0-7]\)$/);
    const used = new Set(["build", "plan", "research", "retro", "test", "vault", "verify", "guest"].map(badgeColor));
    expect(used.size).toBeGreaterThan(3); // the roles don't all land on one color
    expect(BADGE_COLORS).toBe(8);
  });

  test("only hex colors are used", () => {
    expect(safeColor("#f5a623")).toBe("#f5a623");
    expect(safeColor("#A0F")).toBe("#A0F");
    for (const bad of ["red", "#12345", "url(x)", "#fff;background:url(x)", "", null, undefined]) {
      expect(safeColor(bad)).toBeNull();
    }
  });

  test("letters are dark on a light color and light on a dark one", () => {
    expect(isLight("#f5a623")).toBe(true);
    expect(isLight("#fff")).toBe(true);
    expect(isLight("#1a237e")).toBe(false);
    expect(isLight("#000")).toBe(false);
  });
});

test("a vault path becomes a /files URL, each segment encoded", () => {
  expect(fileUrl("Agents/avatars/finch.png")).toBe("/files/Agents/avatars/finch.png");
  expect(fileUrl("Agents/avatars/Moss Green#1.png")).toBe("/files/Agents/avatars/Moss%20Green%231.png");
  expect(fileUrl("a/../b?.png")).toBe("/files/a/../b%3F.png"); // the engine refuses `..`; it isn't hidden here
});

test("L3: a version tag goes in the query, so a replaced image is a new URL", () => {
  expect(fileUrl("Agents/avatars/finch.png", "18f2-3e6")).toBe("/files/Agents/avatars/finch.png?v=18f2-3e6");
  expect(fileUrl("Agents/avatars/finch.png", null)).toBe("/files/Agents/avatars/finch.png");
});

describe("which events change the profiles", () => {
  const profiles = [{ path: "Team/Iris.md" }, { path: "Agents/Finch.md" }];
  test.each([
    ["append", "Agents/Finch.md", {}, true], // a known profile's body
    ["supersede", "Team/Iris.md", {}, true], // a profile outside Agents/
    ["set-props", "Agents/Finch.md", {}, true],
    ["external_change", "Agents/Finch.md", {}, true],
    ["create", "Team/Moss.md", { type: "agent" }, true],
    ["rename", "Knowledge/Anything.md", {}, true],
    // L2: a note anywhere can become a profile through its properties or its whole text, in or outside the engine
    ["set-props", "Team/Moss.md", { props: { type: "agent" } }, true],
    ["external_change", "Team/Moss.md", {}, true],
    ["write", "Team/Moss.md", {}, true],
    ["create", "Knowledge/New.md", { type: "knowledge" }, true],
    ["read", "Agents/Finch.md", {}, false],
    ["lease", "Agents/Finch.md", {}, false],
    ["append", "Knowledge/SQLite.md", {}, false],
    ["append", "Agents/Notes.md", {}, false], // a body change can't make a note a profile
  ])("%s on %s: %s", (kind, note, detail, expected) => {
    expect(touchesProfiles(vaultEvent(1, "ada", kind, { note, detail }), profiles)).toBe(expected);
  });

  test("an event about no note changes nothing", () => {
    expect(touchesProfiles(vaultEvent(1, "ada", "sync", { note: null }), profiles)).toBe(false);
  });
});
