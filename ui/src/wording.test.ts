import { describe, expect, test } from "vitest";
import eventsDoc from "../../docs/events.md?raw";
import { vaultEvent } from "./test/fakeEventSource.ts";
import { duration, KIND_NAMES, wording } from "./wording.ts";

/** The kinds docs/events.md lists, from its "Kinds" table: a row's first cell names one or more, in backticks. */
function documentedKinds(doc: string): string[] {
  const section = doc.split(/^## Kinds$/mu)[1]?.split(/^## /mu)[0] ?? "";
  const kinds: string[] = [];
  for (const line of section.split("\n")) {
    if (!line.startsWith("| `")) continue;
    const first = line.split("|")[1] ?? "";
    for (const match of first.matchAll(/`([^`]+)`/gu))
      if (match[1] !== undefined) kinds.push(match[1]);
  }
  return kinds;
}

const KINDS = documentedKinds(eventsDoc);

describe("L3", () => {
  test("an event of a kind named like a built-in of every object is titled by its kind", () => {
    expect(wording(vaultEvent(1, "Iris", "constructor")).title).toBe("constructor");
  });
});

describe("every documented kind has its words", () => {
  test("the docs table is read", () => {
    expect(KINDS.length).toBeGreaterThanOrEqual(20);
    expect(KINDS).toContain("external_change");
  });
  test.each(KINDS)("%s", (kind) => {
    expect(KIND_NAMES[kind]).toBeDefined();
    const words = wording(vaultEvent(1, "Finch", kind));
    expect(words.title).not.toBe(kind); // not the fallback for a kind this UI doesn't know
    expect(words.sentence).toMatch(/[.”)]$/u);
    expect(words.sentence).not.toMatch(/undefined|null|NaN| :| {2}/u); // missing detail reads as plain words
  });
  test("no words for a kind the docs don't list", () => {
    expect(Object.keys(KIND_NAMES).sort()).toEqual([...KINDS].sort());
  });
  test("the docs give each kind its words in the log", () => {
    for (const kind of KINDS) {
      const row = eventsDoc
        .split("\n")
        .find(
          (line) =>
            line.startsWith("| `") &&
            (line.split("|")[1] ?? "").includes(`\`${kind}\``),
        );
      expect(row, kind).toContain(KIND_NAMES[kind] ?? "?");
    }
  });
});

type Case = [string, Record<string, unknown>, string, string];

const CASES: Case[] = [
  [
    "search",
    { query: "wal mode", results: ["a.md", "b.md"] },
    "Searched",
    "Finch searched for “wal mode”: 2 results.",
  ],
  [
    "search",
    { query: "wal", results: ["a.md"], recall: true },
    "Recall searched",
    "Recall attached 1 bullet to Finch's message.",
  ],
  ["read", { tier: "summary" }, "Read", "Finch read the summary of SQLite."],
  ["read", {}, "Read", "Finch read SQLite."],
  [
    "append",
    { text: "2026-11-25: WAL needs a checkpoint." },
    "Bullet added",
    "Finch added “2026-11-25: WAL needs a checkpoint.” to SQLite.",
  ],
  [
    "supersede",
    { match: "WAL grows", text: "2026-11-25: it shrinks." },
    "Bullet superseded",
    "Finch marked “WAL grows” out of date in SQLite: now “2026-11-25: it shrinks.”",
  ],
  [
    "refused",
    { op: "append", reason: "bullet has no date", cause: "check" },
    "Write refused",
    "Finch's append on SQLite was refused: bullet has no date.",
  ],
  [
    "refused",
    { op: "write", cause: "lease" },
    "Write blocked",
    "Finch's write on SQLite was blocked by someone else's edit lock.",
  ],
  [
    "neighbors",
    { hops: 1, results: ["a", "b", "c"] },
    "Neighbors listed",
    "Finch listed the linked notes of SQLite: 3.",
  ],
  [
    "backlinks",
    { results: [] },
    "Backlinks listed",
    "Finch listed the notes linking here of SQLite: 0.",
  ],
  [
    "lease",
    { scope: "Knowledge/SQLite.md#Gotchas" },
    "Edit lock acquired",
    "Finch took the edit lock on Knowledge/SQLite.md#Gotchas.",
  ],
  [
    "lease",
    { scope: "S#G", renewed: true, limit: true },
    "Edit lock renewed",
    "Finch renewed the edit lock on S#G, capped by the 30-minute limit.",
  ],
  [
    "wait",
    { scope: "S", read: true },
    "Read queued",
    "Finch is waiting for SQLite while someone edits it.",
  ],
  [
    "wait",
    { scope: "S", read: true, waited: 20 },
    "Still waiting to read",
    "Finch has waited 20 seconds for SQLite.",
  ],
  [
    "wait",
    { scope: "S", read: true, waited: 9, outcome: "in" },
    "Read granted",
    "Finch resumed after 9 seconds.",
  ],
  [
    "wait",
    { scope: "S", read: true, outcome: "in" },
    "Read granted",
    "Finch went ahead on SQLite without waiting.",
  ],
  [
    "wait",
    { scope: "S", read: true, waited: 30, outcome: "timeout" },
    "Read wait timed out",
    "Finch gave up on SQLite after 30 seconds: the lock was still held.",
  ],
  [
    "wait",
    { scope: "S", queue_position: 1 },
    "Edit queued",
    "Finch is waiting for SQLite, next in line.",
  ],
  [
    "wait",
    { scope: "S", queue_position: 3, waited: 10 },
    "Still waiting to edit",
    "Finch has waited 10 seconds for SQLite, number 3 in line.",
  ],
  // the first event can carry `waited: 0.0` (the engine rounds after deciding to add it): it has only just queued
  [
    "wait",
    { scope: "S", queue_position: 1, waited: 0 },
    "Edit queued",
    "Finch is waiting for SQLite, next in line.",
  ],
  [
    "wait",
    { scope: "S", read: true, waited: 0.1 },
    "Read queued",
    "Finch is waiting for SQLite while someone edits it.",
  ],
  [
    "wait",
    { scope: "S", waited: 61, outcome: "in" },
    "Edit granted",
    "Finch resumed after 1 min 1 s.",
  ],
  [
    "wait",
    { scope: "S", waited: 4.2, outcome: "left" },
    "Edit wait abandoned",
    "Finch stopped waiting for SQLite after 4 seconds.",
  ],
  [
    "release",
    { scope: "S#G" },
    "Edit lock released",
    "Finch let go of the edit lock on S#G.",
  ],
  [
    "expire",
    { scope: "S#G" },
    "Edit lock expired",
    "Finch's edit lock on S#G ran out without a renewal.",
  ],
  [
    "expire",
    { scope: "S#G", limit: true },
    "Edit lock hit its limit",
    "Finch's edit lock on S#G ended at the 30-minute limit.",
  ],
  [
    "set-props",
    { props: { status: "active", updated: null } },
    "Properties set",
    "Finch set status, updated of SQLite.",
  ],
  [
    "create",
    { type: "knowledge" },
    "Note created",
    "Finch created SQLite (knowledge).",
  ],
  ["draft", {}, "Draft created", "Finch created SQLite."],
  ["write", { line: 12 }, "Revision saved", "Finch rewrote SQLite."],
  [
    "rename",
    { renamed_from: "Knowledge/Old.md", links: 2 },
    "Note renamed",
    "Finch moved Knowledge/Old.md to Knowledge/SQLite.md, changing 2 links.",
  ],
  [
    "rename",
    { renamed_from: "Knowledge/Old.md", links: 1, stopped_partway: true },
    "Rename stopped partway",
    "Finch moved Knowledge/Old.md to Knowledge/SQLite.md, changing 1 link; some links weren't rewritten.",
  ],
  [
    "migration",
    { migration: "block-ids", changes: 4 },
    "Note migrated",
    "SQLite was migrated (block-ids): 4 changes.",
  ],
  [
    "external_change",
    { source: "watcher" },
    "Changed outside",
    "SQLite was changed outside Praetorium (Obsidian, an editor, a script).",
  ],
  [
    "external_change",
    { source: "git" },
    "Changed by git",
    "A git pull changed SQLite.",
  ],
  [
    "external_change",
    { hash: null, deleted: true, source: "watcher" },
    "Deleted outside",
    "SQLite was deleted or moved outside Praetorium.",
  ],
  [
    "conflict",
    { source: "git", files: ["a.md", "b.md"] },
    "Sync conflict",
    "A pull conflicted in 2 files; git sync is halted until it is merged by hand.",
  ],
  [
    "sync",
    { action: "commit", outcome: "ok", commit: "3f9c0a1b2d4e", files: 3 },
    "Changes committed",
    "Committed 3 files as 3f9c0a1b2d4e.",
  ],
  [
    "sync",
    { action: "push", outcome: "ok", remote: "origin", branch: "main" },
    "Changes pushed",
    "Pushed to origin (main).",
  ],
  [
    "sync",
    { action: "pull", outcome: "ok", remote: "origin", notes: 1 },
    "Changes pulled",
    "Pulled 1 changed note from origin.",
  ],
  [
    "sync",
    { action: "resume", outcome: "ok", how: "merged" },
    "Sync resumed",
    "Git sync resumed (merged).",
  ],
  [
    "sync",
    { action: "push", outcome: "rejected", remote: "origin" },
    "Push rejected",
    "The remote origin refused the push.",
  ],
  [
    "sync",
    { action: "pull", outcome: "error", error: "no network" },
    "Git pull failed",
    "The pull failed: no network.",
  ],
];

describe("an event's words follow its detail", () => {
  test.each(CASES)("%s %j", (kind, detail, title, sentence) => {
    expect(wording(vaultEvent(1, "Finch", kind, { detail }))).toEqual({
      title,
      sentence,
    });
  });
  test("a section is part of the place", () => {
    const event = vaultEvent(1, "Iris", "write", { section: "Gotchas" });
    expect(wording(event).sentence).toBe("Iris rewrote SQLite › Gotchas.");
  });
  test("a vault-wide event names the vault", () => {
    expect(
      wording(vaultEvent(1, "Iris", "read", { note: null })).sentence,
    ).toBe("Iris read the vault.");
  });
  test("a long bullet is cut", () => {
    const words = wording(
      vaultEvent(1, "Iris", "append", { detail: { text: "x".repeat(200) } }),
    );
    expect(words.sentence).toContain(`“${"x".repeat(79)}…”`);
  });
  test("a kind from a newer engine is shown by its name", () => {
    expect(wording(vaultEvent(1, "Iris", "teleport"))).toEqual({
      title: "teleport",
      sentence: "Iris: teleport on SQLite.",
    });
  });
  test("detail of the wrong type is ignored, not shown", () => {
    const words = wording(
      vaultEvent(1, "Iris", "wait", {
        detail: { read: "yes", waited: "9", queue_position: "2" },
      }),
    );
    expect(words).toEqual({
      title: "Edit queued",
      sentence: "Iris is waiting for SQLite.",
    });
  });
});

test.each([
  [0, "under a second"],
  [0.4, "under a second"],
  [1, "1 second"],
  [9.4, "9 seconds"],
  [59.6, "1 min"],
  [60, "1 min"],
  [125, "2 min 5 s"],
])("duration(%s) is %s", (seconds, words) => {
  expect(duration(seconds)).toBe(words);
});
