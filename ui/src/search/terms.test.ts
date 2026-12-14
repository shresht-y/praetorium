// The search screen's filter menus write grammar terms into the query (Task 3f).
import { describe, expect, test } from "vitest";
import { filterTerm, filterValue, matchHeadline, matchSentence, reposOf, setFilter, topLevelTokens } from "./terms.ts";

describe("query terms", () => {
  test("top-level tokens keep groups, quotes, brackets and scopes whole", () => {
    expect(topLevelTokens('wal "busy timeout" (a OR b) line:(x y) [aliases:Two words] -repo:x').map((t) => t.text)).toEqual([
      "wal",
      '"busy timeout"',
      "(a OR b)",
      "line:(x y)",
      "[aliases:Two words]",
      "-repo:x",
    ]);
  });

  test("a menu reads its term's value: the last top-level one, quotes taken off", () => {
    expect(filterValue("sqlite repo:invoice-cli", "repo")).toBe("invoice-cli");
    expect(filterValue('sqlite path:"20-Reference/Old trick"', "path")).toBe("20-Reference/Old trick");
    expect(filterValue("STATUS:superseded wal", "status")).toBe("superseded");
    expect(filterValue("repo:a repo:b", "repo")).toBe("b");
    // terms inside the query's logic aren't the menu's
    expect(filterValue("-repo:x wal", "repo")).toBeNull();
    expect(filterValue("(repo:x OR repo:y)", "repo")).toBeNull();
    expect(filterValue("[repo:x]", "repo")).toBeNull();
    expect(filterValue("repo:", "repo")).toBeNull();
  });

  test("setting a term replaces the menu's terms, keeps the rest as written, and quotes a value with spaces", () => {
    expect(setFilter("sqlite", "repo", "invoice-cli")).toBe("sqlite repo:invoice-cli");
    expect(setFilter("sqlite repo:weather-app wal", "repo", "invoice-cli")).toBe("sqlite wal repo:invoice-cli");
    expect(setFilter("sqlite repo:weather-app wal", "repo", null)).toBe("sqlite wal");
    expect(setFilter("", "status", "superseded")).toBe("status:superseded");
    expect(setFilter("x", "path", "20-Reference/Old trick")).toBe('x path:"20-Reference/Old trick"');
    expect(setFilter("-repo:x (repo:y OR z) repo:w", "repo", null)).toBe("-repo:x (repo:y OR z)");
    expect(filterTerm("tag", "area/storage")).toBe("tag:area/storage");
  });

  test("audit 3f L5: a regex with a space is one token, read as the engine reads it, and a menu never cuts it", () => {
    expect(topLevelTokens("/a repo:b/ lock").map((t) => t.text)).toEqual(["/a repo:b/", "lock"]);
    expect(topLevelTokens("-/x y/ (/p q/ r)").map((t) => t.text)).toEqual(["-/x y/", "(/p q/ r)"]);
    expect(topLevelTokens("/etc/hosts file").map((t) => t.text)).toEqual(["/etc/hosts", "file"]); // a path, not a regex
    expect(topLevelTokens("/a\\/ b/ c").map((t) => t.text)).toEqual(["/a\\/ b/", "c"]); // an escaped slash
    expect(filterValue("/a repo:b/ lock", "repo")).toBeNull();
    expect(setFilter("/a repo:b/ lock", "repo", "x")).toBe("/a repo:b/ lock repo:x");
  });

  test("a repo is a note or folder under Projects/", () => {
    expect(reposOf(["Projects/weather-app.md", "Projects/invoice-cli/Notes.md", "Knowledge/Git.md", "Projects/invoice-cli.md"])).toEqual([
      "invoice-cli",
      "weather-app",
    ]);
  });

  test("a result's reason: its strongest field and words, how many more, and every reason in words", () => {
    const match = [
      { field: "exact_alias" as const, words: ["ErrDuplicateEvent"] },
      { field: "body" as const, words: ["delivery"] },
    ];
    expect(matchHeadline(match)).toEqual({ label: "Exact alias match", words: ["ErrDuplicateEvent"], more: 1 });
    expect(matchSentence(match)).toBe("Exact alias match: ErrDuplicateEvent; Text match: delivery");
    expect(matchHeadline([])).toBeNull();
    expect(matchSentence([{ field: "filter", words: [] }])).toBe("Filter match");
  });
});
