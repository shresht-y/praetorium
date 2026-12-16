import { describe, expect, test } from "vitest";
import type { GraphNote, VaultGraph } from "../api.ts";
import { buildGraph, HUB_MAX, HUB_MIN, hubs, nodeKey, nodeSize, positionKey, positionsOf, unitHash } from "./model.ts";

function note(path: string, fields: Partial<GraphNote> = {}): GraphNote {
  return {
    path,
    id: null,
    title: path.replace(/^.*\//, "").replace(/\.md$/, ""),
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

function link(src: string, dest: string | null, target = dest ?? "", links = 1) {
  return { src, dest, target, links };
}

/** A hub linked with `spokes` notes, and an unresolved target. */
function star(spokes: number): VaultGraph {
  const leaves = Array.from({ length: spokes }, (_, i) => note(`Leaf ${String(i)}.md`));
  return {
    nodes: [note("Hub.md", { id: "n-hub" }), ...leaves, { path: null, target: "Someday" }],
    edges: [...leaves.map((leaf) => link("Hub.md", leaf.path)), link("Leaf 0.md", null, "Someday")],
  };
}

describe("keys", () => {
  test("a note is keyed by its path, an unresolved target by ?target; positions by note id where there is one", () => {
    expect(nodeKey(note("A.md"))).toBe("A.md");
    expect(nodeKey({ path: null, target: "B" })).toBe("?B");
    expect(positionKey(note("A.md", { id: "n-1" }))).toBe("n-1");
    expect(positionKey(note("A.md"))).toBe("A.md");
    expect(positionKey({ path: null, target: "B" })).toBe("?B");
  });
});

describe("building the graph", () => {
  test("nodes carry what the engine sent, and degrees count each neighbour once", () => {
    const data = star(4);
    data.nodes[0] = note("Hub.md", { id: "n-hub", type: "moc", status: "active", tags: ["moc"], updated: "2026-11-01" });
    data.edges.push(link("Leaf 1.md", "Hub.md", "Hub", 2)); // a link back: still one neighbour
    const { graph } = buildGraph(data, new Map());
    expect(graph.order).toBe(6);
    expect(graph.getNodeAttributes("Hub.md")).toMatchObject({
      label: "Hub",
      noteId: "n-hub",
      type: "moc",
      status: "active",
      tags: ["moc"],
      updated: "2026-11-01",
      unresolved: false,
      degree: 4,
      hub: true,
    });
    expect(graph.getNodeAttributes("?Someday")).toMatchObject({ label: "Someday", path: null, unresolved: true });
    expect(graph.getNodeAttributes("Leaf 1.md").degree).toBe(1);
    expect(graph.hasEdge("Leaf 0.md", "?Someday")).toBe(true);
  });

  test("self-links and edges to nodes the answer doesn't have are left out", () => {
    const data: VaultGraph = {
      nodes: [note("A.md"), note("B.md")],
      edges: [link("A.md", "A.md"), link("A.md", "Gone.md"), link("A.md", "B.md")],
    };
    const { graph } = buildGraph(data, new Map());
    expect(graph.size).toBe(1);
    expect(graph.getNodeAttribute("A.md", "degree")).toBe(1);
  });

  test("a saved position is kept, keyed by note id, so a renamed note stays where it was", () => {
    const data = star(3);
    data.nodes[0] = note("Renamed hub.md", { id: "n-hub" });
    data.edges = data.edges.map((e) => (e.src === "Hub.md" ? { ...e, src: "Renamed hub.md" } : e));
    const saved = new Map([["n-hub", { x: 40, y: -12 }]]);
    const { graph, unplaced } = buildGraph(data, saved);
    expect(graph.getNodeAttributes("Renamed hub.md")).toMatchObject({ x: 40, y: -12 });
    expect(unplaced).toBe(graph.order - 1);
  });

  test("a new note starts next to the placed notes it links to", () => {
    const data = star(2);
    const saved = new Map([
      ["n-hub", { x: 500, y: 500 }],
      ["Leaf 1.md", { x: 0, y: 0 }],
      ["?Someday", { x: -50, y: 0 }],
    ]);
    const { graph, unplaced, unplacedKeys } = buildGraph(data, saved);
    expect(unplaced).toBe(1);
    expect(unplacedKeys).toEqual(["Leaf 0.md"]); // the top-up moves only it (layout.ts)
    const { x, y } = graph.getNodeAttributes("Leaf 0.md"); // linked to the hub and to Someday
    expect(Math.hypot(x - 225, y - 250)).toBeLessThanOrEqual(5);
  });

  test("first positions are the same on every build, and spread out", () => {
    const one = buildGraph(star(30), new Map()).graph;
    const two = buildGraph(star(30), new Map()).graph;
    const points = new Set<string>();
    one.forEachNode((key, { x, y }) => {
      expect(two.getNodeAttributes(key)).toMatchObject({ x, y });
      points.add(`${x.toFixed(3)},${y.toFixed(3)}`);
    });
    expect(points.size).toBe(one.order);
  });

  test("positionsOf gives back what loads again", () => {
    const { graph } = buildGraph(star(3), new Map());
    const saved = positionsOf(graph);
    expect([...saved.keys()].sort()).toEqual(["?Someday", "Leaf 0.md", "Leaf 1.md", "Leaf 2.md", "n-hub"]);
    const again = buildGraph(star(3), saved);
    expect(again.unplaced).toBe(0);
    graph.forEachNode((key, { x, y }) => {
      expect(again.graph.getNodeAttributes(key)).toMatchObject({ x, y });
    });
  });
});

describe("hubs and sizes", () => {
  test("hubs are the best-connected notes with at least three links, between HUB_MIN and HUB_MAX of them", () => {
    const degrees = new Map<string, number>([
      ["a", 9],
      ["b", 5],
      ["c", 3],
      ["d", 2],
      ["?e", 20], // unresolved targets are never hubs
    ]);
    expect(hubs(degrees)).toEqual(new Set(["a", "b", "c"]));
    expect(HUB_MIN).toBe(3);
    const many = new Map(Array.from({ length: 10_000 }, (_, i) => [`n${String(i)}`, 3 + (i % 50)]));
    expect(hubs(many).size).toBe(HUB_MAX);
    expect([...hubs(many)].every((key) => many.get(key) === 52)).toBe(true);
  });

  test("sizes grow with links, and stop growing", () => {
    expect(nodeSize(0)).toBeLessThan(nodeSize(1));
    expect(nodeSize(4)).toBeLessThan(nodeSize(16));
    expect(nodeSize(10_000)).toBe(14);
  });

  test("unitHash is stable and in [0, 1)", () => {
    expect(unitHash("A.md")).toBe(unitHash("A.md"));
    expect(unitHash("A.md", 1)).not.toBe(unitHash("A.md", 2));
    for (const text of ["", "a", "Projects/x.md", "?Nowhere"]) {
      const h = unitHash(text);
      expect(h >= 0 && h < 1).toBe(true);
    }
  });
});

test("audit M1: a new note with no placed neighbour starts just inside the placed notes' extent, at their scale", () => {
  const data: VaultGraph = {
    nodes: [1, 2, 3, 4].map((n) => ({ path: `P${String(n)}.md`, id: null, title: `P${String(n)}`, type: null, status: null, active: true, tokens: 1, updated: null, tags: [], aliases: [] })),
    edges: [],
  };
  // three placed notes spanning 2,000 by 1,000 units around (1000, 500); P4 is new and has no links
  const saved = new Map([
    ["P1.md", { x: 0, y: 0 }],
    ["P2.md", { x: 2000, y: 0 }],
    ["P3.md", { x: 1000, y: 1000 }],
  ]);
  const { graph, unplaced } = buildGraph(data, saved);
  expect(unplaced).toBe(1);
  const { x, y } = graph.getNodeAttributes("P4.md");
  const r = Math.hypot(x - 1000, y - 500);
  expect(r).toBeGreaterThanOrEqual(0.75 * 1000 - 1e-6); // half the larger side is 1,000
  expect(r).toBeLessThanOrEqual(1000 + 1e-6);
});
