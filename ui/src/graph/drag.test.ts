import * as d3 from "d3-force";
import Graph from "graphology";
import { describe, expect, test } from "vitest";
import { type Drag, dragScope, SETTLE_TICKS, startDrag } from "./drag.ts";
import type { NodeAttributes, VaultGraphModel } from "./model.ts";

/** A row of notes 10 apart on the x axis, each linked to the next: A-B-C-D-E. */
function row(keys = ["A", "B", "C", "D", "E"]): VaultGraphModel {
  const graph: VaultGraphModel = new Graph({ type: "directed", multi: false, allowSelfLoops: false });
  keys.forEach((key, i) => {
    graph.addNode(key, { x: i * 10, y: 0, size: 4 } as NodeAttributes);
    const before = keys[i - 1];
    if (before !== undefined) graph.addEdge(before, key, { links: 1 });
  });
  return graph;
}

const at = (graph: VaultGraphModel, key: string) => {
  const { x, y } = graph.getNodeAttributes(key);
  return { x, y };
};

/** What sigma does while a note is held: moves it with the pointer. */
function pointer(graph: VaultGraphModel, key: string, x: number, y: number): void {
  graph.mergeNodeAttributes(key, { x, y });
}

/** Run frames until the drag is still (or give up). */
function settle(drag: Drag, limit = 2_000): number {
  let frames = 0;
  while (drag.tick() && frames < limit) frames++;
  return frames;
}

describe("what a drag moves", () => {
  test("in a vault up to WHOLE_GRAPH_MAX notes, every note moves, as in Obsidian", () => {
    expect(dragScope(row(), "C")).toEqual({ moving: new Set(["A", "B", "C", "D", "E"]), anchors: new Set() });
  });

  test("audit l5: the cap holds inside one ring: a hub with more neighbours than the cap moves only the cap's worth", () => {
    const graph = row(["H"]);
    for (let i = 0; i < 10; i++) {
      graph.addNode(`L${String(i)}`, { x: i, y: 10, size: 4 } as NodeAttributes);
      graph.addEdge("H", `L${String(i)}`, { links: 1 });
    }
    const { moving, anchors } = dragScope(graph, "H", 4, 3);
    expect(moving.size).toBe(4); // the hub and its first three neighbours, not all ten
    expect(anchors.size).toBe(7); // the rest of the ring, held still
  });

  test("in a bigger one, the nearest notes within DRAG_HOPS links; those just past are held still", () => {
    const graph = row(["A", "B", "C", "D", "E", "F", "G"]);
    expect(dragScope(graph, "A", 6, 3)).toEqual({ moving: new Set(["A", "B", "C", "D"]), anchors: new Set(["E"]) });
    expect(dragScope(graph, "D", 3, 3)).toEqual({ moving: new Set(["D", "C", "E"]), anchors: new Set(["B", "F"]) }); // capped
    expect(dragScope(graph, "nowhere")).toEqual({ moving: new Set(), anchors: new Set() });
  });
});

describe("zero gravity", () => {
  test("grabbing a note moves nothing; moving it pulls its neighbours along, the nearest most", () => {
    const graph = row();
    const drag = startDrag(d3, graph, "C");
    for (let i = 0; i < 5; i++) drag.tick();
    expect(at(graph, "B").y).toBeCloseTo(0); // grabbed, not moved: the springs are at rest
    expect(at(graph, "D").y).toBeCloseTo(0);
    for (let i = 1; i <= 30; i++) {
      pointer(graph, "C", 20, i); // up, a unit a frame
      drag.tick();
    }
    expect(at(graph, "C")).toEqual({ x: 20, y: 30 }); // under the pointer
    expect(at(graph, "B").y).toBeGreaterThan(1);
    expect(at(graph, "D").y).toBeGreaterThan(1);
    expect(at(graph, "A").y).toBeLessThan(at(graph, "B").y); // further along the chain, less pulled
  });

  test("let go, a note floats to rest where it was released, not back where it started, and the drag stops", () => {
    const graph = row();
    const drag = startDrag(d3, graph, "C");
    for (let i = 1; i <= 30; i++) {
      pointer(graph, "C", 20, i);
      drag.tick();
    }
    for (let i = 0; i < 10; i++) drag.tick(); // held still a moment
    drag.release();
    const frames = settle(drag);
    expect(frames).toBeLessThan(2 * SETTLE_TICKS); // it stops, about when meant to
    const c = at(graph, "C");
    expect(Math.hypot(c.x - 20, c.y - 30)).toBeLessThan(5); // near where it was let go
    expect(drag.tick()).toBe(false);
    const still = { b: at(graph, "B"), c: at(graph, "C") };
    drag.tick();
    expect({ b: at(graph, "B"), c: at(graph, "C") }).toEqual(still); // nothing moves after it stops
  });

  test("a note let go while moving keeps some of that motion: it glides on past where it was released", () => {
    const thrown = (speed: number) => {
      const graph = row();
      const drag = startDrag(d3, graph, "E"); // the end of the row: one spring holds it back
      for (let i = 1; i <= 20; i++) {
        pointer(graph, "E", 40, i * speed);
        drag.tick();
      }
      const dropped = at(graph, "E").y;
      drag.release();
      settle(drag);
      return at(graph, "E").y - dropped;
    };
    expect(thrown(0)).toBeCloseTo(0, 1); // released still: stays
    expect(thrown(2)).toBeGreaterThan(1); // released moving up: glides on up
  });

  test("in a big vault, the notes past the moving part are held still, and pull it back toward them", () => {
    const graph = row(["A", "B", "C", "D", "E", "F", "G"]);
    const drag = startDrag(d3, graph, "A", { max: 3, hops: 3 }); // moving A, B, C; D held still
    for (let i = 1; i <= 20; i++) {
      pointer(graph, "A", 0, i);
      drag.tick();
    }
    drag.release();
    settle(drag);
    for (const key of ["D", "E", "F", "G"]) expect(at(graph, key)).toEqual({ x: (key.charCodeAt(0) - 65) * 10, y: 0 });
    expect(at(graph, "B").y).toBeGreaterThan(at(graph, "C").y); // C, tied to the still D, is pulled least
  });

  test("audit l5: the held-still notes keep pulling: the edge of the moving part stays tied to them", () => {
    const graph = row(["A", "B", "C", "D", "E", "F", "G"]);
    const drag = startDrag(d3, graph, "A", { max: 3, hops: 3 }); // moving A, B, C; D held still, and pulling
    for (let i = 1; i <= 120; i++) {
      pointer(graph, "A", 0, Math.min(i, 40)); // A pulled 40 up, then held there
      drag.tick();
    }
    // held, C rests between A and the still D, about 16 from D (12.6 up); a D left free in the simulation would
    // follow C, which would drift twice as far, to about 31 from where D really is
    const c = at(graph, "C");
    expect(Math.hypot(c.x - 30, c.y)).toBeLessThan(20);
    expect(c.x).toBeGreaterThan(15);
    expect(at(graph, "D")).toEqual({ x: 30, y: 0 });
  });

  test("reduced motion: only the held note moves while held; on release its neighbours go straight to rest", () => {
    const graph = row();
    const drag = startDrag(d3, graph, "C", { reduced: true });
    for (let i = 1; i <= 30; i++) {
      pointer(graph, "C", 20, i);
      expect(drag.tick()).toBe(true);
    }
    expect(at(graph, "B")).toEqual({ x: 10, y: 0 }); // not yet
    drag.release();
    expect(at(graph, "B").y).toBeGreaterThan(1); // at once
    expect(drag.tick()).toBe(false); // and nothing more moves
    expect(at(graph, "C")).toEqual({ x: 20, y: 30 }); // the note stays where it was dropped
  });

  test("a note removed from the vault mid-drag is skipped", () => {
    const graph = row();
    const drag = startDrag(d3, graph, "C");
    graph.dropNode("D");
    pointer(graph, "C", 20, 5);
    expect(() => drag.tick()).not.toThrow();
    drag.release();
    expect(() => settle(drag)).not.toThrow();
  });
});
