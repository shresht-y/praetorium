import Graph from "graphology";
import { describe, expect, test } from "vitest";
import {
  approach,
  dimmed,
  FOCUS_DIM,
  FOCUS_MS,
  LABEL_FROM,
  LABEL_TO,
  labelAlpha,
  neighbourhood,
  screenSize,
  ZOOM_STEPS,
  zoomStep,
} from "./focus.ts";
import type { NodeAttributes, VaultGraphModel } from "./model.ts";

describe("hover focus", () => {
  test("the focus is the note and the notes it links with, either way", () => {
    const graph: VaultGraphModel = new Graph({ type: "directed", multi: false, allowSelfLoops: false });
    for (const key of ["Home", "Git", "SQLite", "Docker", "lone"]) graph.addNode(key, {} as NodeAttributes);
    graph.addEdge("Home", "Git", { links: 1 });
    graph.addEdge("SQLite", "Home", { links: 1 });
    graph.addEdge("Git", "Docker", { links: 1 });
    expect(neighbourhood(graph, "Home")).toEqual(new Set(["Home", "Git", "SQLite"])); // not Docker: two links away
    expect(neighbourhood(graph, "lone")).toEqual(new Set(["lone"]));
    expect(neighbourhood(graph, "gone")).toEqual(new Set());
  });

  test("it comes on, and goes, over FOCUS_MS; at once under reduced motion", () => {
    expect(approach(0, 1, FOCUS_MS / 2, false)).toBeCloseTo(0.5);
    expect(approach(0.5, 1, FOCUS_MS, false)).toBe(1); // not past it
    expect(approach(1, 0, FOCUS_MS / 4, false)).toBeCloseTo(0.75);
    expect(approach(0.1, 0, FOCUS_MS, false)).toBe(0);
    expect(approach(0, 1, -5, false)).toBe(0); // a clock that steps back moves nothing
    expect(approach(0, 1, 1, true)).toBe(1);
    expect(approach(1, 0, 1, true)).toBe(0);
  });

  test("what is outside it dims from full to the floor, eased", () => {
    expect(dimmed(0, FOCUS_DIM)).toBe(1);
    expect(dimmed(1, FOCUS_DIM)).toBeCloseTo(FOCUS_DIM);
    expect(dimmed(0.5, FOCUS_DIM)).toBeCloseTo((1 + FOCUS_DIM) / 2);
    expect(dimmed(0.1, FOCUS_DIM)).toBeGreaterThan(1 - (1 - FOCUS_DIM) * 0.1); // eased: slow to start
    expect(dimmed(2, FOCUS_DIM)).toBeCloseTo(FOCUS_DIM);
  });
});

describe("labels fade in with zoom", () => {
  test("a label shows from nothing to full as its note grows from LABEL_FROM to LABEL_TO pixels", () => {
    expect(labelAlpha(LABEL_FROM - 1)).toBe(0);
    expect(labelAlpha(LABEL_FROM)).toBe(0);
    expect(labelAlpha((LABEL_FROM + LABEL_TO) / 2)).toBeCloseTo(0.5);
    expect(labelAlpha(LABEL_TO)).toBe(1);
    expect(labelAlpha(LABEL_TO + 10)).toBe(1);
    expect(labelAlpha(8)).toBeLessThan(labelAlpha(9));
  });

  test("a note grows with the square root of the zoom", () => {
    expect(screenSize(4, 1)).toBe(4);
    expect(screenSize(4, 0.25)).toBe(8); // zoomed in 4 times: twice the size
  });

  test("the zoom labels follow moves in steps, so a zoom restyles the graph a few times, not every frame", () => {
    expect(zoomStep(1)).toBe(1);
    expect(zoomStep(0.5)).toBe(0.5);
    expect(zoomStep(1.01)).toBe(1);
    const steps = new Set<number>();
    for (let ratio = 1; ratio >= 0.5; ratio -= 0.001) steps.add(zoomStep(ratio));
    expect(steps.size).toBe(ZOOM_STEPS + 1); // one doubling
    for (const ratio of [0.05, 0.3, 4]) expect(Math.abs(Math.log2(zoomStep(ratio) / ratio))).toBeLessThanOrEqual(0.5 / ZOOM_STEPS);
  });
});
