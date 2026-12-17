// What a changed /graph answer costs the main thread, held to a standard that doesn't depend on the machine (Task 3c,
// audit M3). The performance test (e2e/performance.spec.ts) holds each step to 50 ms on a desktop, but on CI's shared
// runners it allows more, since they do the same work 2-3 times slower. This test keeps the code honest there too:
// each step at 5,000 notes and 20,000 links is timed against a plain graphology build of the same graph on the same
// machine, so a slower step fails here whatever the runner's speed.
import Graph from "graphology";
import { describe, expect, test } from "vitest";
import { generatedVault } from "../../e2e/generated-vault.ts";
import { pinnedCopy } from "./layout.ts";
import { buildGraph, positionsOf } from "./model.ts";
import { mergeGraph } from "./refresh.ts";

const NOTES = 5_000;
const LINKS = 20_000;
const RUNS = 9; // the median of these, after one run to warm up

// each step's cost, at most this many times a plain build of the same graph. Measured on a desktop 2026-12-10:
// building the model 1.3-1.5x, merging it in 0.5-0.7x (the least steady: it is a difference of two timings), the
// top-up's copy 1.1-1.2x
export const COST_LIMIT = { build: 2.5, merge: 1.5, copy: 2 } as const;

function median(run: () => unknown): number {
  run();
  const ms: number[] = [];
  for (let i = 0; i < RUNS; i += 1) {
    const start = performance.now();
    run();
    ms.push(performance.now() - start);
  }
  return [...ms].sort((a, b) => a - b)[Math.floor(RUNS / 2)] ?? 0;
}

describe("a changed answer's cost (audit 3c M3)", () => {
  test("each step stays within its multiple of a plain graphology build of the same graph", () => {
    const vault = generatedVault(NOTES, LINKS);
    const placed = positionsOf(buildGraph(vault, new Map()).graph);
    const hub = vault.nodes[0]?.path ?? "";
    const added = {
      nodes: [
        ...vault.nodes,
        { path: "Inbox/New.md", id: null, title: "New", type: null, status: null, active: true, tokens: 20, updated: null, tags: [], aliases: [] },
      ],
      edges: [...vault.edges, { src: "Inbox/New.md", dest: hub, target: hub, links: 1 }],
    };
    const incoming = buildGraph(added, placed).graph;

    // the reference: the same nodes and edges, put together with nothing else done
    const nodes: [string, object][] = [];
    incoming.forEachNode((key, attributes) => nodes.push([key, attributes]));
    const edges: [string, string][] = [];
    incoming.forEachEdge((_edge, _attributes, source, target) => edges.push([source, target]));
    const plain = median(() => {
      const graph = new Graph({ type: "directed", multi: false, allowSelfLoops: false });
      for (const [key, attributes] of nodes) graph.addNode(key, attributes);
      for (const [source, target] of edges) graph.addEdge(source, target, { links: 1 });
    });

    // a merge needs a fresh graph on screen each time: its cost is the pair's less the build alone
    const rebuild = median(() => buildGraph(vault, placed));
    const cost = {
      build: median(() => buildGraph(added, placed)),
      merge: median(() => mergeGraph(buildGraph(vault, placed).graph, incoming)) - rebuild,
      copy: median(() => pinnedCopy(incoming, new Set(["Inbox/New.md"]))),
    };
    const ratios = Object.fromEntries(Object.entries(cost).map(([step, ms]) => [step, ms / plain]));
    const measured = `plain build ${plain.toFixed(1)} ms; ${Object.entries(cost)
      .map(([step, ms]) => `${step} ${ms.toFixed(1)} ms (${(ratios[step] ?? 0).toFixed(2)}x)`)
      .join(", ")}`;
    console.log(measured);
    for (const [step, limit] of Object.entries(COST_LIMIT)) {
      expect(ratios[step], `${step}: ${measured}`).toBeLessThan(limit);
    }
  }, 60_000);
});
