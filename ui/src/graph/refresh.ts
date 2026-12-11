// The live graph keeps up with the vault (Task 3c, increment 4): an event that can change a note's links, title,
// props or tags, or add, move or remove a note, asks for `GET /graph` again, a moment later, so a burst of writes is
// one fetch. The answer is merged into the graph on screen in place: notes keep their places and the camera stays,
// new notes start next to their neighbours and settle in a short layout. Pure, so it is tested without WebGL.
import type { VaultEvent } from "../event.ts";
import { RETRY_MS } from "../events.ts";
import type { NodeAttributes, VaultGraphModel } from "./model.ts";

/** The kinds that can change the graph: every write, a rename, and a change made outside Praetorium. */
export const GRAPH_KINDS: ReadonlySet<string> = new Set([
  "append",
  "supersede",
  "set-props",
  "create",
  "draft",
  "write",
  "rename",
  "migration",
  "external_change",
]);

export const REFETCH_DEBOUNCE_MS = 1_000; // a fetch waits until the writes pause this long...
export const REFETCH_MAX_WAIT_MS = 5_000; // ...or until the first unfetched change is this old, whichever is first

/** The seq of the newest event that can change the graph (events newest first), or 0. */
export function latestChange(events: readonly VaultEvent[]): number {
  let latest = 0;
  for (const event of events) if (GRAPH_KINDS.has(event.kind) && event.seq > latest) latest = event.seq;
  return latest;
}

/** The note the reader picked: its key, and its id when it has one (a rename keeps the id, not the key). */
export interface Pick {
  key: string;
  id: string | null;
}

export function pickOf(graph: VaultGraphModel, key: string): Pick {
  return { key, id: graph.hasNode(key) ? graph.getNodeAttribute(key, "noteId") : null };
}

/** Where the picked note is in `graph` now (audit L4): under the same key; else, renamed, the note with its id; else
 * (a note without an id) the path its `rename` events took it to. Null when it is gone. `events` newest first. */
export function followPick(pick: Pick | null, graph: VaultGraphModel | null, events: readonly VaultEvent[]): string | null {
  if (pick === null || graph === null) return null;
  if (graph.hasNode(pick.key)) return pick.key;
  if (pick.id !== null) {
    const id = pick.id;
    const found = graph.findNode((_key, attributes) => attributes.noteId === id);
    if (found !== undefined) return found;
  }
  let key = pick.key;
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const event = events[i];
    if (event?.kind === "rename" && event.note !== null && event.detail.renamed_from === key) key = event.note;
  }
  return graph.hasNode(key) ? key : null;
}

/** How long from `now` until the fetch: `first` and `last` are when the first and the latest unfetched change
 * arrived. */
export function refetchDelay(first: number, last: number, now: number): number {
  return Math.max(0, Math.min(last + REFETCH_DEBOUNCE_MS, first + REFETCH_MAX_WAIT_MS) - now);
}

/** How long to wait before trying `/graph` again after `failures` requests in a row failed: the event stream's
 * waits (1 s, 2 s, 5 s, 10 s, then every 30 s), so a dead engine isn't asked any harder than the stream asks it. */
export function retryDelay(failures: number): number {
  if (failures <= 0) return 0;
  return RETRY_MS[Math.min(failures, RETRY_MS.length) - 1] ?? 0;
}

export interface Merged {
  added: number;
  removed: number;
}

/** Whether a note's own attributes (not its place or how the reader's view shows it) are the same in both. */
function sameNote(a: NodeAttributes, b: NodeAttributes): boolean {
  return (
    a.label === b.label &&
    a.path === b.path &&
    a.noteId === b.noteId &&
    a.unresolved === b.unresolved &&
    a.type === b.type &&
    a.status === b.status &&
    a.updated === b.updated &&
    a.degree === b.degree &&
    a.hub === b.hub &&
    a.size === b.size &&
    a.tags.length === b.tags.length &&
    a.tags.every((tag, i) => tag === b.tags[i])
  );
}

/** Make `live` (the graph on screen) match `fresh` (built from the newer answer), changing only what differs:
 * notes and links gone are dropped, new ones added where `fresh` placed them, and the rest take their new
 * attributes but keep their place on screen, whether the reader picked them and how
 * the reader's view shows them (the screen applies the view again right after). */
export function mergeGraph(live: VaultGraphModel, fresh: VaultGraphModel): Merged {
  let removed = 0;
  live.forEachEdge((edge, _attributes, source, target) => {
    if (!fresh.hasEdge(source, target)) live.dropEdge(edge);
  });
  for (const key of live.nodes()) {
    if (!fresh.hasNode(key)) {
      live.dropNode(key);
      removed += 1;
    }
  }
  let added = 0;
  fresh.forEachNode((key, attributes) => {
    if (live.hasNode(key)) {
      // only a note that changed is written: each write makes sigma redo that note, and a vault of thousands
      // mostly comes back as it was
      const was = live.getNodeAttributes(key);
      if (sameNote(was, attributes)) return;
      const { x, y, selected, hidden, group, stale } = was;
      live.replaceNodeAttributes(key, { ...attributes, x, y, selected, hidden, group, stale });
    } else {
      live.addNode(key, { ...attributes });
      added += 1;
    }
  });
  fresh.forEachEdge((_edge, attributes, source, target) => {
    const edge = live.edge(source, target);
    if (edge === undefined) live.addEdge(source, target, { ...attributes });
    else if (live.getEdgeAttribute(edge, "links") !== attributes.links) {
      live.setEdgeAttribute(edge, "links", attributes.links);
    }
  });
  return { added, removed };
}
