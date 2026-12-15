// The command palette's registry (Task 3g): which commands apply where, how they are found, and the used ones.
import { describe, expect, test, vi } from "vitest";
import { DEFAULT_FILTERS } from "../activity/filters.ts";
import {
  type Actions,
  type Command,
  commandsFor,
  find,
  isPaletteKey,
  type PaletteContext,
  rememberUsed,
  SHOWN_MAX,
  USED_KEY,
  USED_MAX,
  usedCommands,
} from "./commands.ts";

const CTX: PaletteContext = {
  screen: "graph",
  note: null,
  agent: null,
  log: DEFAULT_FILTERS,
  notes: [
    { path: "Knowledge/SQLite.md", title: "SQLite", aliases: ["database"] },
    { path: "Home.md", title: "Home", aliases: [] },
  ],
  agents: ["Finch", "scout"],
};
const ids = (ctx: Partial<PaletteContext>) =>
  commandsFor({ ...CTX, ...ctx }).map((c) => c.id);

function actions(): Actions & { calls: string[] } {
  const calls: string[] = [];
  const record =
    (name: string) =>
    (...args: unknown[]) => {
      calls.push(`${name} ${args.map(String).join(" ")}`.trim());
    };
  return {
    calls,
    select: record("select"),
    openNote: record("openNote"),
    openAgent: record("openAgent"),
    showInGraph: record("showInGraph"),
    go: record("go"),
    showLeases: record("showLeases"),
  };
}

describe("which commands apply now", () => {
  test("every available screen but the current one; the inbox never (Phase 4)", () => {
    expect(
      ids({ screen: "graph" }).filter((id) => id.startsWith("screen:")),
    ).toEqual([
      "screen:search",
      "screen:notes",
      "screen:agents",
      "screen:activity",
    ]);
    expect(ids({ screen: "activity" })).toContain("screen:graph");
    expect(ids({ screen: "activity" })).not.toContain("screen:activity");
  });

  test("the edit locks dialog always; a command per note and per agent, but not the one already open", () => {
    expect(ids({})).toContain("leases");
    expect(ids({})).toEqual(
      expect.arrayContaining([
        "note:Knowledge/SQLite.md",
        "note:Home.md",
        "agent:finch",
        "agent:scout",
      ]),
    );
    expect(ids({ screen: "notes", note: "Home.md" })).not.toContain(
      "note:Home.md",
    );
    expect(ids({ screen: "agents", agent: "FINCH" })).not.toContain(
      "agent:finch",
    );
    expect(ids({ screen: "graph", note: "Home.md" })).toContain("note:Home.md"); // the Notes screen isn't showing it
  });

  test("a note open in Notes: show it in the graph, its activity", () => {
    const here = commandsFor({
      ...CTX,
      screen: "notes",
      note: "Knowledge/SQLite.md",
    }).filter((c) => c.group === "Here");
    expect(here.map((c) => c.title)).toEqual([
      "Show SQLite in the graph",
      "Activity on SQLite",
    ]);
    const act = actions();
    for (const command of here) command.run(act);
    expect(act.calls).toEqual([
      "showInGraph Knowledge/SQLite.md",
      "go /app/activity?note=Knowledge%2FSQLite.md&range=7d",
    ]);
    expect(
      ids({ screen: "graph", note: "Knowledge/SQLite.md" }).filter((id) =>
        id.startsWith("here:"),
      ),
    ).toEqual([]);
  });

  test("an agent's page: its activity, and back to all agents", () => {
    const here = commandsFor({
      ...CTX,
      screen: "agents",
      agent: "Finch",
    }).filter((c) => c.group === "Here");
    expect(here.map((c) => c.title)).toEqual([
      "Activity of Finch",
      "All agents",
    ]);
    const act = actions();
    for (const command of here) command.run(act);
    expect(act.calls).toEqual([
      "go /app/activity?agent=Finch&range=30d",
      "openAgent null",
    ]);
    expect(ids({ screen: "agents", agent: null })).not.toContain(
      "here:all-agents",
    );
  });

  test("the log filtered: clear its filters, keeping its time range", () => {
    expect(ids({ screen: "activity" })).not.toContain("here:clear-log");
    const log = { ...DEFAULT_FILTERS, agent: "Finch", range: "7d" as const };
    const clear = commandsFor({ ...CTX, screen: "activity", log }).find(
      (c) => c.id === "here:clear-log",
    );
    const act = actions();
    clear?.run(act);
    expect(act.calls).toEqual(["go /app/activity?range=7d"]);
    expect(ids({ screen: "graph", log })).not.toContain("here:clear-log"); // only on the log
  });

  test("screens, the leases dialog, notes and agents do what they say", () => {
    const act = actions();
    const all = commandsFor(CTX);
    for (const id of ["screen:notes", "leases", "note:Home.md", "agent:scout"])
      all.find((c) => c.id === id)?.run(act);
    expect(act.calls).toEqual([
      "select notes",
      "showLeases",
      "openNote Home.md",
      "openAgent scout",
    ]);
  });
});

const named = (title: string, id = title, keywords = ""): Command => ({
  id,
  title,
  group: "Notes",
  hint: "",
  keywords,
  run: () => undefined,
});

describe("finding commands", () => {
  test("nothing typed: the used ones first, newest first, then the rest in order", () => {
    const commands = [named("a"), named("b"), named("c"), named("d")];
    expect(
      find(commands, "", ["c", "gone", "a"]).map((f) => f.command.id),
    ).toEqual(["c", "a", "b", "d"]);
  });

  test("typing finds by the title, marked, and by the keywords more weakly", () => {
    const commands = [
      named("Go to Activity log"),
      named("SQLite", "s", "database Knowledge/SQLite.md"),
      named("Data flow"),
    ];
    const found = find(commands, "data", []);
    expect(found.map((f) => f.command.title)).toEqual(["Data flow", "SQLite"]);
    expect(found[0]?.marks).toEqual([0, 1, 2, 3]);
    expect(found[1]?.marks).toEqual([]); // matched an alias: nothing to mark in the title
    expect(find(commands, "act", []).map((f) => f.command.title)).toEqual([
      "Go to Activity log",
    ]);
    expect(find(commands, "zzz", [])).toEqual([]);
  });

  test("a command used lately wins a close race", () => {
    const commands = [named("Notes one", "one"), named("Notes two", "two")];
    expect(find(commands, "notes", []).map((f) => f.command.id)).toEqual([
      "one",
      "two",
    ]);
    expect(find(commands, "notes", ["two"]).map((f) => f.command.id)).toEqual([
      "two",
      "one",
    ]);
  });

  test(`at most ${String(SHOWN_MAX)} are listed`, () => {
    const many = Array.from({ length: SHOWN_MAX + 10 }, (_, i) =>
      named(`Note ${String(i)}`),
    );
    expect(find(many, "", [])).toHaveLength(SHOWN_MAX);
    expect(find(many, "note", [])).toHaveLength(SHOWN_MAX);
  });
});

describe("the commands used lately", () => {
  test("newest first, each once, the last 100 kept", () => {
    for (let i = 0; i < USED_MAX + 5; i += 1) rememberUsed(`c${String(i)}`);
    rememberUsed("c104");
    const used = usedCommands();
    expect(used).toHaveLength(USED_MAX);
    expect(used.slice(0, 2)).toEqual(["c104", "c103"]);
    expect(used.at(-1)).toBe("c5");
  });

  test("storage refused or not ours: none, and nothing breaks", () => {
    localStorage.setItem(USED_KEY, "{not json");
    expect(usedCommands()).toEqual([]);
    localStorage.setItem(USED_KEY, JSON.stringify({ a: 1 }));
    expect(usedCommands()).toEqual([]);
    const refuse = vi
      .spyOn(Storage.prototype, "setItem")
      .mockImplementation(() => {
        throw new Error("quota");
      });
    expect(() => {
      rememberUsed("x");
    }).not.toThrow();
    refuse.mockRestore();
  });
});

describe("the palette's shortcut", () => {
  const press = (fields: Partial<KeyboardEvent>) =>
    isPaletteKey({
      ctrlKey: false,
      metaKey: false,
      altKey: false,
      shiftKey: false,
      key: "",
      code: "",
      ...fields,
    });
  test("Ctrl+P or ⌘P; not with Shift or Alt; the key in P's place on a non-Latin layout", () => {
    expect(press({ ctrlKey: true, key: "p", code: "KeyP" })).toBe(true);
    expect(press({ metaKey: true, key: "P", code: "KeyP" })).toBe(true);
    expect(
      press({ ctrlKey: true, shiftKey: true, key: "P", code: "KeyP" }),
    ).toBe(false);
    expect(press({ ctrlKey: true, altKey: true, key: "p", code: "KeyP" })).toBe(
      false,
    );
    expect(press({ key: "p", code: "KeyP" })).toBe(false);
    expect(press({ ctrlKey: true, key: "з", code: "KeyP" })).toBe(true); // Russian: P's place
    expect(press({ ctrlKey: true, key: "l", code: "KeyP" })).toBe(false); // Dvorak: Ctrl+L stays the browser's
  });
});
