// Hover focus and labels that fade in with zoom (Task 3h), after Obsidian's graph. Pure rules; the renderer
// (renderer.ts) applies them through sigma's styles.
//
// - Hover focus: point at a note (or hold one in a drag) and the notes it doesn't link with fade back to FOCUS_DIM
//   over FOCUS_MS, so the note and its neighbours stand out; their labels show, and the links between them brighten.
//   Leaving fades everything back. Under reduced motion the change is at once.
// - Labels with zoom: a note's label fades in as the note grows on screen with the zoom, from LABEL_FROM pixels
//   (nothing) to LABEL_TO (full), rather than appearing at one size. Hubs, the picked note and the focused ones are
//   always labelled. The zoom the labels follow moves in ZOOM_STEPS steps per doubling, so a zoom restyles the graph
//   a few times rather than every frame.
import { ease } from "./presence.ts";
import type { VaultGraphModel } from "./model.ts";

export const FOCUS_MS = 150;
export const FOCUS_DIM = 0.15; // the opacity of a note outside the focus, once it has faded
export const LABEL_FROM = 6; // a note's label starts to show once the note is drawn this many pixels across
export const LABEL_TO = 12; // and shows fully from this size
export const ZOOM_STEPS = 8; // the zoom labels follow changes in this many steps per doubling

/** How a note's size in graph units becomes its size on screen at a camera ratio (sigma's zoomToSizeRatioFunction):
 * a note grows as the square root of the zoom, so zooming in spreads notes apart faster than it grows them. */
export function zoomToSize(ratio: number): number {
  return Math.sqrt(ratio);
}

/** A note's size on screen, in pixels, at a camera ratio (sigma's scaleSize with screen-referenced sizes). */
export function screenSize(size: number, ratio: number): number {
  return size / zoomToSize(ratio);
}

/** The note and the notes it links with, either way. */
export function neighbourhood(graph: VaultGraphModel, key: string): Set<string> {
  return graph.hasNode(key) ? new Set([key, ...graph.neighbors(key)]) : new Set();
}

/** The focus's strength `dt` ms on from `from` (0 none, 1 full), moving toward `to` at a constant rate. */
export function approach(from: number, to: number, dt: number, reduced: boolean): number {
  if (reduced) return to;
  const step = Math.max(0, dt) / FOCUS_MS;
  return to > from ? Math.min(to, from + step) : Math.max(to, from - step);
}

/** The opacity of something outside the focus at its strength `focus`: 1 with no focus, `floor` at full. */
export function dimmed(focus: number, floor: number): number {
  return 1 - (1 - floor) * ease(Math.min(1, Math.max(0, focus)));
}

/** 0 below `a`, 1 above `b`, smooth between. */
export function smoothstep(a: number, b: number, x: number): number {
  const t = Math.min(1, Math.max(0, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
}

/** How strongly a note's label shows when the note is drawn `px` pixels across. */
export function labelAlpha(px: number): number {
  return smoothstep(LABEL_FROM, LABEL_TO, px);
}

/** The camera ratio labels follow: `ratio` rounded to a ZOOM_STEPS-per-doubling step. */
export function zoomStep(ratio: number): number {
  return 2 ** (Math.round(Math.log2(ratio) * ZOOM_STEPS) / ZOOM_STEPS);
}
