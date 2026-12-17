// Zero gravity (Task 3h), after Obsidian's graph: drag a note and its neighbours follow on springs; let go and it
// floats to rest around where it was released. The physics is d3-force, loaded on the first drag (renderer.ts), so
// the page the hub opens on doesn't carry it. Sigma moves the held note under the pointer (its own node drag);
// this file moves the rest.
//
// - What moves: in a vault of up to WHOLE_GRAPH_MAX notes, every note, as in Obsidian. In a bigger one, the notes
//   within DRAG_HOPS links of the held one (nearest first, up to WHOLE_GRAPH_MAX); the notes just past them are
//   held still but keep pulling, so the edge of the moving part doesn't tear away from the rest.
// - While held: each link is a spring whose rest length is its length when the drag began, so grabbing a note
//   doesn't reshape the picture; only moving it does. The simulation is kept warm (DRAG_HEAT).
// - Let go: zero gravity. Every spring takes its length at that moment as its rest length, so nothing is pulled
//   back to where it started, and the note keeps the pointer's last motion, gliding a little before it stops. The
//   simulation cools over about SETTLE_TICKS frames, then stops, and the screen saves the positions.
// - Reduced motion: only the held note moves while it is held; on release its neighbours go straight to where they
//   would have settled, with no glide.
import type * as D3Force from "d3-force";
import type { SimulationLinkDatum, SimulationNodeDatum } from "d3-force";
import type { VaultGraphModel } from "./model.ts";

export const WHOLE_GRAPH_MAX = 2_000;
export const DRAG_HOPS = 3;
export const DRAG_HEAT = 0.3; // the simulation's warmth while a note is held (ograph's Obsidian profile uses 0.3)
export const ALPHA_MIN = 0.001; // below this, the simulation has settled
export const SETTLE_TICKS = 150; // after a release it cools over about this many frames (2.5 s at 60 a second)
export const FLOAT_DECAY = 0.25; // the share of its speed a note loses each frame: low, so motion floats (d3: 0.4)
export const THROW = 1; // how much of the pointer's last motion a released note keeps
export const SETTLE_NOW_TICKS = 300; // under reduced motion, the steps run at once on release

type Force = typeof D3Force;

interface SimNode extends SimulationNodeDatum {
  id: string;
}

interface SimLink extends SimulationLinkDatum<SimNode> {
  source: SimNode;
  target: SimNode;
  rest: number;
}

/** The notes a drag of `key` moves, and the ones just past them, held still: see the file's comment. */
export function dragScope(
  graph: VaultGraphModel,
  key: string,
  max = WHOLE_GRAPH_MAX,
  hops = DRAG_HOPS,
): { moving: Set<string>; anchors: Set<string> } {
  if (!graph.hasNode(key)) return { moving: new Set(), anchors: new Set() };
  if (graph.order <= max) return { moving: new Set(graph.nodes()), anchors: new Set() };
  const moving = new Set([key]);
  let ring = [key];
  for (let hop = 0; hop < hops && ring.length > 0 && moving.size < max; hop++) {
    const next: string[] = [];
    for (const node of ring) {
      for (const near of graph.neighbors(node)) {
        if (moving.size >= max) break;
        if (moving.has(near)) continue;
        moving.add(near);
        next.push(near);
      }
    }
    ring = next;
  }
  const anchors = new Set<string>();
  for (const node of moving) for (const near of graph.neighbors(node)) if (!moving.has(near)) anchors.add(near);
  return { moving, anchors };
}

export interface Drag {
  readonly key: string;
  readonly moving: ReadonlySet<string>;
  /** Let go of the note (sigma has left it where the pointer was). */
  release: () => void;
  /** One frame: the held note follows the pointer, the rest follow the springs; false once all is still. */
  tick: () => boolean;
}

function distance(a: SimNode, b: SimNode): number {
  return Math.hypot((b.x ?? 0) - (a.x ?? 0), (b.y ?? 0) - (a.y ?? 0));
}

export interface DragOptions {
  reduced?: boolean; // the reader asked for less motion
  max?: number; // dragScope's limits (tests use small ones)
  hops?: number;
}

/** Start dragging `key`, whose place sigma keeps under the pointer: call `tick` each frame and `release` on let go. */
export function startDrag(d3: Force, graph: VaultGraphModel, key: string, options: DragOptions = {}): Drag {
  const { reduced = false, max = WHOLE_GRAPH_MAX, hops = DRAG_HOPS } = options;
  const { moving, anchors } = dragScope(graph, key, max, hops);
  const nodes = new Map<string, SimNode>();
  for (const id of [...moving, ...anchors]) {
    const { x, y } = graph.getNodeAttributes(id);
    const fixed = anchors.has(id) || id === key;
    nodes.set(id, { id, x, y, vx: 0, vy: 0, fx: fixed ? x : null, fy: fixed ? y : null });
  }
  const links: SimLink[] = [];
  const paired = new Set<string>();
  graph.forEachEdge((_edge, _attributes, from, to) => {
    const a = nodes.get(from);
    const b = nodes.get(to);
    const pair = from < to ? `${from}\u0000${to}` : `${to}\u0000${from}`; // a link each way is one spring
    if (a === undefined || b === undefined || paired.has(pair) || (!moving.has(from) && !moving.has(to))) return;
    paired.add(pair);
    links.push({ source: a, target: b, rest: distance(a, b) });
  });
  const springs = d3.forceLink<SimNode, SimLink>(links).distance((link) => link.rest);
  const sim = d3
    .forceSimulation<SimNode>([...nodes.values()])
    .force("springs", springs)
    .velocityDecay(FLOAT_DECAY)
    .alphaMin(ALPHA_MIN)
    .alpha(DRAG_HEAT)
    .alphaTarget(DRAG_HEAT)
    .stop(); // ticked by the renderer's frames, not d3's own timer
  const held = nodes.get(key) as SimNode;
  let holding = true;
  let last = { x: held.fx ?? 0, y: held.fy ?? 0 };
  let motion = { x: 0, y: 0 }; // the pointer's recent motion per frame: what a released note keeps

  function follow(): void {
    if (!graph.hasNode(key)) return;
    const { x, y } = graph.getNodeAttributes(key);
    held.fx = x;
    held.fy = y;
  }

  function write(): void {
    for (const id of moving) {
      if ((id === key && holding) || !graph.hasNode(id)) continue; // sigma places the held note
      const node = nodes.get(id);
      if (node?.x === undefined || node.y === undefined) continue;
      const was = graph.getNodeAttributes(id);
      if (was.x !== node.x || was.y !== node.y) graph.mergeNodeAttributes(id, { x: node.x, y: node.y });
    }
  }

  return {
    key,
    moving,
    release: () => {
      if (!holding) return;
      follow();
      holding = false;
      if (reduced) {
        // straight to where they settle around the note where it was dropped: no glide
        sim.alpha(1).alphaTarget(0).velocityDecay(0.6).tick(SETTLE_NOW_TICKS);
        held.fx = null;
        held.fy = null;
        write();
        sim.alpha(0);
        return;
      }
      // zero gravity: where everything is now is where it rests; the note keeps the pointer's last motion
      for (const link of links) link.rest = distance(link.source, link.target);
      springs.distance((link) => link.rest); // d3 reads rest lengths again
      held.fx = null;
      held.fy = null;
      held.vx = motion.x * THROW;
      held.vy = motion.y * THROW;
      const from = Math.max(sim.alpha(), DRAG_HEAT);
      sim
        .alphaTarget(0)
        .alpha(from)
        .alphaDecay(1 - (ALPHA_MIN / from) ** (1 / SETTLE_TICKS));
    },
    tick: () => {
      if (holding) {
        follow();
        const now = { x: held.fx ?? last.x, y: held.fy ?? last.y };
        motion = { x: (motion.x + now.x - last.x) / 2, y: (motion.y + now.y - last.y) / 2 };
        last = now;
        if (reduced) return true; // the neighbours wait for the release
      }
      if (sim.alpha() < ALPHA_MIN) return false;
      sim.tick();
      write();
      return holding || sim.alpha() >= ALPHA_MIN;
    },
  };
}
