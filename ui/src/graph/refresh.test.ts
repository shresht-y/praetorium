import { describe, expect, test } from "vitest";
import type { VaultGraph } from "../api.ts";
import type { VaultEvent } from "../event.ts";
import { buildGraph, positionsOf } from "./model.ts";
import {
  followPick,
  GRAPH_KINDS,
  latestChange,
  mergeGraph,
  pickOf,
  REFETCH_DEBOUNCE_MS,
  REFETCH_MAX_WAIT_MS,
  refetchDelay,
} from "./refresh.ts";

function event(seq: number, kind: string): VaultEvent {
  return { v: 1, seq, ts: "2026-12-09T00:00:00.000Z", agent: "moss", role: "dev", session: "s", kind, note: "A.md", section: null, detail: {} };
}

const note = (path: string, id: string | null, title: string, tags: string[] = []) =>
  ({ path, id, title, type: null, status: null, active: true, tokens: 10, updated: null, tags, aliases: [] as string[] }) as const;

const BEFORE: VaultGraph = {
  nodes: [note("Home.md", "n-home", "Home"), note("Git.md", "n-git", "Git"), note("Old.md", null, "Old"), { path: null, target: "Someday" }],
  edges: [
    { src: "Home.md", dest: "Git.md", target: "Git", links: 1 },
    { src: "Home.md", dest: "Old.md", target: "Old", links: 1 },
    { src: "Git.md", dest: null, target: "Someday", links: 1 },
  ],
};

// Old.md deleted; Git renamed to Tools/Git.md (same id) and retitled; Linux.md new, linked from Home; a tag on Home
const AFTER: VaultGraph = {
  nodes: [
    note("Home.md", "n-home", "Home", ["moc"]),
    note("Tools/Git.md", "n-git", "Git, the tool"),
    note("Linux.md", "n-linux", "Linux"),
    { path: null, target: "Someday" },
  ],
  edges: [
    { src: "Home.md", dest: "Tools/Git.md", target: "Tools/Git", links: 1 },
    { src: "Home.md", dest: "Linux.md", target: "Linux", links: 2 },
    { src: "Tools/Git.md", dest: null, target: "Someday", links: 1 },
  ],
};

describe("the live graph keeping up with the vault", () => {
  test("writes, renames and outside changes ask for the graph again; reads, searches and leases don't", () => {
    for (const kind of ["append", "supersede", "set-props", "create", "draft", "write", "rename", "migration", "external_change"]) {
      expect(GRAPH_KINDS.has(kind)).toBe(true);
    }
    for (const kind of ["read", "search", "lease", "wait", "release", "neighbors", "refused", "sync"]) {
      expect(GRAPH_KINDS.has(kind)).toBe(false);
    }
    expect(latestChange([event(9, "read"), event(8, "lease"), event(7, "append"), event(3, "create")])).toBe(7);
    expect(latestChange([event(2, "read")])).toBe(0);
    expect(latestChange([])).toBe(0);
  });

  test("a fetch waits for the writes to pause, but never longer than the cap from the first", () => {
    const t = 1_000_000;
    expect(refetchDelay(t, t, t)).toBe(REFETCH_DEBOUNCE_MS); // one write: a pause after it
    expect(refetchDelay(t, t + 600, t + 600)).toBe(REFETCH_DEBOUNCE_MS); // another: the pause starts again
    // writes every half second: the cap from the first ends the wait
    const last = t + REFETCH_MAX_WAIT_MS - 200;
    expect(refetchDelay(t, last, last)).toBe(200);
    expect(refetchDelay(t, t, t + 5 * REFETCH_MAX_WAIT_MS)).toBe(0); // overdue: at once
  });

  test("a newer graph is merged in place: notes keep their places and the reader's pick, gone ones go, new ones join", () => {
    const { graph: live } = buildGraph(BEFORE, new Map());
    live.setNodeAttribute("Home.md", "selected", true);
    live.mergeNodeAttributes("Home.md", { x: 1, y: 2 });
    live.mergeNodeAttributes("Git.md", { x: 30, y: 40 });
    const gitBefore = live.getNodeAttributes("Git.md");
    const { graph: fresh, unplaced } = buildGraph(AFTER, positionsOf(live));
    expect(unplaced).toBe(1); // Linux; Git is placed by its id

    expect(mergeGraph(live, fresh)).toEqual({ added: 2, removed: 2 }); // + Tools/Git, Linux; - Git.md, Old.md
    expect(live.nodes().sort()).toEqual(["?Someday", "Home.md", "Linux.md", "Tools/Git.md"]);
    expect(live.getNodeAttributes("Home.md")).toMatchObject({ x: 1, y: 2, selected: true, tags: ["moc"], degree: 2 });
    expect(live.getNodeAttributes("Tools/Git.md")).toMatchObject({ x: 30, y: 40, label: "Git, the tool" }); // renamed: same place
    expect(gitBefore.label).toBe("Git");
    expect(live.edges().map((edge) => `${live.source(edge)}>${live.target(edge)}`).sort()).toEqual([
      "Home.md>Linux.md",
      "Home.md>Tools/Git.md",
      "Tools/Git.md>?Someday",
    ]);
    expect(live.getEdgeAttribute("Home.md", "Linux.md", "links")).toBe(2);

    // merging the same answer again changes nothing, and writes nothing: each write makes sigma redo a note or link,
    // and at thousands of notes that is a dropped frame for every refresh (increment 7)
    const written: string[] = [];
    for (const kind of ["nodeAttributesUpdated", "edgeAttributesUpdated", "nodeAdded", "edgeAdded"] as const) {
      live.on(kind, () => written.push(kind));
    }
    expect(mergeGraph(live, fresh)).toEqual({ added: 0, removed: 0 });
    expect(live.size).toBe(3);
    expect(written).toEqual([]);
  });

  test("Task 3h: a note that goes out of use with its status unchanged (the schema's active statuses changed) is dimmed", () => {
    const { graph: live } = buildGraph(BEFORE, new Map());
    const retired: VaultGraph = {
      ...BEFORE,
      nodes: BEFORE.nodes.map((n) => (n.path === "Git.md" ? { ...n, active: false } : n)),
    };
    const { graph: fresh } = buildGraph(retired, positionsOf(live));
    mergeGraph(live, fresh);
    expect(live.getNodeAttribute("Git.md", "active")).toBe(false);
    expect(live.getNodeAttribute("Home.md", "active")).toBe(true);
    expect(live.getNodeAttribute("?Someday", "active")).toBe(true); // an unresolved target is never out of use
  });

  test("a link's count follows the vault, and a note emptied of links keeps its place", () => {
    const { graph: live } = buildGraph(BEFORE, new Map());
    const oldPlace = { x: live.getNodeAttribute("Old.md", "x"), y: live.getNodeAttribute("Old.md", "y") };
    const unlinked: VaultGraph = { ...BEFORE, edges: BEFORE.edges.filter((edge) => edge.dest !== "Old.md") };
    mergeGraph(live, buildGraph(unlinked, positionsOf(live)).graph);
    expect(live.hasEdge("Home.md", "Old.md")).toBe(false);
    expect(live.getNodeAttributes("Old.md")).toMatchObject({ ...oldPlace, degree: 0 });
  });
});

describe("audit L4: the pick follows a rename", () => {
  const rename = (seq: number, from: string, to: string): VaultEvent => ({
    ...event(seq, "rename"),
    note: to,
    detail: { renamed_from: from },
  });
  test("by id, else through the rename events (newest first, as the stream keeps them), else it is gone", () => {
    const { graph: before } = buildGraph(BEFORE, new Map());
    const git = pickOf(before, "Git.md");
    const old = pickOf(before, "Old.md");
    expect(git).toEqual({ key: "Git.md", id: "n-git" });
    expect(old).toEqual({ key: "Old.md", id: null });
    expect(followPick(git, before, [])).toBe("Git.md");
    const { graph: after } = buildGraph(AFTER, new Map());
    expect(followPick(git, after, [])).toBe("Tools/Git.md"); // the same id
    expect(followPick(old, after, [])).toBeNull(); // deleted
    const moved: VaultGraph = { ...BEFORE, nodes: BEFORE.nodes.map((n) => (n.path === "Old.md" ? { ...n, path: "B.md" } : n)) };
    const { graph: renamed } = buildGraph(moved, new Map());
    // Old.md -> A.md -> B.md, two renames, newest first
    expect(followPick(old, renamed, [rename(2, "A.md", "B.md"), rename(1, "Old.md", "A.md")])).toBe("B.md");
    expect(followPick(null, renamed, [])).toBeNull();
    expect(followPick(old, null, [])).toBeNull();
  });
});
