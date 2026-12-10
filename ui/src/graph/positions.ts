// Where each note sat in the live graph, kept in the browser (localStorage), so the next visit opens on the same
// picture instead of laying the vault out again. Keyed by note id (`positionKey`), so a rename keeps a note's place.
// Every engine has an origin of its own, and so a storage of its own: one vault's positions never meet another's.
import type { Point, Positions } from "./model.ts";

export const POSITIONS_KEY = "praetorium.graph.positions.v1";

export function loadPositions(storage: Storage = localStorage): Positions {
  let raw: string | null;
  try {
    raw = storage.getItem(POSITIONS_KEY);
  } catch {
    return new Map(); // storage refused (a private window, a policy)
  }
  if (raw === null) return new Map();
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return new Map();
    const out = new Map<string, Point>();
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (!Array.isArray(value) || value.length !== 2) continue;
      const [x, y] = value as unknown[];
      if (typeof x === "number" && typeof y === "number" && Number.isFinite(x) && Number.isFinite(y)) {
        out.set(key, { x, y });
      }
    }
    return out;
  } catch {
    return new Map(); // damaged: lay the graph out afresh
  }
}

/** Save the positions of the notes in the graph now; notes no longer in it are dropped. */
export function savePositions(positions: Positions, storage: Storage = localStorage): void {
  const out: Record<string, [number, number]> = {};
  for (const [key, { x, y }] of positions) {
    out[key] = [Math.round(x * 100) / 100, Math.round(y * 100) / 100];
  }
  try {
    storage.setItem(POSITIONS_KEY, JSON.stringify(out));
  } catch {
    // full or refused: the next visit lays the graph out again
  }
}
