import { describe, expect, test } from "vitest";
import type { GraphNote, VaultGraph } from "../api.ts";
import { buildGraph, type VaultGraphModel } from "./model.ts";
import {
  applyView,
  DEFAULT_VIEW,
  facetsOf,
  folderOf,
  type GraphView,
  groupOf,
  isDefault,
  dayOf,
  isStale,
  twoWaysIfNone,
  loadView,
  matches,
  neighbourhood,
  parseQuery,
  saveView,
  VIEW_KEY,
  visibility,
} from "./view.ts";

function note(path: string, fields: Partial<GraphNote> = {}): GraphNote {
  return {
    path,
    id: null,
    title: path.replace(/^.*\//u, "").replace(/\.md$/u, ""),
    type: null,
    status: null,
    active: true,
    tokens: 10,
    updated: null,
    tags: [],
    aliases: [],
    ...fields,
  };
}

function link(src: string, dest: string | null, target = dest ?? "") {
  return { src, dest, target, links: 1 };
}

// Home → Git → SQLite → Deep; Home → weather-app; Lonely has no links; Git → ?Someday
const VAULT: VaultGraph = {
  nodes: [
    note("Home.md", { type: "moc", status: "active" }),
    note("Knowledge/Git.md", { type: "knowledge", status: "active", tags: ["git", "tools/vcs"], updated: "2026-11-18" }),
    note("Knowledge/SQLite.md", { type: "knowledge", status: "draft", tags: ["db"], updated: "2025-01-02" }),
    note("Knowledge/Deep/Deep.md", { type: "knowledge", status: "active" }),
    note("Projects/weather-app.md", { type: "project", status: "active", tags: ["app"] }),
    note("Lonely.md", { type: "knowledge", status: "archived" }),
    { path: null, target: "Someday" },
  ],
  edges: [
    link("Home.md", "Knowledge/Git.md"),
    link("Knowledge/Git.md", "Knowledge/SQLite.md"),
    link("Knowledge/SQLite.md", "Knowledge/Deep/Deep.md"),
    link("Home.md", "Projects/weather-app.md"),
    link("Projects/weather-app.md", "Knowledge/SQLite.md"),
    link("Knowledge/Git.md", null, "Someday"),
  ],
};

function graph(): VaultGraphModel {
  return buildGraph(VAULT, new Map()).graph;
}

function view(change: { filters?: Partial<GraphView["filters"]>; local?: Partial<GraphView["local"]> }): GraphView {
  return {
    ...DEFAULT_VIEW,
    filters: { ...DEFAULT_VIEW.filters, ...change.filters },
    local: { ...DEFAULT_VIEW.local, ...change.local },
  };
}

function shown(g: VaultGraphModel, v: GraphView, keep: string | null = null): string[] {
  const { hiddenNodes } = visibility(g, v, keep);
  return g.nodes().filter((key) => !hiddenNodes.has(key));
}

describe("filters", () => {
  test("the default view shows everything", () => {
    const g = graph();
    const v = visibility(g, DEFAULT_VIEW, null);
    expect(v.hiddenNodes.size).toBe(0);
    expect(v.hiddenEdges.size).toBe(0);
    expect([v.shownNotes, v.notes]).toEqual([6, 6]);
    expect(isDefault(DEFAULT_VIEW)).toBe(true);
  });

  test("type and status: only the picked values; unresolved targets follow the notes that link to them", () => {
    const g = graph();
    expect(shown(g, view({ filters: { types: ["knowledge"] } }))).toEqual([
      "Knowledge/Git.md",
      "Knowledge/SQLite.md",
      "Knowledge/Deep/Deep.md",
      "Lonely.md",
      "?Someday",
    ]);
    expect(shown(g, view({ filters: { types: ["project"] } }))).toEqual(["Projects/weather-app.md"]);
    expect(shown(g, view({ filters: { statuses: ["draft", "archived"] } }))).toEqual([
      "Knowledge/SQLite.md",
      "Lonely.md",
    ]);
  });

  test("folder: the folder and the folders below it; tag: the tag and its children", () => {
    const g = graph();
    expect(shown(g, view({ filters: { folder: "Knowledge", unresolved: false } }))).toEqual([
      "Knowledge/Git.md",
      "Knowledge/SQLite.md",
      "Knowledge/Deep/Deep.md",
    ]);
    expect(shown(g, view({ filters: { folder: "Knowledge/Deep" } }))).toEqual(["Knowledge/Deep/Deep.md"]);
    expect(shown(g, view({ filters: { tag: "tools", unresolved: false } }))).toEqual(["Knowledge/Git.md"]);
    expect(shown(g, view({ filters: { tag: "Tools/VCS", unresolved: false } }))).toEqual(["Knowledge/Git.md"]);
  });

  test("unresolved and orphans can be hidden; a hidden note's links go with it", () => {
    const g = graph();
    expect(shown(g, view({ filters: { unresolved: false } }))).not.toContain("?Someday");
    expect(shown(g, view({ filters: { orphans: false } }))).not.toContain("Lonely.md");
    const v = visibility(g, view({ filters: { types: ["knowledge"] } }), null);
    const hiddenLinks = [...v.hiddenEdges].map((e) => g.extremities(e).join(" → ")).sort();
    expect(hiddenLinks).toEqual([
      "Home.md → Knowledge/Git.md",
      "Home.md → Projects/weather-app.md",
      "Projects/weather-app.md → Knowledge/SQLite.md",
    ]);
  });

  test("the picked note always shows, whatever the filters say", () => {
    const g = graph();
    expect(shown(g, view({ filters: { types: ["project"] } }), "Home.md")).toEqual([
      "Home.md",
      "Projects/weather-app.md",
    ]);
  });

  test("facets: the types, statuses, folders (parents too) and tags the vault has", () => {
    expect(facetsOf(graph())).toEqual({
      types: ["knowledge", "moc", "project"],
      statuses: ["active", "archived", "draft"],
      folders: ["Knowledge", "Knowledge/Deep", "Projects"],
      tags: ["app", "db", "git", "tools/vcs"],
    });
    expect(folderOf("A.md")).toBe("");
    expect(folderOf("A/B/C.md")).toBe("A/B");
  });
});

describe("color groups", () => {
  const g = graph();
  const at = (key: string) => g.getNodeAttributes(key);

  test("a query: field:value terms and words, all must match; - negates; quotes keep spaces", () => {
    expect(parseQuery('type:knowledge -tag:#db "weather app" x:y')).toEqual([
      { field: "type", value: "knowledge", negate: false },
      { field: "tag", value: "db", negate: true },
      { field: null, value: "weather app", negate: false },
      { field: null, value: "x:y", negate: false },
    ]);
    expect(matches(at("Knowledge/Git.md"), parseQuery("type:knowledge -tag:db"))).toBe(true);
    expect(matches(at("Knowledge/SQLite.md"), parseQuery("type:knowledge -tag:db"))).toBe(false);
    expect(matches(at("Knowledge/Deep/Deep.md"), parseQuery("folder:knowledge"))).toBe(true); // below it, any case
    expect(matches(at("Knowledge/Git.md"), parseQuery("tag:tools"))).toBe(true); // a parent tag
    expect(matches(at("Projects/weather-app.md"), parseQuery("weather path:projects/"))).toBe(true);
    expect(matches(at("Home.md"), parseQuery(""))).toBe(false); // an empty group colors nothing
    expect(matches(at("?Someday"), parseQuery("someday"))).toBe(true);
  });

  test("ordered: the first group that matches colors a note", () => {
    const groups = [parseQuery("tag:git"), parseQuery("type:knowledge"), parseQuery("")];
    expect(groupOf(at("Knowledge/Git.md"), groups)).toBe(0);
    expect(groupOf(at("Knowledge/SQLite.md"), groups)).toBe(1);
    expect(groupOf(at("Home.md"), groups)).toBeNull();
  });
});

describe("local graph", () => {
  test("audit L8: neither way means both, whether set or loaded, so the pick never stands alone unexplained", () => {
    const g = graph();
    const neither = { ...DEFAULT_VIEW.local, on: true, outgoing: false, incoming: false };
    const both = { ...neither, outgoing: true, incoming: true };
    expect(twoWaysIfNone(neither)).toEqual(both);
    expect(neighbourhood(g, "Knowledge/Git.md", neither)).toEqual(neighbourhood(g, "Knowledge/Git.md", both));
    expect(visibility(g, view({ local: neither }), "Knowledge/Git.md").shownNotes).toBe(
      visibility(g, view({ local: both }), "Knowledge/Git.md").shownNotes,
    );
    localStorage.setItem(VIEW_KEY, JSON.stringify({ local: { on: true, outgoing: false, incoming: false } }));
    expect(loadView().local).toMatchObject({ outgoing: true, incoming: true });
  });

  test("hops, following outgoing links, incoming links, or both", () => {
    const g = graph();
    const local = { ...DEFAULT_VIEW.local, on: true };
    expect(Object.fromEntries(neighbourhood(g, "Knowledge/Git.md", local))).toEqual({
      "Knowledge/Git.md": 0,
      "Knowledge/SQLite.md": 1,
      "?Someday": 1,
      "Home.md": 1,
    });
    expect([...neighbourhood(g, "Knowledge/Git.md", { ...local, incoming: false, hops: 2 }).keys()].sort()).toEqual([
      "?Someday",
      "Knowledge/Deep/Deep.md",
      "Knowledge/Git.md",
      "Knowledge/SQLite.md",
    ]);
    expect([...neighbourhood(g, "Knowledge/SQLite.md", { ...local, outgoing: false }).keys()].sort()).toEqual([
      "Knowledge/Git.md",
      "Knowledge/SQLite.md",
      "Projects/weather-app.md",
    ]);
  });

  test("only around the picked note, and only with one picked; links between neighbours can be left out", () => {
    const g = graph();
    const local = view({ local: { on: true, hops: 1 } });
    expect(visibility(g, local, null).centre).toBeNull(); // nothing picked: the whole graph
    expect(shown(g, local, null)).toHaveLength(7);
    const around = visibility(g, local, "Knowledge/SQLite.md");
    expect(around.centre).toBe("Knowledge/SQLite.md");
    expect(shown(g, local, "Knowledge/SQLite.md").sort()).toEqual([
      "Knowledge/Deep/Deep.md",
      "Knowledge/Git.md",
      "Knowledge/SQLite.md",
      "Projects/weather-app.md",
    ]);
    // a link between two of SQLite's neighbours (both 1 hop away)
    g.addEdge("Projects/weather-app.md", "Knowledge/Git.md", { links: 1 });
    const links = (neighborLinks: boolean) => {
      const v = visibility(g, view({ local: { on: true, hops: 2, neighborLinks } }), "Knowledge/SQLite.md");
      return g
        .edges()
        .filter((e) => !v.hiddenEdges.has(e))
        .map((e) => g.extremities(e).join(" → "))
        .sort();
    };
    expect(links(true)).toContain("Projects/weather-app.md → Knowledge/Git.md");
    // without links between neighbours, only the links walked out from SQLite show (Home is 2 hops away two ways)
    expect(links(false)).toEqual([
      "Home.md → Knowledge/Git.md",
      "Home.md → Projects/weather-app.md",
      "Knowledge/Git.md → ?Someday",
      "Knowledge/Git.md → Knowledge/SQLite.md",
      "Knowledge/SQLite.md → Knowledge/Deep/Deep.md",
      "Projects/weather-app.md → Knowledge/SQLite.md",
    ]);
  });
});

describe("freshness", () => {
  test("a note not updated in 180 days is stale; one with no date or a bad one isn't judged", () => {
    const now = Date.parse("2026-12-09T12:00:00Z");
    expect(isStale("2026-11-18", now)).toBe(false);
    expect(isStale("2026-06-13", now)).toBe(false); // 179 days and a half
    expect(isStale("2026-06-12", now)).toBe(true); // 180 and a half
    expect(isStale("2025-01-02", now)).toBe(true);
    expect(isStale(null, now)).toBe(false);
    expect(isStale("someday", now)).toBe(false);
  });

  test("audit L6: only YYYY-MM-DD counts, with a time or not; other shapes are undated in every browser", () => {
    const now = Date.parse("2026-12-09T12:00:00Z");
    expect(isStale("2025-06-01T08:30:00Z", now)).toBe(true);
    expect(isStale("2025-06-01 08:30", now)).toBe(true);
    expect(dayOf("2025-06-01T23:59:59+05:00")).toBe(Date.UTC(2025, 5, 1)); // the day as written
    // Date.parse reads some of these in Chromium and not in Safari: none counts, so a phone and a desktop agree
    for (const shape of ["01/06/2025", "2025/06/01", "06.01.2025", "2025-6-1", "June 1, 2025", "2025-06", "20250601"]) {
      expect(dayOf(shape), shape).toBeNull();
      expect(isStale(shape, now), shape).toBe(false);
    }
    expect(dayOf("2025-02-30")).toBeNull(); // no such day: not rolled into March
    expect(dayOf("2025-13-01")).toBeNull();
    expect(dayOf("2024-02-29")).toBe(Date.UTC(2024, 1, 29));
  });
});

describe("applied to the model", () => {
  test("hidden, group (the group's color) and stale on the nodes, hidden on the links; unresolved never stale", () => {
    const g = graph();
    const now = Date.parse("2026-12-09T12:00:00Z");
    const v = view({ filters: { types: ["knowledge"] } });
    applyView(g, visibility(g, v, null), [{ query: "tag:db", color: 4 }, { query: "folder:Knowledge", color: 1 }], now);
    const a = (key: string) => {
      const { hidden, group, stale } = g.getNodeAttributes(key);
      return { hidden, group, stale };
    };
    expect(a("Home.md")).toEqual({ hidden: true, group: null, stale: false });
    expect(a("Knowledge/SQLite.md")).toEqual({ hidden: false, group: 4, stale: true });
    expect(a("Knowledge/Git.md")).toEqual({ hidden: false, group: 1, stale: false });
    expect(a("?Someday")).toEqual({ hidden: false, group: null, stale: false });
    expect(g.getEdgeAttribute("Home.md", "Knowledge/Git.md", "hidden")).toBe(true);
    expect(g.getEdgeAttribute("Knowledge/Git.md", "Knowledge/SQLite.md", "hidden") ?? false).toBe(false);

    // back to the plain graph: everything shows, uncolored; and applying it twice writes nothing. Never a bulk
    // update: sigma 4.0.6 throws on one that follows a merge's new node (applyView)
    applyView(g, visibility(g, DEFAULT_VIEW, null), [], now);
    const written: string[] = [];
    const kinds = [
      "nodeAttributesUpdated",
      "edgeAttributesUpdated",
      "eachNodeAttributesUpdated",
      "eachEdgeAttributesUpdated",
    ] as const;
    for (const kind of kinds) {
      g.on(kind, () => written.push(kind));
    }
    applyView(g, visibility(g, DEFAULT_VIEW, null), [], now);
    expect(written).toEqual([]);
    applyView(g, visibility(g, view({ filters: { orphans: false } }), null), [], now);
    expect(written).toEqual(["nodeAttributesUpdated"]); // Lonely, alone: no bulk update
    // audit L8: links are written one at a time too, a new one (as a merge adds) included
    applyView(g, visibility(g, DEFAULT_VIEW, null), [], now);
    g.addEdge("Knowledge/SQLite.md", "Home.md", { links: 1 });
    written.length = 0;
    applyView(g, visibility(g, v, null), [], now);
    expect(written).toContain("edgeAttributesUpdated");
    expect(written.filter((kind) => kind.startsWith("each"))).toEqual([]);
    expect(g.getEdgeAttribute("Knowledge/SQLite.md", "Home.md", "hidden")).toBe(true); // Home is hidden
    applyView(g, visibility(g, DEFAULT_VIEW, null), [], now);
    expect(a("Home.md")).toEqual({ hidden: false, group: null, stale: false });
    expect(g.getEdgeAttribute("Home.md", "Knowledge/Git.md", "hidden")).toBe(false);
  });
});

describe("kept in the browser", () => {
  test("saved and loaded; damaged or missing fields fall back one by one", () => {
    const v: GraphView = {
      filters: { ...DEFAULT_VIEW.filters, types: ["knowledge"], orphans: false },
      groups: [{ query: "tag:git", color: 2 }],
      local: { ...DEFAULT_VIEW.local, on: true, hops: 2 },
    };
    saveView(v);
    expect(loadView()).toEqual(v);
    localStorage.setItem(
      VIEW_KEY,
      JSON.stringify({ filters: { types: "x", tag: 3 }, groups: [{ query: "a", color: 7 }, { query: 1 }], local: { hops: 9 } }),
    );
    const back = loadView();
    expect(back.filters).toEqual(DEFAULT_VIEW.filters);
    expect(back.groups).toEqual([{ query: "a", color: 1 }]);
    expect(back.local.hops).toBe(3);
    localStorage.setItem(VIEW_KEY, "{not json");
    expect(loadView()).toEqual(DEFAULT_VIEW);
    localStorage.clear();
  });
});
