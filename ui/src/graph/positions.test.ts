import { expect, test } from "vitest";
import type { GraphNote } from "../api.ts";
import {
  FULL_RUN_MS,
  layoutBudgetMs,
  MAX_RUN_MS,
  mirrorMoving,
  pinnedCopy,
  TOP_UP_MS,
  TOP_UP_PER_NOTE_MS,
  topUpBudgetMs,
} from "./layout.ts";
import { buildGraph } from "./model.ts";
import { loadPositions, POSITIONS_KEY, savePositions } from "./positions.ts";

function note(path: string): GraphNote {
  return { path, id: null, title: path.replace(".md", ""), type: null, status: null, active: true, tokens: 1, updated: null, tags: [], aliases: [] };
}

test("positions round-trip through storage, to two decimals", () => {
  savePositions(
    new Map([
      ["n-1", { x: 1.23456, y: -7 }],
      ["?Later", { x: 0, y: 99.999 }],
    ]),
  );
  expect(loadPositions()).toEqual(
    new Map([
      ["n-1", { x: 1.23, y: -7 }],
      ["?Later", { x: 0, y: 100 }],
    ]),
  );
});

test("a damaged or odd entry is dropped, the rest kept; damaged storage gives nothing", () => {
  localStorage.setItem(POSITIONS_KEY, JSON.stringify({ a: [1, 2], b: [1], c: ["1", 2], d: null, e: [1, null] }));
  expect(loadPositions()).toEqual(new Map([["a", { x: 1, y: 2 }]]));
  localStorage.setItem(POSITIONS_KEY, "{not json");
  expect(loadPositions().size).toBe(0);
  localStorage.setItem(POSITIONS_KEY, "[1, 2]");
  expect(loadPositions().size).toBe(0);
});

test("storage that refuses is survived: nothing loads, the save is skipped", () => {
  const refusing = {
    getItem: () => {
      throw new Error("denied");
    },
    setItem: () => {
      throw new Error("full");
    },
  } as unknown as Storage;
  expect(loadPositions(refusing).size).toBe(0);
  expect(() => {
    savePositions(new Map([["a", { x: 1, y: 2 }]]), refusing);
  }).not.toThrow();
});

test("the layout runs only for notes without a place: briefly for a few, longer for many, capped", () => {
  expect(layoutBudgetMs(100, 0)).toBe(0);
  expect(layoutBudgetMs(0, 0)).toBe(0);
  expect(layoutBudgetMs(100, 5)).toBe(TOP_UP_MS);
  expect(layoutBudgetMs(100, 100)).toBeGreaterThan(TOP_UP_MS);
  expect(layoutBudgetMs(1_000_000, 1_000_000)).toBe(MAX_RUN_MS);
});

test("a top-up lays out a pinned copy: every note held still but the new ones, the same links", () => {
  const { graph } = buildGraph(
    {
      nodes: [note("A.md"), note("B.md"), note("New.md")],
      edges: [
        { src: "New.md", dest: "A.md", target: "A", links: 1 },
        { src: "A.md", dest: "B.md", target: "B", links: 2 },
      ],
    },
    new Map(),
  );
  const copy = pinnedCopy(graph, new Set(["New.md"]));
  expect(copy.nodes().map((key) => [key, copy.getNodeAttribute(key, "fixed")])).toEqual([
    ["A.md", true],
    ["B.md", true],
    ["New.md", false],
  ]);
  expect(copy.edges().map((edge) => `${copy.source(edge)}>${copy.target(edge)}`)).toEqual(["New.md>A.md", "A.md>B.md"]);
  expect(copy.getNodeAttributes("A.md")).toMatchObject({ x: graph.getNodeAttribute("A.md", "x") });
});

test("only the new notes' places reach the graph on screen, one note at a time, and only when they moved", () => {
  const { graph } = buildGraph({ nodes: [note("A.md"), note("New.md")], edges: [] }, new Map());
  const moving = new Set(["New.md", "Gone.md"]); // a note merged away mid-run is skipped
  const copy = pinnedCopy(graph, moving);
  copy.updateEachNodeAttributes((_key, attributes) => ({ ...attributes, x: attributes.x + 5, y: 7 }));
  const written: string[] = [];
  graph.on("nodeAttributesUpdated", ({ key }) => written.push(key));
  graph.on("eachNodeAttributesUpdated", () => written.push("(every note)"));
  const aWas = graph.getNodeAttributes("A.md");
  mirrorMoving(graph, copy, moving);
  expect(written).toEqual(["New.md"]);
  expect(graph.getNodeAttributes("New.md")).toMatchObject({ x: copy.getNodeAttribute("New.md", "x"), y: 7 });
  expect(graph.getNodeAttributes("A.md")).toEqual(aWas);
  mirrorMoving(graph, copy, moving); // nothing moved since: nothing written
  expect(written).toEqual(["New.md"]);
});

test("audit M2: a merge's top-up runs for any number of new notes, longer for more, up to a full run's base", () => {
  expect(topUpBudgetMs(0)).toBe(0);
  expect(topUpBudgetMs(1)).toBe(TOP_UP_MS);
  expect(topUpBudgetMs(3)).toBe(TOP_UP_MS + 2 * TOP_UP_PER_NOTE_MS);
  expect(topUpBudgetMs(10_000)).toBe(FULL_RUN_MS);
});
