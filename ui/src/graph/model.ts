// The vault graph as the live graph draws it (Task 3c): `GET /graph` turned into a graphology graph. Pure, so the
// rules are tested without WebGL: node keys, sizes, which notes are hubs (labelled at any zoom), and where a note
// with no saved position starts, which is next to the notes it links to, so the layout has less to do.
import Graph from "graphology";
import type { GraphEdge, GraphNote, GraphUnresolved, VaultGraph } from "../api.ts";

export interface NodeAttributes {
  label: string;
  path: string | null; // null for an unresolved target
  noteId: string | null;
  unresolved: boolean;
  type: string | null;
  status: string | null;
  active: boolean; // false when its status isn't one of the vault's active statuses (superseded, archived): drawn dimmer
  tags: readonly string[];
  updated: string | null;
  degree: number; // links in and out, each pair of notes counted once
  hub: boolean;
  selected: boolean; // picked by the reader: the side panel shows it
  hidden: boolean; // left out by the reader's filters or local-graph mode (view.ts)
  group: number | null; // the first color group it matches (view.ts), or none
  stale: boolean; // not updated in STALE_DAYS: tinted (view.ts)
  x: number;
  y: number;
  size: number;
}

export interface EdgeAttributes {
  links: number;
  hidden?: boolean; // left out by the reader's view (view.ts)
}

export type VaultGraphModel = Graph<NodeAttributes, EdgeAttributes>;

export interface Point {
  x: number;
  y: number;
}

/** Saved positions, by `positionKey`. */
export type Positions = ReadonlyMap<string, Point>;

const UNRESOLVED = "?"; // a note's path never starts with this, so the two kinds of key never meet

function isUnresolved(node: GraphNote | GraphUnresolved): node is GraphUnresolved {
  return node.path === null;
}

/** The node's key in the graph: its path, or `?<target>` for an unresolved target. */
export function nodeKey(node: GraphNote | GraphUnresolved): string {
  return isUnresolved(node) ? UNRESOLVED + node.target : node.path;
}

function destKey(edge: GraphEdge): string {
  return edge.dest ?? UNRESOLVED + edge.target;
}

/** Where a node's position is saved: its note id when it has one, so a renamed note keeps its place. */
export function positionKey(node: GraphNote | GraphUnresolved): string {
  if (isUnresolved(node)) return UNRESOLVED + node.target;
  return node.id ?? node.path;
}

export const HUB_MIN_DEGREE = 3; // a hub links with at least this many notes...
export const HUB_SHARE = 0.02; // ...and is in the best-connected 2% of them,
export const HUB_MIN = 3; // with at least this many hubs (a small vault still gets labels)
export const HUB_MAX = 40; // and at most this many (a big one isn't buried in them)

/** The best-connected notes: labelled at every zoom, as the art labels "Billing hub" and "Incident log". */
export function hubs(degrees: ReadonlyMap<string, number>): Set<string> {
  const count = Math.min(HUB_MAX, Math.max(HUB_MIN, Math.round(degrees.size * HUB_SHARE)));
  const ranked = [...degrees]
    .filter(([key, degree]) => degree >= HUB_MIN_DEGREE && !key.startsWith(UNRESOLVED))
    .sort(([a, da], [b, db]) => db - da || a.localeCompare(b));
  return new Set(ranked.slice(0, count).map(([key]) => key));
}

/** A node's size on screen, in pixels: grows with its links, slowly. */
export function nodeSize(degree: number): number {
  return Math.min(14, 3 + 1.6 * Math.sqrt(degree));
}

// Memory strength (Task 3h): how brightly a note is drawn. Well-linked notes are the vault's strong memories and
// draw brightest; a note with no links draws at STRENGTH_FLOOR; one gone stale (view.ts STALE_DAYS) or out of use
// (a status that isn't active: superseded, archived) at FADED of that.
export const STRENGTH_FLOOR = 0.55; // a note with no links
export const STRENGTH_LINKS = 16; // full strength from this many links
export const FADED = 0.7; // a stale or inactive note keeps this share of its strength

/** A note's strength, the opacity it is drawn at: grows with its links, slowly, as its size does. */
export function strength(degree: number, faded: boolean): number {
  const linked = STRENGTH_FLOOR + (1 - STRENGTH_FLOOR) * Math.min(1, Math.sqrt(Math.max(0, degree) / STRENGTH_LINKS));
  return faded ? linked * FADED : linked;
}

/** A number in [0, 1) from a string: the same string always lands in the same place. */
export function unitHash(text: string, salt = 0): number {
  let h = 2166136261 ^ salt;
  for (let i = 0; i < text.length; i++) {
    h = Math.imul(h ^ text.charCodeAt(i), 16777619);
  }
  return ((h >>> 0) % 100_000) / 100_000;
}

function link(neighbours: Map<string, Set<string>>, from: string, to: string): void {
  let set = neighbours.get(from);
  if (set === undefined) {
    set = new Set();
    neighbours.set(from, set);
  }
  set.add(to);
}

const SPREAD = 100; // the scale of first positions when nothing is placed yet; the first layout rescales anyway
const EDGE_RING = 0.75; // a new note with no placed neighbour starts between this and 1 of the way out (audit M1)

/** The centre and the half-size of the placed notes' extent, or null when none is placed. */
function extentOf(points: Iterable<Point>): { cx: number; cy: number; half: number } | null {
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  for (const { x, y } of points) {
    minX = Math.min(minX, x);
    maxX = Math.max(maxX, x);
    minY = Math.min(minY, y);
    maxY = Math.max(maxY, y);
  }
  if (minX > maxX) return null;
  return { cx: (minX + maxX) / 2, cy: (minY + maxY) / 2, half: Math.max(maxX - minX, maxY - minY, 2) / 2 };
}

/** Build the graph. A node with a saved position keeps it; one without starts next to the notes it links to that
 * have one, else at a spot its key picks. `unplaced` counts the second kind (`unplacedKeys` names them): the
 * layout needs to run for them. */
export function buildGraph(
  data: VaultGraph,
  saved: Positions,
): { graph: VaultGraphModel; unplaced: number; unplacedKeys: string[] } {
  const graph: VaultGraphModel = new Graph({ type: "directed", multi: false, allowSelfLoops: false });
  const neighbours = new Map<string, Set<string>>();
  const keys = new Set(data.nodes.map(nodeKey));
  const edges: { src: string; dest: string; links: number }[] = [];
  for (const edge of data.edges) {
    const dest = destKey(edge);
    if (edge.src === dest || !keys.has(edge.src) || !keys.has(dest)) continue;
    edges.push({ src: edge.src, dest, links: edge.links });
    link(neighbours, edge.src, dest);
    link(neighbours, dest, edge.src);
  }
  const degrees = new Map([...keys].map((key) => [key, neighbours.get(key)?.size ?? 0]));
  const hubSet = hubs(degrees);

  const placed = new Map<string, Point>();
  const pending: (GraphNote | GraphUnresolved)[] = [];
  for (const node of data.nodes) {
    const point = saved.get(positionKey(node));
    if (point === undefined) pending.push(node);
    else placed.set(nodeKey(node), point);
  }
  // nodes next to placed ones first, so a cluster of new notes grows out of its placed neighbour
  pending.sort((a, b) => placedNeighbours(b) - placedNeighbours(a) || nodeKey(a).localeCompare(nodeKey(b)));
  function placedNeighbours(node: GraphNote | GraphUnresolved): number {
    return [...(neighbours.get(nodeKey(node)) ?? [])].filter((key) => placed.has(key)).length;
  }
  // a note with no placed neighbour starts on a ring just inside the placed notes' extent, where the layout puts
  // notes without links: at the picture's own scale, so a held frame keeps it in view (audit M1)
  const extent = extentOf(placed.values());
  for (const node of pending) {
    const key = nodeKey(node);
    const near = [...(neighbours.get(key) ?? [])].map((k) => placed.get(k)).filter((p) => p !== undefined);
    const angle = unitHash(key, 1) * 2 * Math.PI;
    if (near.length > 0) {
      const cx = near.reduce((sum, p) => sum + p.x, 0) / near.length;
      const cy = near.reduce((sum, p) => sum + p.y, 0) / near.length;
      const r = 2 + 3 * unitHash(key, 2);
      placed.set(key, { x: cx + r * Math.cos(angle), y: cy + r * Math.sin(angle) });
    } else if (extent !== null) {
      const r = extent.half * (EDGE_RING + (1 - EDGE_RING) * unitHash(key, 3));
      placed.set(key, { x: extent.cx + r * Math.cos(angle), y: extent.cy + r * Math.sin(angle) });
    } else {
      const r = SPREAD * Math.sqrt(unitHash(key, 3)); // even over a disc
      placed.set(key, { x: r * Math.cos(angle), y: r * Math.sin(angle) });
    }
  }

  for (const node of data.nodes) {
    const key = nodeKey(node);
    const degree = degrees.get(key) ?? 0;
    const { x, y } = placed.get(key) ?? { x: 0, y: 0 };
    const common = { degree, hub: hubSet.has(key), selected: false, hidden: false, group: null, stale: false, x, y, size: nodeSize(degree) };
    graph.addNode(
      key,
      isUnresolved(node)
        ? {
            ...common,
            label: node.target,
            path: null,
            noteId: null,
            unresolved: true,
            type: null,
            status: null,
            active: true,
            tags: [],
            updated: null,
          }
        : {
            ...common,
            label: node.title,
            path: node.path,
            noteId: node.id,
            unresolved: false,
            type: node.type,
            status: node.status,
            active: node.active,
            tags: node.tags,
            updated: node.updated,
          },
    );
  }
  for (const { src, dest, links } of edges) {
    graph.mergeEdge(src, dest, { links });
  }
  return { graph, unplaced: pending.length, unplacedKeys: pending.map(nodeKey) };
}

/** Each node's position now, by `positionKey`: what to save. */
export function positionsOf(graph: VaultGraphModel): Map<string, Point> {
  const out = new Map<string, Point>();
  graph.forEachNode((key, attributes) => {
    out.set(attributes.unresolved ? key : (attributes.noteId ?? key), { x: attributes.x, y: attributes.y });
  });
  return out;
}
