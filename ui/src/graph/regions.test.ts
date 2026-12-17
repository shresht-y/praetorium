import { describe, expect, test } from "vitest";
import { FADED, STRENGTH_FLOOR, STRENGTH_LINKS, strength } from "./model.ts";
import {
  REGION_ALPHA,
  REGION_CELLS,
  REGION_MIN_NOTES,
  type RegionGrid,
  type RegionNote,
  regionColor,
  CELL_PX,
  labelRoom,
  NOTE_LABEL_PX,
  regionGrid,
  relabel,
  LABEL_CHAR_PX,
  topFolder,
} from "./regions.ts";

/** `n` notes of `folder` in a ring of radius `r` around (cx, cy). */
function cluster(folder: string | null, n: number, cx: number, cy: number, r = 10): RegionNote[] {
  return Array.from({ length: n }, (_, i) => ({
    folder,
    x: cx + r * Math.cos((2 * Math.PI * i) / n),
    y: cy + r * Math.sin((2 * Math.PI * i) / n),
  }));
}

/** The folder tinting the cell at a point (graph units), and how strongly. */
function at(grid: RegionGrid, x: number, y: number): { folder: string | null; alpha: number } {
  const col = Math.floor((x - grid.x0) / grid.cell);
  const row = Math.floor((y - grid.y0) / grid.cell);
  const i = row * grid.cols + col;
  const owner = grid.owner[i] ?? -1;
  return { folder: owner < 0 ? null : (grid.folders[owner] ?? null), alpha: grid.alpha[i] ?? 0 };
}

describe("regions", () => {
  test("a note's region is its top-level folder; a note at the vault's root has none", () => {
    expect(topFolder("Projects/app/Readme.md")).toBe("Projects");
    expect(topFolder("Knowledge/SQLite.md")).toBe("Knowledge");
    expect(topFolder("Home.md")).toBeNull();
  });

  test("each folder's notes are tinted in its color where they gather, labelled beside them", () => {
    const grid = regionGrid([...cluster("Knowledge", 12, 0, 0), ...cluster("Projects", 12, 200, 0)]);
    if (grid === null) throw new Error("no regions");
    expect(grid.folders).toEqual(["Knowledge", "Projects"]);
    expect(at(grid, 0, 0).folder).toBe("Knowledge");
    expect(at(grid, 200, 0).folder).toBe("Projects");
    const strongest = Math.max(...grid.alpha.filter((_, i) => grid.owner[i] === 0));
    expect(strongest).toBeCloseTo(REGION_ALPHA, 2); // full where its notes are
    expect(at(grid, 10, 0).alpha).toBeGreaterThan(at(grid, 0, 0).alpha); // on the ring of notes more than inside it
    expect(at(grid, 100, 0)).toEqual({ folder: null, alpha: 0 }); // the empty space between them
    const labels = new Map(grid.labels.map((l) => [l.folder, l]));
    expect(Math.hypot((labels.get("Knowledge")?.x ?? 99) - 0, labels.get("Knowledge")?.y ?? 99)).toBeLessThan(10 + grid.cell * (labelRoom("Knowledge").rows + 2)); // near its notes (a ring of radius 10), clear of them (F1)
    expect(Math.hypot((labels.get("Projects")?.x ?? 99) - 200, labels.get("Projects")?.y ?? 99)).toBeLessThan(10 + grid.cell * (labelRoom("Knowledge").rows + 2));
    expect(grid.cols).toBeGreaterThanOrEqual(REGION_CELLS); // the grid spans the notes, with room at the edges
  });

  test("where folders mix evenly nothing is tinted, and the root's notes count against the others", () => {
    const mixed = regionGrid([...cluster("Knowledge", 10, 0, 0), ...cluster("Projects", 10, 0, 0, 11), ...cluster("Far", 5, 300, 300)]);
    if (mixed === null) throw new Error("no regions");
    for (const [x, y] of [[0, 0], [10, 0], [0, -10], [-7, 7]] as const) expect(at(mixed, x, y).alpha).toBeLessThan(REGION_ALPHA * 0.1);
    const rooted = regionGrid([...cluster("Knowledge", 5, 0, 0), ...cluster(null, 20, 0, 0, 11), ...cluster("Far", 5, 300, 300)]);
    expect(rooted === null ? null : at(rooted, 0, 0).folder).toBeNull(); // mostly root notes: no region
  });

  test("a folder with fewer than REGION_MIN_NOTES notes gets no region; none at all gives null", () => {
    const grid = regionGrid([...cluster("Knowledge", 10, 0, 0), ...cluster("Odd", REGION_MIN_NOTES - 1, 300, 0)]);
    expect(grid?.folders).toEqual(["Knowledge"]);
    expect(regionGrid(cluster(null, 10, 0, 0))).toBeNull();
    expect(regionGrid([])).toBeNull();
  });

  test("a folder keeps its color from one visit to the next, whatever else the vault holds", () => {
    const palette = ["#111111", "#222222", "#333333", "#444444", "#555555", "#666666"];
    expect(regionColor("Knowledge", palette)).toBe(regionColor("Knowledge", palette));
    expect(palette).toContain(regionColor("Projects", palette));
    const spread = new Set(["Knowledge", "Projects", "Agents", "Inbox", "Journal", "Archive"].map((f) => regionColor(f, palette)));
    expect(spread.size).toBeGreaterThan(2); // folder names don't all land on one color
  });
});

// live check Finding 1 (Task 3h): a label at a region's densest point sat on its notes and ran into their labels
describe("live check F1: region labels", () => {
  /** `n` notes of `folder` scattered over a square of side `side` around (cx, cy), the same each run. */
  function scatter(folder: string | null, n: number, cx: number, cy: number, side: number, seed: number): RegionNote[] {
    let s = seed;
    const rnd = () => ((s = (s * 16807) % 2147483647) - 1) / 2147483646;
    return Array.from({ length: n }, () => ({ folder, x: cx + (rnd() - 0.5) * side, y: cy + (rnd() - 0.5) * side }));
  }

  /** In cells: whether a label at `label` covers a note's spot or the room its own label takes to its right. */
  function covers(grid: RegionGrid, label: { folder: string; x: number; y: number }, note: RegionNote, cellPx?: number): boolean {
    const dx = (note.x - label.x) / grid.cell;
    const dy = (note.y - label.y) / grid.cell;
    const { half, rows } = labelRoom(label.folder, cellPx);
    const noteCells = Math.max(1, Math.ceil((note.labelPx ?? NOTE_LABEL_PX) / (cellPx ?? CELL_PX)));
    // the note takes its dot (a cell either side) and its own label to the right; the label, `half` cells either side
    return Math.abs(dy) < rows + 0.5 && dx - 1 < half && dx + noteCells > -half;
  }

  test("a label lands in its region, clear of every note and the room for its label, and of the other labels", () => {
    for (const seed of [3, 11, 29, 47, 71]) {
      const notes = [
        ...scatter("Knowledge", 12, 0, 0, 60, seed),
        ...scatter("Projects", 9, 70, 10, 50, seed + 1),
        ...scatter(null, 3, 35, 5, 20, seed + 2),
      ];
      const grid = regionGrid(notes);
      if (grid === null) throw new Error("no regions");
      expect(grid.labels.map((l) => l.folder).sort()).toEqual(["Knowledge", "Projects"]);
      for (const label of grid.labels) {
        const col = Math.floor((label.x - grid.x0) / grid.cell);
        const row = Math.floor((label.y - grid.y0) / grid.cell);
        const on = grid.folders[grid.owner[row * grid.cols + col] ?? -1];
        expect([label.folder, undefined], `${label.folder} on no other region (seed ${String(seed)})`).toContain(on);
        const own = notes.filter((note) => note.folder === label.folder);
        const within = (k: "x" | "y") => label[k] >= Math.min(...own.map((n) => n[k])) - 3 * grid.cell && label[k] <= Math.max(...own.map((n) => n[k])) + 3 * grid.cell;
        expect(within("x") && within("y"), `${label.folder} among its notes (seed ${String(seed)})`).toBe(true);
        const hit = notes.filter((note) => covers(grid, label, note));
        expect(hit, `${label.folder} clear of notes (seed ${String(seed)})`).toEqual([]);
      }
      const [a, b] = grid.labels;
      if (a !== undefined && b !== undefined) {
        const apart = Math.abs(a.y - b.y) / grid.cell >= 2 * labelRoom(a.folder).rows + 1 || Math.abs(a.x - b.x) / grid.cell >= labelRoom(a.folder).half + labelRoom(b.folder).half + 1;
        expect(apart, `labels apart (seed ${String(seed)})`).toBe(true);
      }
    }
  });

  test("the room is measured on screen: where a cell is small, a label keeps more cells clear", () => {
    expect(labelRoom("Projects", 10)).toEqual({ half: 3, rows: 2, textRows: 1 });
    expect(labelRoom("Projects", 5)).toEqual({ half: 6, rows: 4, textRows: 2 });
    expect(labelRoom("Projects", Number.NaN)).toEqual(labelRoom("Projects")); // no camera yet: the default
    for (const seed of [3, 11, 29]) {
      const notes = [...scatter("Knowledge", 12, 0, 0, 60, seed), ...scatter("Projects", 9, 70, 10, 50, seed + 1)];
      const cell = regionGrid(notes)?.cell ?? 1;
      const grid = regionGrid(notes, 5 / cell); // a cell 5 px across, as in a small window
      if (grid === null) throw new Error("no regions");
      for (const label of grid.labels) {
        expect(notes.filter((note) => covers(grid, label, note, 5)), `${label.folder} clear at 5 px a cell (seed ${String(seed)})`).toEqual([]);
      }
    }
  });

  test("a note's own label is as wide as the renderer says: a long one, shown, keeps a region's label off it", () => {
    for (const seed of [3, 11, 29, 47]) {
      const notes = [...scatter("Knowledge", 12, 0, 0, 60, seed), ...scatter("Projects", 9, 70, 10, 50, seed + 1)].map(
        (note, i) => ({ ...note, labelPx: i % 3 === 0 ? 110 : 0 }), // every third note labelled, long; the rest hidden
      );
      const grid = regionGrid(notes);
      if (grid === null) throw new Error("no regions");
      for (const label of grid.labels) {
        expect(notes.filter((note) => covers(grid, label, note)), `${label.folder} clear of long labels (seed ${String(seed)})`).toEqual([]);
      }
    }
  });
});

describe("audit: region names on screen", () => {
  function scatter(folder: string | null, n: number, cx: number, cy: number, side: number, seed: number): RegionNote[] {
    let s = seed;
    const rnd = () => ((s = (s * 16807) % 2147483647) - 1) / 2147483646;
    return Array.from({ length: n }, () => ({ folder, x: cx + (rnd() - 0.5) * side, y: cy + (rnd() - 0.5) * side }));
  }
  const TEXT_HALF_PX = 6; // half a name's height on screen (REGION_LABEL_SIZE 12 px)

  /** On screen, at `px` pixels a graph unit: the notes whose dot (a circle of radiusPx) or own label (labelPx to the
   * right of the dot, as tall as a name) a region's name, drawn centred at its spot, would touch. */
  function touched(label: { folder: string; x: number; y: number }, notes: readonly RegionNote[], px: number): RegionNote[] {
    const half = (label.folder.length * LABEL_CHAR_PX) / 2;
    return notes.filter((note) => {
      const dx = (note.x - label.x) * px;
      const dy = (note.y - label.y) * px;
      const r = note.radiusPx ?? 0;
      const nx = Math.max(-half, Math.min(half, dx)); // the name's point nearest the dot
      const ny = Math.max(-TEXT_HALF_PX, Math.min(TEXT_HALF_PX, dy));
      const onDot = (dx - nx) ** 2 + (dy - ny) ** 2 < r * r;
      const ownLabel = (note.labelPx ?? 0) > 0 && dx + r < half && dx + r + (note.labelPx ?? 0) > -half && Math.abs(dy) < 2 * TEXT_HALF_PX;
      return onDot || ownLabel;
    });
  }

  /** A crowded two-folder layout, as a vault of about a hundred notes is drawn: every note's label hidden. */
  function crowded(seed: number, radiusPx: (i: number) => number = () => 3): RegionNote[] {
    return [...scatter("Knowledge", 60, 0, 0, 60, seed), ...scatter("Projects", 50, 66, 10, 48, seed + 1), ...scatter(null, 5, 33, 0, 20, seed + 2)].map(
      (note, i) => ({ ...note, radiusPx: radiusPx(i), labelPx: 0 }),
    );
  }

  test("m1: zoomed out, the names are placed again for the new scale, clear of the notes, over the same tint", () => {
    const notes = crowded(1);
    const grid = regionGrid(notes); // placed at 10 px a cell (CELL_PX)
    if (grid === null) throw new Error("no regions");
    const out = relabel(grid, notes, 5 / grid.cell); // zoomed out 2x: 5 px a cell
    expect(out.owner).toBe(grid.owner); // only the names move
    expect(out.labels.map((l) => l.folder)).toEqual(["Knowledge", "Projects"]);
    // where the names were, at 10 px a cell, the text now runs into notes
    expect(grid.labels.flatMap((label) => touched(label, notes, 5 / grid.cell)).length).toBeGreaterThan(0);
    for (const label of out.labels) expect(touched(label, notes, 5 / grid.cell), label.folder).toEqual([]);
  });

  test("l3: a hub's dot, drawn wider than its cell, keeps a name off it in a small pane", () => {
    for (const seed of [9, 43, 47, 51, 55]) {
      const notes = crowded(seed, (i) => (i % 3 === 0 ? 16 : 3)); // a hub: 14 px and a picked note's halo
      const grid = regionGrid(notes);
      if (grid === null) throw new Error("no regions");
      const px = 5 / grid.cell; // 5 px a cell, the small pane of the F1 tests
      for (const label of relabel(grid, notes, px).labels) {
        expect(touched(label, notes, px), `${label.folder} clear of the hubs' dots (seed ${String(seed)})`).toEqual([]);
      }
    }
  });
});

describe("memory strength", () => {
  test("well-linked notes are drawn brightest, a note with no links at the floor", () => {
    expect(strength(0, false)).toBeCloseTo(STRENGTH_FLOOR);
    expect(strength(STRENGTH_LINKS, false)).toBe(1);
    expect(strength(STRENGTH_LINKS * 4, false)).toBe(1);
    expect(strength(1, false)).toBeGreaterThan(strength(0, false));
    expect(strength(4, false)).toBeGreaterThan(strength(1, false));
  });

  test("a stale or inactive note is slightly dimmer than an active one with as many links", () => {
    expect(strength(4, true)).toBeCloseTo(strength(4, false) * FADED);
    expect(strength(STRENGTH_LINKS, true)).toBeCloseTo(FADED);
  });
});
