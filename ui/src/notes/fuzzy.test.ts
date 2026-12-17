import { describe, expect, test } from "vitest";
import { openNote, resetCurrentNote } from "./current.ts";
import { type Candidate, fuzzyMatch, switcherHits } from "./fuzzy.ts";
import { RECENT_KEY, RECENT_MAX, recentNotes, rememberOpened } from "./recent.ts";

const note = (path: string, extra: Partial<Candidate> = {}): Candidate => ({
  path,
  title: path.replace(/^.*\//u, "").replace(/\.md$/u, ""),
  aliases: [],
  updated: null,
  ...extra,
});

describe("fuzzy matching", () => {
  test("the letters in order, not necessarily together; or no match", () => {
    expect(fuzzyMatch("sqlt", "SQLite")?.marks).toEqual([0, 1, 2, 4]);
    expect(fuzzyMatch("tls", "SQLite")).toBeNull(); // out of order
    expect(fuzzyMatch("z", "SQLite")).toBeNull();
    expect(fuzzyMatch("", "SQLite")).toEqual({ score: 0, marks: [] });
    expect(fuzzyMatch("retry back", "Retry backoff")?.marks).toEqual([0, 1, 2, 3, 4, 6, 7, 8, 9]); // spaces ignored
  });

  test("a word's first letters count most: 'ga' finds GitHub Actions' G and A", () => {
    expect(fuzzyMatch("ga", "GitHub Actions")?.marks).toEqual([0, 7]);
    expect(fuzzyMatch("hub", "GitHub")?.marks).toEqual([3, 4, 5]); // camelCase: Hub starts a word
    const together = fuzzyMatch("git", "Git");
    const apart = fuzzyMatch("git", "Good ideas today");
    expect(together?.score).toBeGreaterThan(apart?.score ?? Number.POSITIVE_INFINITY);
  });

  test("a later start can be the better one", () => {
    // the first p is in "Deep", but "Patterns" holds the whole word
    expect(fuzzyMatch("pat", "Deep/Patterns")?.marks).toEqual([5, 6, 7]);
  });
});

describe("the switcher's list", () => {
  const notes = [
    note("Knowledge/SQLite.md", { aliases: ["sqlite3", "database"], updated: "2026-11-20" }),
    note("Knowledge/Git.md", { updated: "2026-12-01" }),
    note("Knowledge/GitHub Actions.md", { updated: "2026-10-01" }),
    note("Projects/weather-app.md", { updated: null }),
    note("Home.md", { updated: "2026-09-01" }),
  ];

  test("with nothing typed: the notes opened lately, newest first, then the rest, last updated first", () => {
    const hits = switcherHits("", notes, ["Home.md", "Projects/weather-app.md", "Gone.md"]);
    expect(hits.map((hit) => hit.path)).toEqual([
      "Home.md",
      "Projects/weather-app.md",
      "Knowledge/Git.md",
      "Knowledge/SQLite.md",
      "Knowledge/GitHub Actions.md",
    ]);
  });

  test("typed: the best match first, by title, then alias, then path", () => {
    expect(switcherHits("git", notes, []).map((hit) => hit.title)).toEqual(["Git", "GitHub Actions"]);
    // letters strewn across a path (Kno*w*ledge/G*i*t) are left out beside a good match, kept when there is none
    expect(switcherHits("wi", [...notes, note("Knowledge/Windows.md")], []).map((hit) => hit.title)).toEqual(["Windows"]);
    expect(switcherHits("wi", notes, []).map((hit) => hit.title)).toContain("Git");
    const [byAlias] = switcherHits("database", notes, []);
    expect(byAlias).toMatchObject({ path: "Knowledge/SQLite.md", field: "alias", alias: "database", text: "database" });
    const [byPath] = switcherHits("projects/weather", notes, []);
    expect(byPath).toMatchObject({ path: "Projects/weather-app.md", field: "path", text: "Projects/weather-app" });
    expect(switcherHits("nothing like it", notes, [])).toEqual([]);
  });

  test("live check: a title or alias typed whole comes first, ahead of longer titles holding the word", () => {
    const vault = [
      note("Projects/A/A - Decision index.md"),
      note("Projects/B/B - Decision index.md"),
      note("Home.md", { aliases: ["index"] }),
    ];
    expect(switcherHits("index", vault, []).map((hit) => hit.path)).toEqual([
      "Home.md",
      "Projects/A/A - Decision index.md",
      "Projects/B/B - Decision index.md",
    ]);
    expect(switcherHits("Home", vault, [])[0]?.path).toBe("Home.md");
  });

  test("among equal matches, the one opened lately first; and at most the limit", () => {
    const twins = [note("A/Same.md"), note("B/Same.md")];
    expect(switcherHits("same", twins, ["B/Same.md"]).map((hit) => hit.path)).toEqual(["B/Same.md", "A/Same.md"]);
    const many = Array.from({ length: 80 }, (_, i) => note(`N${String(i)}.md`));
    expect(switcherHits("n", many, [])).toHaveLength(50);
    expect(switcherHits("", many, [], 10)).toHaveLength(10);
  });
});

describe("the notes opened lately", () => {
  test("opening a note puts it first, once; the list keeps the last hundred", () => {
    resetCurrentNote();
    openNote("A.md");
    openNote("B.md");
    openNote("A.md");
    expect(recentNotes()).toEqual(["A.md", "B.md"]);
    for (let i = 0; i < RECENT_MAX + 5; i += 1) rememberOpened(`N${String(i)}.md`);
    const list = recentNotes();
    expect(list).toHaveLength(RECENT_MAX);
    expect(list[0]).toBe(`N${String(RECENT_MAX + 4)}.md`);
  });

  test("a note the URL names when the app starts counts as opened; one only remembered doesn't", () => {
    localStorage.setItem("praetorium.note.v1", "Remembered.md");
    history.replaceState(null, "", "/app/agents");
    resetCurrentNote();
    expect(recentNotes()).toEqual([]);
    history.replaceState(null, "", "/app/notes/Knowledge/SQLite.md");
    resetCurrentNote();
    expect(recentNotes()).toEqual(["Knowledge/SQLite.md"]);
  });

  test("what isn't a list of paths is no list", () => {
    localStorage.setItem(RECENT_KEY, "not json");
    expect(recentNotes()).toEqual([]);
    localStorage.setItem(RECENT_KEY, JSON.stringify({ a: 1 }));
    expect(recentNotes()).toEqual([]);
    localStorage.setItem(RECENT_KEY, JSON.stringify(["A.md", 3, null, "B.md"]));
    expect(recentNotes()).toEqual(["A.md", "B.md"]);
  });
});

describe("audit 3e: the switcher's ranking and marks", () => {
  test("audit 3e M4: a multi-word alias typed whole comes first, in any case or spacing", () => {
    const notes = [
      note("Home.md", { aliases: ["release notes"] }),
      note("Alpha - Release notes.md"),
      note("Beta - Release notes.md"),
    ];
    for (const typed of ["release notes", "Release Notes", "release  notes", " RELEASE notes "]) {
      expect(switcherHits(typed, notes, [])[0]).toMatchObject({ path: "Home.md", field: "alias", alias: "release notes" });
    }
  });

  test("audit 3e M4: a multi-word title typed with other spacing comes first", () => {
    const notes = [note("Retry backoff.md"), note("Retry backoff patterns.md"), note("Notes on retry backoff.md")];
    expect(switcherHits("retry  backoff", notes, [])[0]?.path).toBe("Retry backoff.md");
    expect(switcherHits("retrybackoff", notes, [])[0]?.path).toBe("Retry backoff.md");
  });

  test("audit 3e L8: letters after an emoji are marked where they are, in code points", () => {
    const found = fuzzyMatch("db", "🗄️ Database");
    const chars = Array.from("🗄️ Database");
    expect(found?.marks.map((i) => chars[i])).toEqual(["D", "b"]);
    const turkish = fuzzyMatch("is", "İstanbul");
    expect(turkish?.marks.map((i) => Array.from("İstanbul")[i])).toEqual(["İ", "s"]);
  });
});
