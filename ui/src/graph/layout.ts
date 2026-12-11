// The live graph's layout: ForceAtlas2 in a web worker (graphology-layout-forceatlas2/worker), so the page stays
// responsive while it runs. It runs for a time budget, then stops and says so, and the screen saves the positions.
// A graph whose notes all have saved positions isn't laid out again: the picture stays as the reader left it.
import Graph from "graphology";
import forceAtlas2 from "graphology-layout-forceatlas2";
import FA2LayoutSupervisor from "graphology-layout-forceatlas2/worker";
import type { VaultGraphModel } from "./model.ts";
import { timed } from "./timing.ts";

export const FULL_RUN_MS = 2_500; // a first layout: this long, plus a little per note...
export const PER_NOTE_MS = 1;
export const MAX_RUN_MS = 10_000; // ...up to this
export const TOP_UP_MS = 1_200; // a few new notes among placed ones: they only need to settle in
// inferSettings' strong gravity is 0.05, which leaves a note with no links about 4x as far out as its linked
// neighbours (eval/vault); 0.5 brings it to about 1.8x, so orphans ring the graph as in Obsidian's
export const GRAVITY = 0.5;

export const TOP_UP_PER_NOTE_MS = 50; // a merge's top-up runs this much longer per new note past the first...

/** How long a merge's top-up runs: the placed notes are the reader's picture, so they are always held still and only
 * the new notes move, however many there are (audit M2); longer for more of them, up to a full run's base time. */
export function topUpBudgetMs(unplaced: number): number {
  if (unplaced <= 0) return 0;
  return Math.min(FULL_RUN_MS, TOP_UP_MS + (unplaced - 1) * TOP_UP_PER_NOTE_MS);
}

/** How long the first layout runs: nothing when every note has its place, a short settle when only a few are new. */
export function layoutBudgetMs(order: number, unplaced: number): number {
  if (unplaced === 0 || order === 0) return 0;
  if (unplaced < order * 0.2) return TOP_UP_MS;
  return Math.min(MAX_RUN_MS, FULL_RUN_MS + order * PER_NOTE_MS);
}

/** What the layout needs of a note: its place and size, and, in a top-up, whether it is held still. */
export interface LayoutNode {
  x: number;
  y: number;
  size: number;
  fixed: boolean;
}

/** A copy of the graph for a top-up: the same notes and links, every note held still but the `moving` ones. The
 * layout works on the copy, so the whole vault still pushes the new notes into place (orphans ring the graph, as in
 * a full run), but the worker's writes of every position, each iteration, never reach the graph on screen: there,
 * each would make sigma redo every note and link, a dropped frame at thousands of notes (increment 7). */
export function pinnedCopy(graph: VaultGraphModel, moving: ReadonlySet<string>): Graph<LayoutNode> {
  const copy = new Graph<LayoutNode>({ type: "directed", multi: false, allowSelfLoops: false });
  graph.forEachNode((key, { x, y, size }) => {
    copy.addNode(key, { x, y, size, fixed: !moving.has(key) });
  });
  graph.forEachEdge((_edge, _attributes, source, target) => {
    copy.addEdge(source, target);
  });
  return copy;
}

/** Copy the moving notes' places from the layout's copy to the graph on screen, one note at a time (a bulk update
 * can crash sigma: view.ts), so sigma redraws only them. A note gone from either graph is skipped. */
export function mirrorMoving(live: VaultGraphModel, copy: Graph<LayoutNode>, moving: ReadonlySet<string>): void {
  for (const key of moving) {
    if (!live.hasNode(key) || !copy.hasNode(key)) continue;
    const { x, y } = copy.getNodeAttributes(key);
    const was = live.getNodeAttributes(key);
    if (was.x !== x || was.y !== y) live.mergeNodeAttributes(key, { x, y });
  }
}

export interface LayoutRun {
  stop: () => void; // stop early (the screen closed); `onDone` isn't called
}

/** Run ForceAtlas2 on the graph in a worker for `budgetMs`, then call `onDone`. Given `moving` (a top-up), only
 * those notes move, and the layout runs on a pinned copy (`pinnedCopy`). It starts in a task of its own, so copying
 * the graph and starting the worker don't land in the frame that merged a new answer (increment 7). */
export function runLayout(
  graph: VaultGraphModel,
  budgetMs: number,
  onDone: () => void,
  moving?: ReadonlySet<string>,
): LayoutRun {
  let end: (() => void) | null = null;
  let timer: number | undefined;
  const start = window.setTimeout(() => {
    const copy = moving === undefined ? null : timed("praetorium:layout-copy", () => pinnedCopy(graph, moving));
    const mirror =
      copy === null || moving === undefined
        ? null
        : () => {
            mirrorMoving(graph, copy, moving);
          };
    const target = copy ?? graph;
    if (mirror !== null) target.on("eachNodeAttributesUpdated", mirror);
    const supervisor = new FA2LayoutSupervisor(target, {
      settings: { ...forceAtlas2.inferSettings(target), gravity: GRAVITY, adjustSizes: false },
      getEdgeWeight: null, // one pull per pair of notes, however many links
    });
    const stop = () => {
      supervisor.kill();
      if (mirror !== null) target.off("eachNodeAttributesUpdated", mirror);
    };
    end = stop;
    supervisor.start();
    timer = window.setTimeout(() => {
      stop();
      mirror?.();
      onDone();
    }, budgetMs);
  }, 0);
  return {
    stop: () => {
      window.clearTimeout(start);
      window.clearTimeout(timer);
      end?.();
    },
  };
}
