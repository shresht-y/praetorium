// Regions (Task 3h): each top-level folder as a faint tint over the part of the graph its notes fill, with a small
// label at its heart. Pure: the renderer (renderer.ts) draws the grid this makes, under the notes.
//
// The layout groups notes by their links, not their folders, so a folder's notes needn't sit together, and a hull
// around each folder would mostly overlap the others. Instead the graph is divided into a coarse grid (REGION_CELLS
// across), each note spreads a soft round spot over the cells near it, and a cell is tinted in a folder's color only
// where that folder has most of the notes (REGION_SHARE): where folders mix, nothing is tinted. The grid is made in
// graph units, so it moves and zooms with the notes, and is made again only when notes move, appear or are hidden.

export const REGION_CELLS = 64; // grid cells across the notes' longer side
export const REGION_SPREAD = 1.2; // how far a note's spot reaches, in cells (its standard deviation)
export const REGION_REACH = 3; // a spot is cut off this many spreads out
export const REGION_ALPHA = 0.16; // a region's tint at its heart
export const REGION_FULL = 1.5; // a folder's spots summed to this much in a cell tints it fully
export const REGION_SHARE: readonly [number, number] = [0.55, 0.85]; // a folder's share of a cell: no tint, full tint
export const REGION_MIN_NOTES = 3; // a folder with fewer notes on screen gets no region
export const REGION_LABEL_MIN = 0.5; // a region is labelled only where its tint reaches this share of REGION_ALPHA
export const REGION_LABEL_REACH = 0.3; // a region's extent: where its tint is at least this share of its strongest
// The room a label takes is measured on screen, since text keeps its size as the graph zooms; the grid is in graph
// units, so the renderer says how many pixels a graph unit is when it makes the grid (live check F1: counted in cells,
// the room shrank with the window until labels touched).
export const LABEL_CHAR_PX = 7; // a region label's character (12 px type)
export const LABEL_CLEAR_PX = 16; // kept clear above and below a region's label: half its height, half a note label's, a gap
export const LABEL_TEXT_PX = 6; // half a region label's height: under the text itself, which matters most when crowded
export const NOTE_LABEL_PX = 40; // the room a note's own label may take to its right, when the renderer doesn't say
export const CELL_PX = 10; // a cell on screen when the renderer doesn't say: about the size at the zoom that fits a graph

export interface LabelRoom {
  half: number; // cells either side of the label's centre
  rows: number; // rows clear above and below it
  textRows: number; // the rows its text itself covers above and below its centre row
}

/** The room `folder`'s label takes, in cells `cellPx` pixels wide. */
export function labelRoom(folder: string, cellPx = CELL_PX): LabelRoom {
  const px = cellPx > 0 && Number.isFinite(cellPx) ? cellPx : CELL_PX;
  return {
    half: Math.ceil((folder.length * LABEL_CHAR_PX) / 2 / px),
    rows: Math.max(1, Math.ceil(LABEL_CLEAR_PX / px)),
    textRows: Math.ceil(LABEL_TEXT_PX / px),
  };
}

/** A note's top-level folder (`Projects` for `Projects/app/Readme.md`), or null at the vault's root. */
export function topFolder(path: string): string | null {
  const at = path.indexOf("/");
  return at > 0 ? path.slice(0, at) : null;
}

export interface RegionNote {
  x: number;
  y: number;
  folder: string | null; // null: at the vault's root, never tinted, but its spot still counts against the others
  labelPx?: number; // how wide its own label is on screen to its right (0 when hidden); NOTE_LABEL_PX when not said
  radiusPx?: number; // how far its dot (and any halo) reaches on screen from its centre; within its cell when not said
}

export interface RegionGrid {
  x0: number; // graph units: where cell (0, 0) starts
  y0: number;
  cell: number; // a cell's side, in graph units
  cols: number;
  rows: number;
  folders: readonly string[]; // the folders with a region, in order: `owner` indexes this
  owner: Int16Array; // per cell (row by row): the folder tinting it, or -1
  alpha: Float32Array; // per cell: how strongly
  labels: readonly RegionLabel[]; // graph units: where each region's name goes
}

export interface RegionLabel {
  folder: string;
  x: number;
  y: number;
}

function smoothstep(a: number, b: number, x: number): number {
  const t = Math.min(1, Math.max(0, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
}

/** The regions of `notes` (see the file's comment), or null when there are none. */
export function regionGrid(notes: readonly RegionNote[], pxPerUnit?: number): RegionGrid | null {
  const counts = new Map<string, number>();
  for (const note of notes) if (note.folder !== null) counts.set(note.folder, (counts.get(note.folder) ?? 0) + 1);
  const folders = [...counts].filter(([, n]) => n >= REGION_MIN_NOTES).map(([folder]) => folder).sort();
  if (folders.length === 0) return null;
  const index = new Map(folders.map((folder, i) => [folder, i]));

  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const { x, y } of notes) {
    minX = Math.min(minX, x);
    minY = Math.min(minY, y);
    maxX = Math.max(maxX, x);
    maxY = Math.max(maxY, y);
  }
  const cell = Math.max(maxX - minX, maxY - minY) / REGION_CELLS || 1;
  const pad = Math.ceil(REGION_SPREAD * REGION_REACH); // room for the spots at the edge
  const x0 = minX - pad * cell;
  const y0 = minY - pad * cell;
  const cols = Math.ceil((maxX - minX) / cell) + 2 * pad + 1;
  const rows = Math.ceil((maxY - minY) / cell) + 2 * pad + 1;

  // every note's spot, by folder (the last slot: notes with no region of their own)
  const kinds = folders.length + 1;
  const density = new Float32Array(cols * rows * kinds);
  const reach = REGION_SPREAD * REGION_REACH;
  const spread2 = 2 * REGION_SPREAD * REGION_SPREAD;
  for (const note of notes) {
    const kind = (note.folder === null ? undefined : index.get(note.folder)) ?? folders.length;
    const cx = (note.x - x0) / cell - 0.5; // in cells, measured from cell centres
    const cy = (note.y - y0) / cell - 0.5;
    for (let row = Math.max(0, Math.ceil(cy - reach)); row <= Math.min(rows - 1, Math.floor(cy + reach)); row++) {
      for (let col = Math.max(0, Math.ceil(cx - reach)); col <= Math.min(cols - 1, Math.floor(cx + reach)); col++) {
        const d2 = (col - cx) ** 2 + (row - cy) ** 2;
        if (d2 > reach * reach) continue;
        const slot = (row * cols + col) * kinds + kind;
        density[slot] = (density[slot] ?? 0) + Math.exp(-d2 / spread2);
      }
    }
  }

  const owner = new Int16Array(cols * rows).fill(-1);
  const alpha = new Float32Array(cols * rows);
  for (let at = 0; at < cols * rows; at++) {
    let total = 0;
    let best = -1;
    let most = 0;
    for (let kind = 0; kind < kinds; kind++) {
      const d = density[at * kinds + kind] ?? 0;
      total += d;
      if (kind < folders.length && d > most) {
        most = d;
        best = kind;
      }
    }
    if (best < 0 || total <= 0) continue;
    const a = REGION_ALPHA * smoothstep(0, REGION_FULL, most) * smoothstep(REGION_SHARE[0], REGION_SHARE[1], most / total);
    if (a < REGION_ALPHA * 0.01) continue; // too faint to see: left untinted
    owner[at] = best;
    alpha[at] = a;
  }

  const grid = { x0, y0, cell, cols, rows, folders, owner, alpha };
  return { ...grid, labels: placeLabels(notes, grid, counts, pxPerUnit) };
}

/** The regions' names placed again over the same tint, for the screen as it is now (audit M1): the room a name needs
 * and the note labels it must miss are measured on screen, so a zoom, a resize or a newly picked note moves them, while
 * the tint, in graph units, stays. `notes` are the ones the grid was made from, as they are drawn now. */
export function relabel(grid: RegionGrid, notes: readonly RegionNote[], pxPerUnit?: number): RegionGrid {
  const counts = new Map<string, number>();
  for (const note of notes) if (note.folder !== null) counts.set(note.folder, (counts.get(note.folder) ?? 0) + 1);
  return { ...grid, labels: placeLabels(notes, grid, counts, pxPerUnit) };
}

/** Where each region's label goes (live check Finding 1): not at its densest point, which is where its notes and their
 * labels are, but at the clear spot nearest its heart. A note takes its cell, the cells its dot covers, and the room its
 * own label may take to its right (as wide and as large as the renderer says they are drawn); a region's label, its width either side (and a cell of margin) and rows above and below (labelRoom). The heart is the middle of the region's tint, weighted by it. The label may go anywhere within the
 * region's extent that no other region tints, often a gap between its notes: where its box covers the fewest taken
 * cells, then nearest the heart. Larger regions are placed first, and each label takes its box, so labels don't run
 * into each other either. */
function placeLabels(
  notes: readonly RegionNote[],
  grid: Omit<RegionGrid, "labels">,
  counts: ReadonlyMap<string, number>,
  pxPerUnit: number | undefined,
): RegionLabel[] {
  const { x0, y0, cell, cols, rows, folders, owner, alpha } = grid;
  const onScreen = pxPerUnit === undefined ? Number.NaN : cell * pxPerUnit;
  // a pane with no size yet (a background dock tab) measures nothing: assume the usual scale until it has one
  const cellPx = onScreen > 0 && Number.isFinite(onScreen) ? onScreen : CELL_PX;
  const cells = (px: number) => (px > 0 ? Math.ceil(px / cellPx) : 0);
  const taken = new Uint8Array(cols * rows);
  const take = (c0: number, r0: number, c1: number, r1: number) => {
    for (let r = Math.max(0, r0); r <= Math.min(rows - 1, r1); r++) {
      for (let c = Math.max(0, c0); c <= Math.min(cols - 1, c1); c++) taken[r * cols + c] = 1;
    }
  };
  for (const note of notes) {
    const c = Math.floor((note.x - x0) / cell);
    const r = Math.floor((note.y - y0) / cell);
    const reach = cells(note.radiusPx ?? 0); // a dot wider than its cell takes the cells it covers (audit L3)
    const label = Math.max(1, cells(note.labelPx ?? NOTE_LABEL_PX));
    take(c - 1 - reach, r - reach, c + reach + label, r + reach); // its dot, then its label to its right
  }
  // a running sum over the taken cells, so a box is counted in four reads
  const sum = new Int32Array((cols + 1) * (rows + 1));
  const total = () => {
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        const at = (r + 1) * (cols + 1) + (c + 1);
        sum[at] = (taken[r * cols + c] ?? 0) + (sum[at - 1] ?? 0) + (sum[at - cols - 1] ?? 0) - (sum[at - cols - 2] ?? 0);
      }
    }
  };
  const count = (c0: number, r0: number, c1: number, r1: number) => {
    const a = Math.max(0, c0);
    const b = Math.max(0, r0);
    const c = Math.min(cols - 1, c1) + 1;
    const d = Math.min(rows - 1, r1) + 1;
    if (a >= c || b >= d) return 0;
    const w = cols + 1;
    return (sum[d * w + c] ?? 0) - (sum[b * w + c] ?? 0) - (sum[d * w + a] ?? 0) + (sum[b * w + a] ?? 0);
  };

  const labels: RegionLabel[] = [];
  const order = folders.map((folder, i) => ({ folder, i })).sort((a, b) => (counts.get(b.folder) ?? 0) - (counts.get(a.folder) ?? 0));
  for (const { folder, i } of order) {
    let peak = 0;
    owner.forEach((o, at) => {
      if (o === i) peak = Math.max(peak, alpha[at] ?? 0);
    });
    if (peak < REGION_ALPHA * REGION_LABEL_MIN) continue; // too faint a region to name
    total();
    // the region's heart and extent, in cells, from its tint
    let weight = 0;
    let hx = 0;
    let hy = 0;
    let c0 = cols;
    let c1 = -1;
    let r0 = rows;
    let r1 = -1;
    owner.forEach((o, at) => {
      const a = alpha[at] ?? 0;
      if (o !== i || a < peak * REGION_LABEL_REACH) return;
      const c = at % cols;
      const r = Math.floor(at / cols);
      weight += a;
      hx += a * c;
      hy += a * r;
      c0 = Math.min(c0, c);
      c1 = Math.max(c1, c);
      r0 = Math.min(r0, r);
      r1 = Math.max(r1, r);
    });
    if (weight <= 0) continue;
    hx /= weight;
    hy /= weight;
    const room = labelRoom(folder, cellPx);
    const half = room.half + 1; // a cell of margin, for a note anywhere in its cell
    let best = -1;
    let under = Infinity;
    let fewest = Infinity;
    let nearest = Infinity;
    for (let r = r0; r <= r1; r++) {
      for (let c = c0; c <= c1; c++) {
        const at = r * cols + c;
        const o = owner[at] ?? -1;
        if (o !== i && o !== -1) continue; // another region's ground
        // first the fewest taken cells under the text itself, then in its margin, then nearest the heart: where no
        // spot is clear (a crowded region, or zoomed out), the text at least misses what it can (audit M1)
        const text = count(c - room.half, r - room.textRows, c + room.half, r + room.textRows);
        if (text > under) continue;
        const hits = count(c - half, r - room.rows, c + half, r + room.rows);
        const d = (c - hx) ** 2 + (r - hy) ** 2;
        if (text < under || hits < fewest || (hits === fewest && d < nearest)) {
          best = at;
          under = text;
          fewest = hits;
          nearest = d;
        }
      }
    }
    if (best < 0) continue;
    const c = best % cols;
    const r = Math.floor(best / cols);
    take(c - half, r - room.rows, c + half, r + room.rows);
    labels.push({ folder, x: x0 + (c + 0.5) * cell, y: y0 + (r + 0.5) * cell });
  }
  return labels.sort((a, b) => a.folder.localeCompare(b.folder));
}

/** A folder's color: one of `palette`, picked by its name, so it keeps its color from one visit to the next. */
export function regionColor(folder: string, palette: readonly string[]): string {
  let hash = 2166136261; // FNV-1a
  for (let i = 0; i < folder.length; i++) {
    hash ^= folder.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return palette[(hash >>> 0) % palette.length] ?? "";
}

/** `#rgb` or `#rrggbb` as red, green and blue (0…255); anything else as null (that folder is left untinted). */
export function rgbOf(hex: string): [number, number, number] | null {
  const m = /^#([\da-f]{3}|[\da-f]{6})$/iu.exec(hex.trim());
  if (m === null) return null;
  const h = m[1] ?? "";
  const full = h.length === 3 ? h.replace(/./gu, "$&$&") : h;
  return [0, 2, 4].map((i) => parseInt(full.slice(i, i + 2), 16)) as [number, number, number];
}
