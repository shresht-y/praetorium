// What the live graph shows of the vault (Task 3c, increment 6): filters, color groups, local-graph mode and
// freshness. Pure, so the rules are tested without WebGL; the screen applies the result to the model (`hidden`,
// `group`, `stale` attributes) and the renderer draws from those. The reader's settings are kept in the browser,
// like the positions: one engine's origin, one storage.
import type { NodeAttributes, VaultGraphModel } from "./model.ts";

export const STALE_DAYS = 180; // a note not updated in this long is tinted
export const GROUP_COLORS = 6; // color groups pick from this many palette tokens (--color-group-1…6, tokens.css)
export const MAX_HOPS = 3;

export interface GraphFilters {
  types: readonly string[]; // shown types; empty = every type
  statuses: readonly string[]; // likewise
  folder: string; // only notes in this folder or below it; "" = anywhere
  tag: string; // only notes with this tag; "" = any
  unresolved: boolean; // show links to notes not written yet
  orphans: boolean; // show notes with no links
}

export interface ColorGroup {
  query: string;
  color: number; // 0…GROUP_COLORS-1
}

export interface LocalMode {
  on: boolean; // only the picked note's neighbourhood
  hops: number; // 1…MAX_HOPS
  outgoing: boolean; // follow the links it makes
  incoming: boolean; // follow the links to it
  neighborLinks: boolean; // also show links between its neighbours
}

export interface GraphView {
  filters: GraphFilters;
  groups: readonly ColorGroup[];
  local: LocalMode;
}

export const DEFAULT_VIEW: GraphView = {
  filters: { types: [], statuses: [], folder: "", tag: "", unresolved: true, orphans: true },
  groups: [],
  local: { on: false, hops: 1, outgoing: true, incoming: true, neighborLinks: true },
};

/** The folder a note is in: its path up to the last `/`; "" at the vault's root. */
export function folderOf(path: string): string {
  const at = path.lastIndexOf("/");
  return at < 0 ? "" : path.slice(0, at);
}

function inFolder(path: string, folder: string): boolean {
  return folder === "" || path === folder || path.startsWith(`${folder}/`);
}

/** The values the filters can pick from, as the vault has them now (sorted). */
export interface Facets {
  types: string[];
  statuses: string[];
  folders: string[]; // every folder, parents included
  tags: string[];
}

export function facetsOf(graph: VaultGraphModel): Facets {
  const types = new Set<string>();
  const statuses = new Set<string>();
  const folders = new Set<string>();
  const tags = new Set<string>();
  graph.forEachNode((_key, a) => {
    if (a.unresolved || a.path === null) return;
    if (a.type !== null) types.add(a.type);
    if (a.status !== null) statuses.add(a.status);
    for (const tag of a.tags) tags.add(tag);
    let folder = folderOf(a.path);
    while (folder !== "") {
      folders.add(folder);
      folder = folderOf(folder);
    }
  });
  const sorted = (set: Set<string>) => [...set].sort((x, y) => x.localeCompare(y));
  return { types: sorted(types), statuses: sorted(statuses), folders: sorted(folders), tags: sorted(tags) };
}

// ---- color-group queries ----

export type Field = "type" | "status" | "folder" | "tag" | "path";
export interface Term {
  field: Field | null; // null: a word in the title or path
  value: string; // lower case
  negate: boolean;
}

const FIELDS: ReadonlySet<string> = new Set(["type", "status", "folder", "tag", "path"]);

/** A query: words separated by spaces, all of which must match. `field:value` checks one property (type, status,
 * folder, tag, path); a bare word is looked for in the title and path; `-` in front negates; `"…"` keeps spaces. */
export function parseQuery(query: string): Term[] {
  const terms: Term[] = [];
  for (const match of query.matchAll(/(-?)(?:(\w+):)?(?:"([^"]*)"|(\S+))/gu)) {
    const [, minus, field, quoted, bare] = match;
    const known = field !== undefined && FIELDS.has(field.toLowerCase());
    let value = quoted ?? bare ?? "";
    if (field !== undefined && !known) value = `${field}:${value}`; // `http://x` and the like: a plain word
    value = value.toLowerCase().replace(/^#/u, "");
    if (value === "") continue;
    terms.push({ field: known ? (field.toLowerCase() as Field) : null, value, negate: minus === "-" });
  }
  return terms;
}

function termMatches(a: NodeAttributes, term: Term): boolean {
  const path = (a.path ?? "").toLowerCase();
  switch (term.field) {
    case "type":
      return (a.type ?? "").toLowerCase() === term.value;
    case "status":
      return (a.status ?? "").toLowerCase() === term.value;
    case "folder":
      return a.path !== null && inFolder(folderOf(path), term.value.replace(/\/+$/u, ""));
    case "tag":
      return a.tags.some((tag) => {
        const t = tag.toLowerCase();
        return t === term.value || t.startsWith(`${term.value}/`); // a parent tag matches its children
      });
    case "path":
      return path.includes(term.value);
    case null:
      return a.label.toLowerCase().includes(term.value) || path.includes(term.value);
  }
}

/** Whether a node matches every term. An empty query matches nothing (a group still being written colors no note). */
export function matches(a: NodeAttributes, terms: readonly Term[]): boolean {
  if (terms.length === 0) return false;
  return terms.every((term) => termMatches(a, term) !== term.negate);
}

/** The first group a node matches, or null: groups are ordered, the first match colors it. */
export function groupOf(a: NodeAttributes, groups: readonly (readonly Term[])[]): number | null {
  const at = groups.findIndex((terms) => matches(a, terms));
  return at < 0 ? null : at;
}

// ---- freshness ----

// `YYYY-MM-DD`, alone or followed by a time (`T…` or a space): the day is all freshness needs
const DATED = /^(\d{4})-(\d{2})-(\d{2})(?:$|[T ])/u;

/** The day a note's `updated` names, in ms (UTC midnight), or null. Only `YYYY-MM-DD` (with a time or not) counts:
 * other shapes (`01/06/2025`, `2025-6-1`, `June 1, 2025`) are undated, the same in every browser, rather than left to
 * `Date.parse`, which reads them differently from one browser to the next (audit L6). */
export function dayOf(updated: string | null): number | null {
  const match = updated === null ? null : DATED.exec(updated);
  if (match === null) return null;
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const at = Date.UTC(year, month - 1, day);
  const back = new Date(at);
  // a day that doesn't exist (2025-02-30, 2025-13-01) is undated, not rolled over into the next month
  if (back.getUTCFullYear() !== year || back.getUTCMonth() !== month - 1 || back.getUTCDate() !== day) return null;
  return at;
}

/** True when a note's `updated` day is more than STALE_DAYS before `now`. A note with no date, or a date in any shape
 * but `YYYY-MM-DD`, isn't judged. */
export function isStale(updated: string | null, now: number): boolean {
  const at = dayOf(updated);
  if (at === null) return false;
  return now - at > STALE_DAYS * 86_400_000;
}

// ---- what is shown ----

export interface Visibility {
  hiddenNodes: Set<string>;
  hiddenEdges: Set<string>;
  shownNotes: number; // notes shown (unresolved targets not counted)
  notes: number; // notes in the graph
  links: number; // links in the graph (pairs of nodes)
  centre: string | null; // the local graph's centre, when local mode is on and a note is picked
}

/** How far each node is from `centre`, following links the allowed ways, up to `hops`. */
export function neighbourhood(graph: VaultGraphModel, centre: string, given: LocalMode): Map<string, number> {
  const local = twoWaysIfNone(given);
  const depth = new Map<string, number>([[centre, 0]]);
  let frontier = [centre];
  for (let hop = 1; hop <= local.hops && frontier.length > 0; hop++) {
    const next: string[] = [];
    for (const key of frontier) {
      const out = local.outgoing ? graph.outNeighbors(key) : [];
      const into = local.incoming ? graph.inNeighbors(key) : [];
      for (const other of [...out, ...into]) {
        if (depth.has(other)) continue;
        depth.set(other, hop);
        next.push(other);
      }
    }
    frontier = next;
  }
  return depth;
}

/** Which nodes and edges to hide. The picked note (`keep`) always shows, whatever the filters say. */
export function visibility(graph: VaultGraphModel, view: GraphView, keep: string | null): Visibility {
  const { filters } = view;
  const local = twoWaysIfNone(view.local);
  const centre = local.on && keep !== null && graph.hasNode(keep) ? keep : null;
  const near = centre === null ? null : neighbourhood(graph, centre, local);
  const types = new Set(filters.types);
  const statuses = new Set(filters.statuses);
  const tag = filters.tag.toLowerCase();
  const hiddenNodes = new Set<string>();
  let notes = 0;
  let shownNotes = 0;

  // notes first: an unresolved target shows only next to a note that shows
  graph.forEachNode((key, a) => {
    if (a.unresolved) return;
    notes += 1;
    const path = a.path ?? "";
    const shown =
      key === keep ||
      ((near === null || near.has(key)) &&
        (types.size === 0 || (a.type !== null && types.has(a.type))) &&
        (statuses.size === 0 || (a.status !== null && statuses.has(a.status))) &&
        inFolder(folderOf(path), filters.folder) &&
        (tag === "" || a.tags.some((t) => t.toLowerCase() === tag || t.toLowerCase().startsWith(`${tag}/`))) &&
        (filters.orphans || a.degree > 0));
    if (shown) shownNotes += 1;
    else hiddenNodes.add(key);
  });
  graph.forEachNode((key, a) => {
    if (!a.unresolved) return;
    const linked = graph
      .neighbors(key)
      .some((other) => !hiddenNodes.has(other) && !graph.getNodeAttribute(other, "unresolved"));
    const shown = key === keep || (filters.unresolved && linked && (near === null || near.has(key)));
    if (!shown) hiddenNodes.add(key);
  });

  const hiddenEdges = new Set<string>();
  graph.forEachEdge((edge, _attrs, source, target) => {
    if (hiddenNodes.has(source) || hiddenNodes.has(target)) {
      hiddenEdges.add(edge);
      return;
    }
    if (near === null || local.neighborLinks) return;
    // without links between neighbours, only the links walked out from the centre show
    const ds = near.get(source) ?? -1;
    const dt = near.get(target) ?? -1;
    const walked = (local.outgoing && dt === ds + 1) || (local.incoming && ds === dt + 1);
    if (!walked) hiddenEdges.add(edge);
  });
  return { hiddenNodes, hiddenEdges, shownNotes, notes, links: graph.size, centre };
}

/** Write the view into the model: each node's `hidden`, `group` and `stale`, each edge's `hidden`. Only what
 * changed is written, one node or edge at a time: sigma (4.0.6) re-indexes on those, while a bulk update
 * (`updateEachNodeAttributes` with hints) right after a merge added a node throws "can't be repaint" for it.
 * Edges are the same trap the other way round: sigma takes `eachEdgeAttributesUpdated` *without* hints as "the
 * layout is unchanged" (`skipIndexation`), so an `updateEachEdgeAttributes` after an `addEdge` would throw for the
 * new edge too (audit L8). Write edges one at a time as well. */
export function applyView(graph: VaultGraphModel, shown: Visibility, groups: readonly ColorGroup[], now: number): void {
  const queries = groups.map((g) => parseQuery(g.query));
  graph.forEachNode((key, a) => {
    const hidden = shown.hiddenNodes.has(key);
    const at = groupOf(a, queries);
    const group = at === null ? null : (groups[at]?.color ?? null);
    const stale = !a.unresolved && isStale(a.updated, now);
    if (a.hidden !== hidden || a.group !== group || a.stale !== stale) {
      graph.mergeNodeAttributes(key, { hidden, group, stale });
    }
  });
  graph.forEachEdge((edge, a) => {
    const hidden = shown.hiddenEdges.has(edge);
    if ((a.hidden ?? false) !== hidden) graph.setEdgeAttribute(edge, "hidden", hidden);
  });
}

/** True when the view hides nothing and colors nothing: the plain graph. */
export function isDefault(view: GraphView): boolean {
  const f = view.filters;
  return (
    f.types.length === 0 &&
    f.statuses.length === 0 &&
    f.folder === "" &&
    f.tag === "" &&
    f.unresolved &&
    f.orphans &&
    view.groups.length === 0 &&
    !view.local.on
  );
}

// ---- kept in the browser ----

export const VIEW_KEY = "praetorium.graph.view.v1";

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];
}

function text(value: unknown, fallback: string): string {
  return typeof value === "string" ? value : fallback;
}

function flag(value: unknown, fallback: boolean): boolean {
  return typeof value === "boolean" ? value : fallback;
}

/** The view as it was saved; anything missing or damaged falls back to the default, field by field. */
export function loadView(storage: Storage = localStorage): GraphView {
  let raw: string | null;
  try {
    raw = storage.getItem(VIEW_KEY);
  } catch {
    return DEFAULT_VIEW;
  }
  if (raw === null) return DEFAULT_VIEW;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return DEFAULT_VIEW;
  }
  if (typeof parsed !== "object" || parsed === null) return DEFAULT_VIEW;
  const p = parsed as Record<string, unknown>;
  const f = (typeof p.filters === "object" && p.filters !== null ? p.filters : {}) as Record<string, unknown>;
  const l = (typeof p.local === "object" && p.local !== null ? p.local : {}) as Record<string, unknown>;
  const d = DEFAULT_VIEW;
  const groups = Array.isArray(p.groups)
    ? p.groups.flatMap((g: unknown) => {
        if (typeof g !== "object" || g === null) return [];
        const { query, color } = g as Record<string, unknown>;
        if (typeof query !== "string" || typeof color !== "number" || !Number.isInteger(color)) return [];
        return [{ query, color: ((color % GROUP_COLORS) + GROUP_COLORS) % GROUP_COLORS }];
      })
    : [];
  const hops = typeof l.hops === "number" && Number.isInteger(l.hops) ? l.hops : d.local.hops;
  return {
    filters: {
      types: strings(f.types),
      statuses: strings(f.statuses),
      folder: text(f.folder, d.filters.folder),
      tag: text(f.tag, d.filters.tag),
      unresolved: flag(f.unresolved, d.filters.unresolved),
      orphans: flag(f.orphans, d.filters.orphans),
    },
    groups,
    local: twoWaysIfNone({
      on: flag(l.on, d.local.on),
      hops: Math.min(MAX_HOPS, Math.max(1, hops)),
      outgoing: flag(l.outgoing, d.local.outgoing),
      incoming: flag(l.incoming, d.local.incoming),
      neighborLinks: flag(l.neighborLinks, d.local.neighborLinks),
    }),
  };
}

/** Local mode follows links at least one way: with neither, the picked note would stand alone with no hint why, so
 * neither means both (audit L8). The Display panel won't turn the last one off. */
export function twoWaysIfNone(local: LocalMode): LocalMode {
  return local.outgoing || local.incoming ? local : { ...local, outgoing: true, incoming: true };
}

export function saveView(view: GraphView, storage: Storage = localStorage): void {
  try {
    storage.setItem(VIEW_KEY, JSON.stringify(view));
  } catch {
    // full or refused: the view lasts this visit
  }
}
